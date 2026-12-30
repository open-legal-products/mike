import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    createRlsStack,
    outcome,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
    throughDataApi,
} from "../helpers/rlsStack";

// The request gate and the identity helpers every policy is built on
// (migrations 20261216_01 and _02). Runs against a real stack; see
// scripts/test-stack.sh.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;
/**
 * For what only the data API can be asked. Where the data is reached directly
 * there is no such route, and rlsUserLogin tries the login in its place; the
 * test is then not declared at all, so that a skipped test always means a
 * stack that is not running.
 */
const dataApiIt: typeof it = throughDataApi ? it : (((): void => undefined) as unknown as typeof it);

maybeDescribe("authz foundation: request gate and caller identity", () => {
    let stack: RlsStack;
    let alice: RlsUser;
    let unconfirmed: RlsUser;

    beforeAll(async () => {
        stack = createRlsStack();
        alice = await stack.createUser("alice");
        unconfirmed = await stack.createUser("unconfirmed", { confirmed: false });
    });

    afterAll(async () => {
        await stack.cleanup();
    });

    it("lets a signed-in user through only with the backend's gate header", async () => {
        const through = await alice.db.rpc("authz_ping");
        expect(through.error).toBeNull();
        expect(through.data).toBe(true);

        // Around the backend, nothing that depends on who is asking is answered.
        const direct = await alice.direct.rpc("auth_session_state");
        expect(direct.data).toBeNull();
        expect(direct.error?.code).toBe("42501");
        // The data API refuses even a question that does not.
        if (throughDataApi) expect((await alice.direct.rpc("authz_ping")).error?.code).toBe("42501");
    });

    dataApiIt("refuses a wrong gate secret and an anonymous caller", async () => {
        const url = process.env.SUPABASE_TEST_URL!;
        const anonKey = process.env.SUPABASE_TEST_ANON_KEY!;
        const call = (headers: Record<string, string>) =>
            fetch(`${url}/rest/v1/rpc/authz_ping`, {
                method: "POST",
                headers: { "content-type": "application/json", apikey: anonKey, ...headers },
                body: "{}",
            });

        const wrong = await call({
            authorization: `Bearer ${alice.token}`,
            "x-mike-backend": "x".repeat(64),
        });
        expect(wrong.status).toBe(403);

        const anonymous = await call({
            "x-mike-backend": process.env.SUPABASE_TEST_GATE_SECRET!,
        });
        expect([401, 403]).toContain(anonymous.status);
    });

    // What an install that never turns the mode on sees after upgrading:
    // nothing new. The anonymous role holds no table and no function, so
    // each refuses it as before the gate, and the API's description, which
    // a gateway asks for to see that PostgREST is up, is still served.
    dataApiIt("answers an anonymous request as it did before the gate", async () => {
        const url = process.env.SUPABASE_TEST_URL!;
        const anonKey = process.env.SUPABASE_TEST_ANON_KEY!;
        const ask = async (path: string, init: RequestInit = {}) => {
            const response = await fetch(`${url}/rest/v1${path}`, {
                ...init,
                headers: { "content-type": "application/json", apikey: anonKey, ...(init.headers as Record<string, string>) },
            });
            const body = await response.json().catch(() => null);
            return { status: response.status, message: (body as { message?: string } | null)?.message ?? "" };
        };
        expect((await ask("/")).status).toBe(200);
        expect(await ask("/user_profiles?select=user_id")).toEqual({ status: 401, message: "permission denied for table user_profiles" });
        expect(await ask("/projects", { method: "POST", body: JSON.stringify({ name: "x" }) }))
            .toEqual({ status: 401, message: "permission denied for table projects" });
        expect(await ask("/rpc/authz_ping", { method: "POST", body: "{}" }))
            .toEqual({ status: 401, message: "permission denied for function authz_ping" });
        // The gate secret is no key for it either: it has nothing to open.
        expect((await ask("/user_profiles?select=user_id", { headers: { "x-mike-backend": process.env.SUPABASE_TEST_GATE_SECRET! } })).status).toBe(401);
    });

    dataApiIt("refuses a direct request on every route into the data API", async () => {
        // A table read, a function call and GraphQL all pass the same gate.
        expect((await outcome(alice.direct.from("user_profiles").select("user_id"))).errorCode).toBe("42501");
        const graphql = await fetch(`${process.env.SUPABASE_TEST_URL}/graphql/v1`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                apikey: process.env.SUPABASE_TEST_ANON_KEY!,
                authorization: `Bearer ${alice.token}`,
            },
            body: JSON.stringify({ query: "{ __typename }" }),
        });
        // 404 where the stack has no GraphQL at all (plain Postgres with PostgREST).
        expect([403, 404]).toContain(graphql.status);
    });

    it("keeps the gate helpers and key store out of reach", async () => {
        // authz is not an API schema, so its functions are not endpoints.
        const register = await alice.db.rpc("register_gate_key", {
            p_secret: "y".repeat(64),
        });
        expect(register.error).not.toBeNull();
        if (throughDataApi) {
            const keys = await alice.db.schema("authz" as never).from("gate_keys").select("*");
            expect(keys.error).not.toBeNull();
        }
        // Whichever way a signed-in user's statements arrive, they run as this
        // role, which holds nothing of the keys the database trusts.
        const reach = (what: string) =>
            sql(`select has_table_privilege('authenticated', 'authz.${what}', 'select, insert, update, delete')`);
        expect([reach("gate_keys"), reach("identity_keys"), reach("jwt_secrets")]).toEqual(["f", "f", "f"]);
        for (const helper of [
            "register_gate_key(text, text)", "register_jwt_secret(text, boolean)", "sign_identity(text)",
            "hmac_sha256(bytea, bytea)", "verified_jwt(text)", "has_verified_factor(uuid, boolean)",
        ]) {
            expect(sql(`select has_function_privilege('authenticated', 'authz.${helper}', 'execute')`)).toBe("f");
        }
    });

    it("derives the caller's address from auth.users, and only once confirmed", () => {
        const as = (user: RlsUser, expression: string) =>
            sql(
                `begin; select set_config('request.jwt.claims', '{"sub":"${user.id}","role":"authenticated"}', true); set local role authenticated; select '[' || (${expression})::text || ']'; rollback;`,
            ).split("\n").pop()?.slice(1, -1);
        expect(as(alice, "authz.email()")).toBe(alice.email);
        expect(as(unconfirmed, "authz.email()")).toBe("");
        expect(as(alice, "authz.is_trusted_caller()")).toBe("false");
        expect(as(alice, `authz.actor_is('${alice.id}'::uuid)`)).toBe("true");
        expect(as(alice, `authz.actor_is('${unconfirmed.id}'::uuid)`)).toBe("false");
        expect(as(alice, `authz.actor_email_is('${unconfirmed.email}')`)).toBe("false");
        expect(as(alice, "authz.actor_email_is('')")).toBe("true");
        // A direct session is the deployment's own path.
        expect(sql("select authz.is_trusted_caller()")).toBe("t");
    });

    it("still serves the secret key, which the worker uses", async () => {
        const ping = await stack.admin.rpc("authz_ping");
        expect(ping.error).toBeNull();
        expect(ping.data).toBe(true);
    });
});
