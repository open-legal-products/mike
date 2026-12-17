import { createHmac, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    createRlsStack,
    GATE_HEADER,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
} from "../helpers/rlsStack";
import { runTokenRenewer } from "../../lib/runTokens";
import { SessionToken, tokenExpiry } from "../../lib/sessionToken";
import type { Db } from "../../lib/supabase";

// Keeping a long run's access in user mode (20261217_01): a run's token is
// exchanged for a short-lived one only while the database, asked as that
// user, says the session exists and a run is open. These tests put the
// signed tokens to the real data API and gate.
const jwtSecret = process.env.SUPABASE_TEST_JWT_SECRET;
const maybeDescribe = rlsStackAvailable && jwtSecret ? describe : describe.skip;

const userDb = (token: string): Db =>
    createClient(process.env.SUPABASE_TEST_URL!, process.env.SUPABASE_TEST_ANON_KEY!, {
        accessToken: async () => token,
        global: { headers: { [GATE_HEADER]: process.env.SUPABASE_TEST_GATE_SECRET! } },
        auth: { persistSession: false, autoRefreshToken: false },
    });

maybeDescribe("run token renewal", () => {
    let stack: RlsStack;
    let owner: RlsUser;
    let other: RlsUser;
    let renew: (token: string) => Promise<string | null>;

    const openRun = (who: RlsUser) => {
        const id = randomUUID();
        sql(
            `insert into public.assistant_turn_runs (message_id, surface, chat_id, user_id, expires_at)
             values ('${id}', 'chat', '${randomUUID()}', '${who.id}', now() + interval '25 hours')`,
        );
        return id;
    };
    const closeRuns = (who: RlsUser) =>
        sql(`update public.assistant_turn_runs set closed_at = now() where user_id = '${who.id}'`);
    const ownProfile = (token: string) =>
        userDb(token).from("user_profiles").select("user_id");

    beforeAll(async () => {
        stack = createRlsStack();
        owner = await stack.createUser("run-owner");
        other = await stack.createUser("run-other");
        renew = runTokenRenewer(userDb, { SUPABASE_RUN_TOKEN_SECRET: jwtSecret })!;
    });
    afterAll(async () => {
        await stack?.cleanup();
    });

    it("is refused while the user has no run open", async () => {
        closeRuns(owner);
        expect(await renew(owner.token)).toBeNull();
    });

    it("gives a run a token the data API accepts as the same user, again and again", async () => {
        openRun(owner);
        const first = await renew(owner.token);
        expect(first).not.toBeNull();
        expect(first).not.toBe(owner.token);
        expect(tokenExpiry(first!)! - Date.now()).toBeLessThanOrEqual(15 * 60_000);

        const read = await ownProfile(first!);
        expect(read.error).toBeNull();
        expect(read.data).toEqual([{ user_id: owner.id }]);

        // A renewed token renews in turn: this is how a run lasts hours.
        const second = await renew(first!);
        expect((await ownProfile(second!)).data).toEqual([{ user_id: owner.id }]);
    });

    it("keeps a run's client working past the expiry of the token it started with", async () => {
        openRun(owner);
        // The owner's own session, as a token with about six seconds left:
        // the data API allows a token 30 seconds past its expiry.
        const claims = JSON.parse(
            Buffer.from(owner.token.split(".")[1], "base64url").toString("utf8"),
        );
        const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
        const body = `${header}.${Buffer.from(
            JSON.stringify({ ...claims, exp: Math.floor(Date.now() / 1000) - 24 }),
        ).toString("base64url")}`;
        const shortLived = `${body}.${createHmac("sha256", jwtSecret!)
            .update(body)
            .digest("base64url")}`;

        const kept = new SessionToken(shortLived, renew);
        const left = new SessionToken(shortLived);
        let finished = false;
        kept.keepFresh(() => finished);
        left.keepFresh(() => finished);
        const read = (session: SessionToken) =>
            createClient(process.env.SUPABASE_TEST_URL!, process.env.SUPABASE_TEST_ANON_KEY!, {
                accessToken: async () => session.current(),
                global: { headers: { [GATE_HEADER]: process.env.SUPABASE_TEST_GATE_SECRET! } },
            })
                .from("user_profiles")
                .select("user_id");

        await new Promise((resolve) => setTimeout(resolve, 10_000));
        finished = true;
        expect((await read(kept)).data).toEqual([{ user_id: owner.id }]);
        // Without renewal the same client is refused, as it was before.
        expect((await read(left)).error?.code).toMatch(/^PGRST30/);
    }, 20_000);

    it("does not let one user's open run renew another user's token", async () => {
        openRun(owner);
        closeRuns(other);
        expect(await renew(other.token)).toBeNull();
    });

    it("stops when the run ends", async () => {
        openRun(owner);
        const live = await renew(owner.token);
        closeRuns(owner);
        expect(await renew(live!)).toBeNull();
    });

    it("is refused for a token the project did not sign", async () => {
        openRun(owner);
        const [header, payload] = owner.token.split(".");
        const forged = `${header}.${payload}.${createHmac("sha256", "not-the-secret")
            .update(`${header}.${payload}`)
            .digest("base64url")}`;
        expect(await renew(forged)).toBeNull();
    });

    it("stops when the user signs out, even with a run still open", async () => {
        const leaving = await stack.createUser("run-leaving");
        openRun(leaving);
        const live = await renew(leaving.token);
        expect(live).not.toBeNull();
        sql(`delete from auth.sessions where user_id = '${leaving.id}'`);
        expect(await renew(live!)).toBeNull();
        expect(await renew(leaving.token)).toBeNull();
    });

    it("stops for an account whose deletion was requested", async () => {
        const deleting = await stack.createUser("run-deleting");
        openRun(deleting);
        sql(
            `update public.user_profiles set account_deletion_requested_at = now() where user_id = '${deleting.id}'`,
        );
        expect(await renew(deleting.token)).toBeNull();
    });
});
