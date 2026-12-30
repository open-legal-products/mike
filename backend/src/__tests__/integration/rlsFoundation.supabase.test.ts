import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    createRlsStack,
    outcome,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
} from "../helpers/rlsStack";

// The request gate and the identity helpers every policy is built on
// (migrations 20261216_01 and _02). Runs against a real stack; see
// scripts/test-stack.sh.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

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

        const direct = await alice.direct.rpc("authz_ping");
        expect(direct.data).toBeNull();
        expect(direct.error?.code).toBe("42501");
    });

    it("refuses a wrong gate secret and an anonymous caller", async () => {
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

    it("refuses a direct request on every route into the data API", async () => {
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
        const keys = await alice.db.schema("authz" as never).from("gate_keys").select("*");
        expect(keys.error).not.toBeNull();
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
