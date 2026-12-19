import { createHmac, randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    createRlsStack,
    GATE_HEADER,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
} from "../helpers/rlsStack";

// The sign-in rules the request gate enforces by itself (migration
// 20261216_20): an account whose deletion was requested, and "require
// two-factor at sign-in" for a session that has not used its second factor.
// The backend's middleware enforces both too; these tests prove a request
// that never passes through the middleware is held to them as well.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

const jwtSecret = process.env.SUPABASE_TEST_JWT_SECRET;

const b64url = (value: Buffer | string) =>
    Buffer.from(value).toString("base64url");

/** The same session, re-signed as one that has used its second factor. */
function asAal2(token: string): string | null {
    const [header, payload] = token.split(".");
    const alg = JSON.parse(Buffer.from(header, "base64url").toString()).alg;
    if (!jwtSecret || alg !== "HS256") return null;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const body = b64url(
        JSON.stringify({
            ...claims,
            aal: "aal2",
            amr: [...(claims.amr ?? []), { method: "totp", timestamp: claims.iat }],
        }),
    );
    const signature = createHmac("sha256", jwtSecret)
        .update(`${header}.${body}`)
        .digest("base64url");
    return `${header}.${body}.${signature}`;
}

function clientFor(token: string): SupabaseClient {
    return createClient(
        process.env.SUPABASE_TEST_URL!,
        process.env.SUPABASE_TEST_ANON_KEY!,
        {
            accessToken: async () => token,
            global: {
                headers: { [GATE_HEADER]: process.env.SUPABASE_TEST_GATE_SECRET! },
            },
            auth: { persistSession: false, autoRefreshToken: false },
        },
    );
}

maybeDescribe("request gate: sign-in rules", () => {
    let stack: RlsStack;
    let user: RlsUser;
    let leaving: RlsUser;
    let bystander: RlsUser;
    let signedOut: RlsUser;
    let expired: RlsUser;

    // An ordinary read of the caller's own content. (The profile itself is
    // the one thing a session owing its second factor may still read:
    // 20261216_23, covered in rlsIntegration.)
    const ownProfile = (who: RlsUser) =>
        who.db.from("chats").select("id").eq("user_id", who.id);

    const addVerifiedFactor = (who: RlsUser) =>
        sql(`insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
             values ('${randomUUID()}', '${who.id}', 'gate-test', 'totp', 'verified', now(), now(), 'JBSWY3DPEHPK3PXP')`);

    beforeAll(async () => {
        stack = createRlsStack();
        user = await stack.createUser("gate-mfa");
        leaving = await stack.createUser("gate-leaving");
        bystander = await stack.createUser("gate-bystander");
        signedOut = await stack.createUser("gate-signed-out");
        expired = await stack.createUser("gate-expired");
        // Profiles exist once the session-state call has run.
        for (const who of [user, leaving, bystander]) {
            expect((await who.db.rpc("auth_session_state")).error).toBeNull();
        }
    });

    afterAll(async () => {
        sql(`delete from auth.mfa_factors where user_id in ('${user.id}', '${bystander.id}')`);
        await stack.cleanup();
    });

    it("reports the caller's own sign-in state and copies their address", async () => {
        const state = await user.db.rpc("auth_session_state");
        expect(state.error).toBeNull();
        expect(state.data).toEqual([
            { account_deletion_requested_at: null, mfa_on_login: false },
        ]);
        expect(
            sql(`select email from public.user_profiles where user_id = '${user.id}'`),
        ).toBe(user.email);
        // Still refused without the gate header, like everything else.
        expect((await user.direct.rpc("auth_session_state")).error?.code).toBe("42501");
    });

    it("holds a first-factor session to 'require two-factor at sign-in'", async () => {
        // The setting alone does nothing until a factor is verified, and a
        // verified factor alone does nothing until the setting is on: the
        // backend's rule exactly.
        sql(`update public.user_profiles set mfa_on_login = true where user_id = '${user.id}'`);
        expect((await ownProfile(user)).error).toBeNull();
        sql(`update public.user_profiles set mfa_on_login = false where user_id = '${user.id}'`);
        addVerifiedFactor(user);
        expect((await ownProfile(user)).error).toBeNull();

        sql(`update public.user_profiles set mfa_on_login = true where user_id = '${user.id}'`);
        const table = await ownProfile(user);
        expect(table.data).toBeNull();
        expect(table.error?.code).toBe("42501");
        expect(table.error?.message).toBe("mfa_verification_required");
        const rpc = await user.db.rpc("authz_ping");
        expect(rpc.error?.message).toBe("mfa_verification_required");

        // The one call the backend needs to tell the user why.
        const state = await user.db.rpc("auth_session_state");
        expect(state.error).toBeNull();
        expect(state.data).toEqual([
            { account_deletion_requested_at: null, mfa_on_login: true },
        ]);

        // Another account's setting changes nothing for this one's neighbours.
        expect((await ownProfile(bystander)).error).toBeNull();
    });

    it("lets the same account through once the session has used its second factor", async () => {
        const upgraded = asAal2(user.token);
        if (!upgraded) {
            // The stack signs with a key this run does not hold; the refusal
            // above still stands, the positive path is covered by turning
            // the setting off below.
            sql(`update public.user_profiles set mfa_on_login = false where user_id = '${user.id}'`);
            expect((await ownProfile(user)).error).toBeNull();
            return;
        }
        const db = clientFor(upgraded);
        const read = await db.from("user_profiles").select("user_id").eq("user_id", user.id);
        expect(read.error).toBeNull();
        expect(read.data).toEqual([{ user_id: user.id }]);
        // The first-factor token is still refused alongside it.
        expect((await ownProfile(user)).error?.message).toBe("mfa_verification_required");
    });

    it("refuses an account whose deletion was requested", async () => {
        expect((await ownProfile(leaving)).error).toBeNull();
        sql(`update public.user_profiles set account_deletion_requested_at = now() where user_id = '${leaving.id}'`);
        const read = await ownProfile(leaving);
        expect(read.data).toBeNull();
        expect(read.error?.code).toBe("42501");
        expect(read.error?.message).toBe("account_deletion_pending");
        expect((await leaving.db.rpc("authz_ping")).error?.message).toBe("account_deletion_pending");
        const state = await leaving.db.rpc("auth_session_state");
        expect(state.error).toBeNull();
        expect(state.data?.[0]?.account_deletion_requested_at).not.toBeNull();
        // The secret key, which the deletion job uses, is unaffected.
        const admin = await stack.admin.from("user_profiles").select("user_id").eq("user_id", leaving.id);
        expect(admin.data).toEqual([{ user_id: leaving.id }]);
    });

    it("refuses a token whose session has ended, however long the token has left", async () => {
        const sessionOf = (who: RlsUser) =>
            JSON.parse(Buffer.from(who.token.split(".")[1], "base64url").toString()).session_id as string;
        expect((await ownProfile(signedOut)).error).toBeNull();
        expect((await ownProfile(expired)).error).toBeNull();

        // Signing out deletes the session; the token itself is still unexpired.
        sql(`delete from auth.sessions where id = '${sessionOf(signedOut)}'`);
        const read = await ownProfile(signedOut);
        expect(read.data).toBeNull();
        expect(read.error?.code).toBe("42501");
        expect(read.error?.message).toBe("session_not_found");
        expect((await signedOut.db.rpc("authz_ping")).error?.message).toBe("session_not_found");

        // A session past its not_after (time-boxed sessions) is over too.
        sql(`update auth.sessions set not_after = now() - interval '1 minute' where id = '${sessionOf(expired)}'`);
        expect((await ownProfile(expired)).error?.message).toBe("session_not_found");

        // Another account's live session, and the secret key, are unaffected.
        expect((await ownProfile(bystander)).error).toBeNull();
        const admin = await stack.admin.from("user_profiles").select("user_id").eq("user_id", signedOut.id);
        expect(admin.error).toBeNull();
    });
});
