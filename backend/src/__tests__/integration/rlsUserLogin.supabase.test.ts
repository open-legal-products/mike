import { createHmac, randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { databaseIdentity } from "../../lib/auth/credential";
import { Connections, type Acting, type PostgresSettings } from "../../lib/db/postgres/pool";
import { verifyRole } from "../../lib/db/postgres/role";
import { USER_LOGIN } from "../../lib/db/postgres/userLogin";
import {
    addVerifiedFactor,
    createRlsStack,
    endSession,
    expireSession,
    hs256,
    rlsStackAvailable,
    sql,
    supabaseAuthTokens,
    throughDataApi,
    type RlsStack,
    type RlsUser,
} from "../helpers/rlsStack";

// The login a request's statements run on where the data is reached directly
// (DB_ACCESS_MODE=user with MIKE_USER_DATABASE_URL), tried the way somebody
// holding a copy of it would: in SQL of their own, not through the backend.
// What it must not be able to do is read a row before the database has looked
// up a live session, say whose request it is by itself, or get out of the
// role the policies are written for
// (migrations/20261229_04_request_identity.sql).
//
// Through the data API there is no such login: rlsFoundation and rlsGate try
// the gate, which stands in the same place.
const maybeDescribe = rlsStackAvailable && !throughDataApi ? describe : describe.skip;

const REFUSED = "42501";

/** Public reference data every signed-in user reads alike; no row of it is anybody's. */
const SAME_FOR_EVERYONE = new Set([
    "courtlistener_citation_index",
    "courtlistener_opinion_cluster_index",
    "mike_skills",
    "mike_skill_assets",
]);

type Outcome = { rows: Record<string, unknown>[]; code: null } | { rows: null; code: string; message: string };

maybeDescribe("the login requests act on, used directly", () => {
    let stack: RlsStack;
    let alice: RlsUser;
    let bob: RlsUser;
    let project = "";
    let chat = "";
    const connections: Client[] = [];

    /** A connection of the login's own, as the backend's pool opens it and no more. */
    const connect = async (): Promise<Client> => {
        const client = new Client({ connectionString: process.env.MIKE_USER_DATABASE_URL });
        await client.connect();
        connections.push(client);
        return client;
    };

    /** One statement's answer, with the refusal's code where it was refused. */
    const ask = async (client: Client, text: string, values: unknown[] = []): Promise<Outcome> => {
        try {
            return { rows: (await client.query(text, values)).rows, code: null };
        } catch (error) {
            const { code, message } = error as { code?: string; message: string };
            return { rows: null, code: code ?? "?", message };
        }
    };

    /**
     * `statements` in one transaction of their own, rolled back. The answers
     * come back in order; after a refusal the rest of a transaction is not
     * run, as in any transaction.
     */
    const transaction = async (client: Client, statements: Array<string | [string, unknown[]]>): Promise<Outcome[]> => {
        await client.query("begin");
        const answers: Outcome[] = [];
        try {
            for (const statement of statements) {
                const [text, values] = typeof statement === "string" ? [statement, []] : statement;
                const answer = await ask(client, text, values);
                answers.push(answer);
                if (answer.code) break;
            }
        } finally {
            await client.query("rollback");
        }
        return answers;
    };

    /** What the backend sends first for `user`: the role, then the credential for the database to look up. */
    const opening = (user: RlsUser): Array<string | [string, unknown[]]> => {
        const { scheme, credential } = databaseIdentity(user.token);
        return [
            "set local role authenticated",
            ["select authz.begin_request($1, $2, 'GET', '/projects')", [scheme, credential]],
        ];
    };

    const last = (answers: Outcome[]) => answers[answers.length - 1];

    beforeAll(async () => {
        stack = createRlsStack();
        alice = await stack.createUser("login-alice");
        bob = await stack.createUser("login-bob");
        project = sql(`insert into public.projects (user_id, name) values ('${alice.id}', 'Alice only') returning id`).split("\n")[0];
        chat = sql(`insert into public.chats (user_id, project_id, title) values ('${alice.id}', '${project}', 'Alice chat') returning id`).split("\n")[0];
    }, 60_000);

    afterAll(async () => {
        for (const client of connections) await client.end().catch(() => undefined);
        if (project) sql(`delete from public.chats where id = '${chat}'; delete from public.projects where id = '${project}'`);
        await stack?.cleanup();
    });

    it("is a login with nothing of its own: no rows, no bypass, no way to become another role", async () => {
        const client = await connect();
        const login = (await client.query("select session_user::text as name")).rows[0].name as string;
        expect(
            sql(`select rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication or rolinherit
                   from pg_roles where rolname = '${login}'`),
        ).toBe("f");
        // Not even a table's name is granted to the login itself; it inherits nothing.
        expect((await ask(client, "select id from public.projects")).code).toBe(REFUSED);
        expect((await ask(client, "select public.authz_ping()")).code).toBe(REFUSED);
        for (const role of ["service_role", "mike_app", "postgres", "supabase_admin", "authenticator"]) {
            const exists = sql(`select count(*) from pg_roles where rolname = '${role}'`) === "1";
            if (!exists) continue;
            expect((await ask(client, `set role ${role}`)).code, role).toBe(REFUSED);
            expect((await ask(client, `set session authorization ${role}`)).code, role).toBe(REFUSED);
        }
        // Switching row-level security off is an error for it, not a way around.
        const off = await transaction(client, ["set local role authenticated", "set local row_security = off", "select id from public.projects"]);
        expect(last(off).code).toBe(REFUSED);
    });

    it("can make nothing, not even for the length of its connection", async () => {
        const client = await connect();
        const attempts = [
            "create temporary table projects (id uuid, user_id uuid, name text)",
            "create temp table t as select 1 as x",
            "create function pg_temp.uid() returns uuid language sql as 'select null::uuid'",
            "create type pg_temp.shadow as (x int)",
            "create table public.made_by_the_login (x int)",
            "create schema made_by_the_login",
        ];
        for (const statement of attempts) {
            expect((await ask(client, statement)).code, statement).toBe(REFUSED);
            expect(last(await transaction(client, [...opening(alice), statement])).code, statement).toBe(REFUSED);
        }
    });

    it("is refused at startup when it has been given more than it is for", async () => {
        const purpose = { ...USER_LOGIN, signIn: supabaseAuthTokens ? null : [] };
        const check = async () => {
            const pool = new Connections({ connectionString: process.env.MIKE_USER_DATABASE_URL!, poolMax: 1, rowSecurity: true });
            try {
                await verifyRole(pool, purpose);
                return null;
            } catch (error) {
                return (error as Error).message;
            } finally {
                await pool.close();
            }
        };
        expect(await check()).toBeNull();

        const database = sql("select current_database()");
        sql(`grant temporary on database "${database}" to public`);
        try {
            expect(await check()).toContain("temporary tables");
        } finally {
            sql(`revoke temporary on database "${database}" from public`);
        }
        sql("grant service_role to mike_user");
        try {
            expect(await check()).toContain("service_role");
        } finally {
            sql("revoke service_role from mike_user");
        }
        expect(await check()).toBeNull();
    });

    it("reads no row of anybody's, in any table, before a session has been looked up", async () => {
        const tables = sql(
            `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
              where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm')
                and has_table_privilege('authenticated', c.oid, 'select') order by 1`,
        ).split("\n").filter(Boolean);
        expect(tables.length).toBeGreaterThan(40);
        expect(tables).toContain("projects");
        // There is something to find: the same question, asked by the owner.
        expect(sql(`select count(*) from public.projects where id = '${project}'`)).toBe("1");

        const client = await connect();
        const seen: Record<string, number | string> = {};
        for (const table of tables) {
            if (SAME_FOR_EVERYONE.has(table)) continue;
            const answer = last(await transaction(client, ["set local role authenticated", `select count(*)::int as n from public.${table}`]));
            if (answer.code === REFUSED) continue;
            seen[table] = answer.code ?? (answer.rows[0].n as number);
        }
        // A table answers only where no policy asks who is there, and then with nothing.
        expect(Object.entries(seen).filter(([, rows]) => rows !== 0)).toEqual([]);

        // Writes and functions are refused the same way.
        const writes = [
            `insert into public.projects (user_id, name) values ('${alice.id}', 'planted')`,
            `update public.projects set name = 'taken' where id = '${project}' returning id`,
            `delete from public.projects where id = '${project}' returning id`,
            "select * from public.auth_session_state()",
            `select * from public.get_projects_overview('${alice.id}', '${alice.email}')`,
        ];
        for (const statement of writes) {
            const answer = last(await transaction(client, ["set local role authenticated", statement]));
            expect(answer.code, statement).toBe(REFUSED);
        }
        expect(sql(`select name from public.projects where id = '${project}'`)).toBe("Alice only");
    });

    it("cannot say whose request it is: claims, a forged note and a copied one are all refused", async () => {
        const client = await connect();
        const read = `select id from public.projects where id = '${project}'`;
        const asked = async (...statements: Array<string | [string, unknown[]]>) =>
            last(await transaction(client, ["set local role authenticated", ...statements, read]));

        // What PostgREST would have set, which this login can set as well as anyone.
        const claims = JSON.stringify({ sub: alice.id, role: "authenticated", aal: "aal2", email: alice.email });
        expect((await asked(["select set_config('request.jwt.claims', $1, true)", [claims]])).code).toBe(REFUSED);
        expect((await asked(
            ["select set_config('request.jwt.claims', $1, true)", [claims]],
            ["select set_config('request.jwt.claim.sub', $1, true)", [alice.id]],
            `select set_config('request.headers', '{"x-mike-backend":"${"x".repeat(64)}"}', true)`,
        )).code).toBe(REFUSED);

        // A note of its own making: unsigned, signed with a guess, and empty.
        const payload = JSON.stringify({ sub: alice.id, aal: "aal2", session_id: randomUUID(), pid: 0, at: "0" });
        for (const note of [
            payload,
            `.${payload}`,
            `${"0".repeat(64)}.${payload}`,
            `${createHmac("sha256", "guess").update(payload).digest("hex")}.${payload}`,
        ]) {
            expect((await asked(["select set_config('authz.identity', $1, true)", [note]])).code, note.slice(0, 12)).toBe(REFUSED);
        }

        // The key that signs a note, and the functions that use it, are out of reach.
        for (const statement of [
            "select * from authz.identity_keys",
            "select * from authz.jwt_secrets",
            "select authz.sign_identity('{}')",
            "select authz.hmac_sha256('a'::bytea, 'b'::bytea)",
            "select authz.verified_jwt('a.b.c')",
            "select * from auth.sessions",
            "select * from auth.users",
        ]) {
            const answer = last(await transaction(client, ["set local role authenticated", statement]));
            expect(answer.code, statement).toBe(REFUSED);
        }

        // Bob's own note, which the database did sign, carried somewhere else.
        const own = await transaction(client, [...opening(bob), "select current_setting('authz.identity') as note, authz.uid() as uid"]);
        const note = last(own).rows?.[0].note as string;
        expect(last(own).rows?.[0].uid).toBe(bob.id);
        expect(note).toContain(bob.id);
        // In a later transaction on the same connection it has lapsed...
        const replayed = await transaction(client, [
            "set local role authenticated",
            ["select set_config('authz.identity', $1, true)", [note]],
            "select authz.uid() as uid",
        ]);
        expect(last(replayed).code).toBe(REFUSED);
        // ...and on another connection it was never good.
        const elsewhere = await connect();
        const moved = await transaction(elsewhere, [
            "set local role authenticated",
            ["select set_config('authz.identity', $1, true)", [note]],
            "select authz.uid() as uid",
        ]);
        expect(last(moved).code).toBe(REFUSED);
        // Rewritten to name Alice, its signature no longer fits.
        const renamed = note.split(bob.id).join(alice.id);
        const within = await transaction(client, [
            ...opening(bob),
            ["select set_config('authz.identity', $1, true)", [renamed]],
            "select authz.uid() as uid",
        ]);
        expect(last(within).code).toBe(REFUSED);

        // A note set for the whole session does not outlive the transaction that opens a request.
        await client.query("select set_config('authz.identity', $1, false)", [note]);
        const lingering = await transaction(client, ["set local role authenticated", "select authz.uid() as uid"]);
        expect(last(lingering).code).toBe(REFUSED);
        await client.query("reset authz.identity");
    });

    it("is told who a request is only by a credential the database finds", async () => {
        const client = await connect();
        const begin = async (scheme: string, credential: string | null) =>
            last(await transaction(client, [
                "set local role authenticated",
                ["select authz.begin_request($1, $2, 'GET', '/projects')", [scheme, credential]],
                "select authz.uid() as uid",
            ]));

        const { scheme, credential } = databaseIdentity(bob.token);
        expect((await begin(scheme, credential)).rows?.[0].uid).toBe(bob.id);

        // Things that name a user without being that user's session.
        for (const guess of [alice.id, alice.email, "", null, credential.slice(0, -2), `${credential}x`, bob.token === credential ? "x" : bob.token]) {
            const answer = await begin(scheme, guess);
            expect(answer.code, String(guess).slice(0, 8)).toBe(REFUSED);
        }
        expect((await begin("other", credential)).code).toBe("22023");
        // The other kind of credential is not accepted for this kind of account.
        expect((await begin(scheme === "session" ? "jwt" : "session", credential)).code).toBe(REFUSED);

        // Without the role the policies are written for, there is no request to open.
        const bare = await ask(client, "select authz.begin_request($1, $2, 'GET', '/projects')", [scheme, credential]);
        expect(bare.code).toBe(REFUSED);
    });

    // Declared only where there are such tokens: the built-in sign-in has none to verify.
    const jwtIt: typeof it = supabaseAuthTokens ? it : (((): void => undefined) as unknown as typeof it);
    jwtIt("verifies a Supabase Auth token itself: signature, algorithm, expiry and role", async () => {
        const client = await connect();
        const begin = async (token: string) =>
            last(await transaction(client, [
                "set local role authenticated",
                ["select authz.begin_request('jwt', $1, 'GET', '/projects')", [token]],
                "select authz.uid() as uid",
            ]));
        const [header, body, signature] = alice.token.split(".");
        const claims = JSON.parse(Buffer.from(body, "base64url").toString()) as Record<string, unknown>;
        const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
        const signed = (head: object, payload: object, key: string) => {
            const text = `${encode(head)}.${encode(payload)}`;
            return `${text}.${hs256(text, key)}`;
        };
        expect((await begin(alice.token)).rows?.[0].uid).toBe(alice.id);

        // Bob's claims rewritten to name Alice, under each signature he could offer.
        const bobClaims = JSON.parse(Buffer.from(bob.token.split(".")[1], "base64url").toString()) as Record<string, unknown>;
        const forged = { ...bobClaims, sub: alice.id, session_id: claims.session_id };
        const tried = [
            `${header}.${encode(forged)}.${bob.token.split(".")[2]}`,
            `${header}.${encode(forged)}.${signature}`,
            `${header}.${encode(forged)}.`,
            signed({ alg: "HS256", typ: "JWT" }, forged, "a-key-that-is-not-the-deployments-own-key"),
            `${encode({ alg: "none", typ: "JWT" })}.${encode(forged)}.`,
            signed({ alg: "HS512", typ: "JWT" }, forged, "x"),
            `${header}.${body}`,
            "not-a-token",
        ];
        for (const token of tried) expect((await begin(token)).code, token.slice(-12)).toBe(REFUSED);

        const secret = process.env.SUPABASE_TEST_JWT_SECRET;
        if (secret && JSON.parse(Buffer.from(header, "base64url").toString()).alg === "HS256") {
            const head = { alg: "HS256", typ: "JWT" };
            // Properly signed, and still refused: past its expiry, for another role, for no session.
            expect((await begin(signed(head, { ...claims, exp: Math.floor(Date.now() / 1000) - 5 }, secret))).code).toBe(REFUSED);
            expect((await begin(signed(head, { ...claims, exp: undefined }, secret))).code).toBe(REFUSED);
            expect((await begin(signed(head, { ...claims, role: "service_role" }, secret))).code).toBe(REFUSED);
            expect((await begin(signed(head, { ...claims, role: "anon" }, secret))).code).toBe(REFUSED);
            expect((await begin(signed(head, { ...claims, session_id: randomUUID() }, secret))).code).toBe(REFUSED);
            expect((await begin(signed(head, { ...claims, sub: bob.id }, secret))).code).toBe(REFUSED);
            expect((await begin(signed(head, claims, secret))).rows?.[0].uid).toBe(alice.id);
        }
    });

    // The words a statement is announced with are the login's own to choose
    // on a direct connection. A session that owes its second factor, or whose
    // account is being deleted, is spared a few things; naming one of them
    // must buy that thing and nothing more.
    it("gives a session that owes a sign-in rule only what the rule spares, whatever it says it is doing", async () => {
        const client = await connect();
        const owing = await stack.createUser("login-owing");
        const leaving = await stack.createUser("login-leaving");
        for (const user of [owing, leaving]) {
            sql(`insert into public.user_profiles (user_id, email) values ('${user.id}', '${user.email}') on conflict (user_id) do nothing`);
        }
        addVerifiedFactor(owing);
        sql(`update public.user_profiles set mfa_on_login = true where user_id = '${owing.id}'`);
        sql(`update public.user_profiles set account_deletion_requested_at = now() where user_id = '${leaving.id}'`);
        sql(`insert into public.user_router_models (user_id, router, model_id) values ('${owing.id}', 'openrouter', 'owing/model'), ('${alice.id}', 'openrouter', 'alice/model')`);

        type Step = string | [string, unknown[]];
        const saying = async (user: RlsUser, method: string, path: string, ...then: Step[]) => {
            const { scheme, credential } = databaseIdentity(user.token);
            return transaction(client, [
                "set local role authenticated",
                ["select authz.begin_request($1, $2, $3, $4)", [scheme, credential, method, path]],
                ...then,
            ]);
        };
        const refusedFor = (answer: Outcome, rule?: string) => {
            expect(answer.code, JSON.stringify(answer)).toBe(REFUSED);
            if (rule) expect(answer.code && answer.message).toBe(rule);
        };

        // Said honestly, each is turned away at the door.
        refusedFor(last(await saying(owing, "GET", "/projects")), "mfa_verification_required");
        refusedFor(last(await saying(leaving, "GET", "/projects")), "account_deletion_pending");
        // An account being deleted is not spared its profile.
        refusedFor(last(await saying(leaving, "GET", "/user_profiles")), "account_deletion_pending");

        const sparedPaths: Array<[string, string]> = [
            ["POST", "/rpc/auth_session_state"],
            ["POST", "/rpc/auth_session_identity"],
            ["POST", "/rpc/auth_end_own_sessions"],
            ["GET", "/user_profiles"],
            ["GET", "/user_router_models"],
            ["POST", "/rpc/own_api_key_status"],
            ["POST", "/rpc/reset_own_message_credits"],
        ];
        // What somebody holding the login would go on to do under that name.
        const reaching: Step[] = [
            "select authz.uid() as uid",
            "select id from public.projects",
            `select id from public.chats where id = '${chat}'`,
            `insert into public.projects (user_id, name) values ('${owing.id}', 'made without the second factor')`,
            `update public.user_profiles set mfa_on_login = false where user_id = '${owing.id}'`,
            `delete from public.user_router_models where user_id = '${owing.id}'`,
            ["select public.set_own_mfa_on_login($1, false)", [owing.id]],
            ["select public.request_account_deletion($1, $2)", [owing.id, owing.email]],
            ["select * from public.user_api_key_rows($1)", [owing.id]],
        ];
        for (const [method, path] of sparedPaths) {
            // The first two are refused by the rule's own name; the rest by it
            // or by a grant the login never had.
            for (const [index, statement] of reaching.entries()) {
                refusedFor(last(await saying(owing, method, path, statement)), index < 2 ? "mfa_verification_required" : undefined);
            }
        }
        for (const [method, path] of sparedPaths.slice(0, 3)) {
            refusedFor(last(await saying(leaving, method, path, "select id from public.projects")), "account_deletion_pending");
            refusedFor(last(await saying(leaving, method, path, "select user_id from public.user_profiles")), "account_deletion_pending");
        }
        expect(sql(`select mfa_on_login from public.user_profiles where user_id = '${owing.id}'`)).toBe("t");
        expect(sql(`select count(*) from public.projects where user_id = '${owing.id}'`)).toBe("0");

        // The spared thing itself, and only under its own name.
        const state = last(await saying(owing, "POST", "/rpc/auth_session_state", "select * from public.auth_session_state()"));
        expect(state.rows).toEqual([{ account_deletion_requested_at: null, mfa_on_login: true }]);
        expect(last(await saying(leaving, "POST", "/rpc/auth_session_state", "select mfa_on_login from public.auth_session_state()")).rows).toHaveLength(1);
        const profile = last(await saying(owing, "GET", "/user_profiles", "select user_id from public.user_profiles"));
        expect(profile.rows).toEqual([{ user_id: owing.id }]);
        const models = last(await saying(owing, "GET", "/user_router_models", "select model_id from public.user_router_models"));
        expect(models.rows).toEqual([{ model_id: "owing/model" }]);
        expect(last(await saying(owing, "POST", "/rpc/own_api_key_status", "select * from public.own_api_key_status()")).code).toBeNull();
        expect(last(await saying(owing, "POST", "/rpc/reset_own_message_credits", ["select public.reset_own_message_credits($1)", [owing.id]])).code).toBeNull();

        // One spared name does not open another's thing, nor anybody else's.
        refusedFor(last(await saying(owing, "GET", "/user_profiles", "select model_id from public.user_router_models")), "mfa_verification_required");
        refusedFor(last(await saying(owing, "GET", "/user_router_models", "select user_id from public.user_profiles")), "mfa_verification_required");
        refusedFor(last(await saying(owing, "POST", "/rpc/auth_session_state", "select * from public.own_api_key_status()")), "mfa_verification_required");
        refusedFor(last(await saying(owing, "POST", "/rpc/own_api_key_status", "select * from public.auth_session_state()")), "mfa_verification_required");
        expect(last(await saying(owing, "POST", "/rpc/reset_own_message_credits", ["select public.reset_own_message_credits($1)", [alice.id]])).code).toBe(REFUSED);

        // A spared call leaves nothing behind it: not when it returns, and not
        // when it is made to fail halfway and the failure is caught.
        refusedFor(
            last(await saying(owing, "POST", "/rpc/auth_session_state", "select * from public.auth_session_state()", "select id from public.projects")),
            "mfa_verification_required",
        );
        refusedFor(
            last(await saying(
                owing, "POST", "/rpc/reset_own_message_credits",
                "savepoint before",
                ["select public.reset_own_message_credits($1)", [alice.id]],
            )),
            "caller is not the acting user",
        );
        const caught = await saying(
            owing, "POST", "/rpc/reset_own_message_credits",
            `do $$ begin perform public.reset_own_message_credits('${alice.id}'); exception when others then null; end $$`,
            "select authz.uid() as uid",
        );
        refusedFor(last(caught), "mfa_verification_required");

        // The functions that widen a note are the owner's to call.
        for (const call of ["select authz.enter_spared('/rpc/auth_session_state')", "select authz.leave_spared()", "select authz.owed_sign_in_rule()"]) {
            expect(last(await saying(owing, "POST", "/rpc/auth_session_state", call)).code, call).toBe(REFUSED);
        }

        // With the second factor, or without the rule, the same session is whole again.
        sql(`update public.user_profiles set mfa_on_login = false where user_id = '${owing.id}'`);
        expect(last(await saying(owing, "POST", "/rpc/auth_session_state", "select authz.uid() as uid")).rows?.[0].uid).toBe(owing.id);
        sql(`delete from public.user_router_models where user_id in ('${owing.id}', '${alice.id}')`);
    });

    // The backend's own sign-in keeps a session's token sealed with a secret
    // of the sign-in's. What the table holds must be worth nothing to the
    // login requests act on: the database is handed the token itself.
    const builtinIt: typeof it = supabaseAuthTokens ? (((): void => undefined) as unknown as typeof it) : it;
    builtinIt("accepts a session's token and never what the sessions table holds", async () => {
        const client = await connect();
        const begin = async (credential: string) =>
            last(await transaction(client, [
                "set local role authenticated",
                ["select authz.begin_request('session', $1, 'GET', '/projects')", [credential]],
                "select authz.uid() as uid",
            ]));
        expect((await begin(alice.token)).rows?.[0].uid).toBe(alice.id);

        // Read from the table, as its reader or a backup would have it.
        const stored = sql(`select token from auth.sessions where user_id = '${alice.id}'`).split("\n");
        expect(stored.length).toBeGreaterThan(0);
        for (const value of stored) {
            expect(value).not.toBe(alice.token);
            expect((await begin(value)).code).toBe(REFUSED);
        }

        // Nor can the login seal a token, read the secret, or set one.
        for (const statement of [
            "select authz.sealed_session('x')",
            "select * from authz.session_secrets",
            `select authz.register_session_secret('${"k".repeat(40)}')`,
            "delete from authz.session_secrets",
        ]) {
            expect((await ask(client, statement)).code, statement).toBe(REFUSED);
            expect(last(await transaction(client, [...opening(alice), statement])).code, statement).toBe(REFUSED);
        }
        // It may ask whether a secret is the registered one, which tells it nothing it could use.
        expect(last(await transaction(client, ["set local role authenticated", "select authz.session_secret_is('x') as same"])).rows).toEqual([{ same: false }]);
    });

    builtinIt("says so when no session secret is registered, and finds nobody", async () => {
        const client = await connect();
        const secret = process.env.AUTH_SESSION_SECRET ?? "";
        expect(secret.length).toBeGreaterThanOrEqual(32);
        sql("delete from authz.session_secrets");
        try {
            const answer = last(await transaction(client, opening(alice)));
            expect(answer.code).toBe("55000");
            expect(answer.code && answer.message).toBe("session_secret_not_registered");
        } finally {
            sql(`select authz.register_session_secret('${secret}')`);
        }
        expect(last(await transaction(client, [...opening(alice), "select authz.uid() as uid"])).rows?.[0].uid).toBe(alice.id);
        // Another secret registered: yesterday's sessions are nobody's.
        sql(`select authz.register_session_secret('${"n".repeat(48)}')`);
        try {
            expect(last(await transaction(client, opening(alice))).code).toBe(REFUSED);
        } finally {
            sql(`select authz.register_session_secret('${secret}')`);
        }
    });

    builtinIt("tells a session who it is, keeps it alive while used, and ends it at its limits", async () => {
        const client = await connect();
        const kept = await stack.createUser("login-kept");
        const old = await stack.createUser("login-old");
        /** Committed, as the backend's own call is: the function writes. */
        const identity = async (user: RlsUser, max: number | null) => {
            await client.query("begin");
            try {
                await client.query("set local role authenticated");
                await client.query("select authz.begin_request('session', $1, 'POST', '/rpc/auth_session_identity')", [user.token]);
                const { rows } = await client.query("select * from public.auth_session_identity($1)", [max]);
                await client.query("commit");
                return rows;
            } catch (error) {
                await client.query("rollback");
                throw error;
            }
        };
        const [who] = await identity(kept, 30 * 86_400);
        expect(who).toMatchObject({ user_id: kept.id, email: kept.email, email_confirmed: true, aal: "aal1", second_factor: null });

        // Used a day before it would run out: it is given its thirty days again.
        sql(`update auth.sessions set expires_at = now() + interval '1 day' where user_id = '${kept.id}'`);
        await identity(kept, 30 * 86_400);
        expect(sql(`select expires_at > now() + interval '29 days' from auth.sessions where user_id = '${kept.id}'`)).toBe("t");
        // Used again the same day: left as it is.
        const before = sql(`select expires_at from auth.sessions where user_id = '${kept.id}'`);
        await identity(kept, 30 * 86_400);
        expect(sql(`select expires_at from auth.sessions where user_id = '${kept.id}'`)).toBe(before);

        // Older than the deployment lets a session get: ended, however recently used.
        sql(`update auth.sessions set created_at = now() - interval '2 days' where user_id = '${old.id}'`);
        expect(await identity(old, 86_400)).toEqual([]);
        expect(sql(`select count(*) from auth.sessions where user_id = '${old.id}'`)).toBe("0");
        expect(last(await transaction(client, opening(old))).code).toBe(REFUSED);

        // With an authenticator, the answer says there is one, beside whether this session has used it.
        addVerifiedFactor(kept);
        expect((await identity(kept, null))[0]).toMatchObject({ aal: "aal1", second_factor: true });
    });

    builtinIt("lets a session end its account's sessions, and only with the second factor where there is one", async () => {
        const client = await connect();
        const user = await stack.createUser("login-ending");
        const end = (token: string) =>
            (async () => {
                await client.query("begin");
                try {
                    await client.query("set local role authenticated");
                    await client.query("select authz.begin_request('session', $1, 'POST', '/rpc/auth_end_own_sessions')", [token]);
                    const { rows } = await client.query("select public.auth_end_own_sessions() as ended");
                    await client.query("commit");
                    return { ended: rows[0].ended as number, code: null as string | null, message: "" };
                } catch (error) {
                    await client.query("rollback");
                    const { code, message } = error as { code?: string; message: string };
                    return { ended: 0, code: code ?? "?", message };
                }
            })();

        addVerifiedFactor(user);
        const refused = await end(user.token);
        expect(refused).toMatchObject({ code: REFUSED, message: "insufficient_aal" });
        expect(sql(`select count(*) from auth.sessions where user_id = '${user.id}'`)).toBe("1");

        sql(`delete from auth.two_factors where user_id = '${user.id}'`);
        expect(await end(user.token)).toMatchObject({ ended: 1, code: null });
        expect(sql(`select count(*) from auth.sessions where user_id = '${user.id}'`)).toBe("0");
        // Bob's was not among them.
        expect(sql(`select count(*) from auth.sessions where user_id = '${bob.id}'`)).not.toBe("0");
    });

    // The backend's own pool, on one connection, so that every statement
    // here follows another on the same one.
    it("carries nobody from one statement to the next on a connection, however the first one ended", async () => {
        const open = (settings: Partial<PostgresSettings>) =>
            new Connections({ connectionString: process.env.MIKE_USER_DATABASE_URL!, poolMax: 1, rowSecurity: true, ...settings });
        const acting: Acting = { ...databaseIdentity(alice.token), method: "GET", path: "/projects" };
        const WHO = "select current_user::text as role, coalesce(current_setting('authz.identity', true), '') as note, pg_catalog.pg_backend_pid()::text as pid, pg_catalog.txid_current_if_assigned()::text as writing";
        const nobody = async (pool: Connections) => {
            const [row] = await pool.query(WHO);
            expect(row).toMatchObject({ role: "mike_user", note: "", writing: null });
            await expect(pool.query("select id from public.projects")).rejects.toMatchObject({ code: REFUSED });
            return row.pid;
        };

        const pool = open({});
        const cut = open({ answerTimeoutMs: 300, statementTimeoutMs: 0 });
        const stopped = open({ statementTimeoutMs: 200 });
        try {
            // Answered, written and read alike: the next statement is nobody's.
            const first = await nobody(pool);
            expect((await pool.query("select authz.uid()::text as uid", [], acting))[0].uid).toBe(alice.id);
            expect(await nobody(pool)).toBe(first);
            expect((await pool.read("select authz.uid()::text as uid", [], acting))[0].uid).toBe(alice.id);
            expect(await nobody(pool)).toBe(first);
            // Refused at the door, and failed inside.
            await expect(pool.query("select 1", [], { ...acting, credential: "not-a-session" })).rejects.toMatchObject({ code: REFUSED });
            expect(await nobody(pool)).toBe(first);
            await expect(pool.query("select 1/0", [], acting)).rejects.toMatchObject({ code: "22012" });
            expect(await nobody(pool)).toBe(first);
            await expect(pool.query("select id from public.projects for update", [], { ...acting, method: "POST" })).resolves.toHaveLength(1);
            expect(await nobody(pool)).toBe(first);

            // The database stops it: the transaction is over, and Alice with it.
            await expect(stopped.query("select pg_sleep(3)", [], acting)).rejects.toMatchObject({ code: "57014" });
            await nobody(stopped);

            // The backend stops waiting while Alice's statement still runs. The
            // connection it ran on is not used again: whoever asks next is on another.
            const before = (await cut.query(WHO))[0].pid;
            await expect(cut.query("select pg_sleep(3)", [], acting)).rejects.toBeDefined();
            expect(await nobody(cut)).not.toBe(before);
        } finally {
            await Promise.all([pool.close(), cut.close(), stopped.close()]);
        }
    }, 30_000);

    // A function that acts as the owner and takes an id or an address from
    // its caller is the caller's to aim, on a direct connection as through
    // the data API. Each must ask who is calling. This reads the catalog for
    // those whose text names none of the ways the schema asks, and holds
    // the rest to a list that has been read: a new one fails here until it is.
    it("has no function that acts as the owner on a caller's word without asking who is calling", () => {
        const asks =
            "(authz\\.uid|auth\\.uid|verified_identity|assert_actor|actor_is|actor_email_is|assert_trusted|is_trusted_caller|authz\\.can_|authz\\.is_|authz\\.has_|_access_role|_actor_role|_assert_manager|authz\\.assert_|authz\\.org_|authz\\.project_|authz\\.chat_|authz\\.document_role|authz\\.skill_role|authz\\.storage_object_verdict)";
        const found = sql(
            `select n.nspname || '.' || p.proname
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
             where n.nspname in ('public', 'authz') and p.prosecdef and p.pronargs > 0
               and has_function_privilege('authenticated', p.oid, 'execute')
               and p.prosrc !~* '${asks}'
             order by 1`,
        ).split("\n").filter(Boolean);
        expect(found).toEqual([
            // Establishes who is calling: its arguments are what it verifies.
            "authz.begin_request",
            // True or false about ids the caller already has: whether a folder
            // may sit under another, a message is in a chat, a version is of a
            // document. Written for constraints and policies; none returns a row.
            "authz.project_folder_parent_ok",
            "authz.review_chat_message_in_chat",
            // Whether the secret the caller already holds is the registered one.
            "authz.session_secret_is",
            "authz.skill_is_ownerless",
            // Which of the organization ids given are of the team kind, or personal.
            "authz.team_org_of",
            "authz.version_in_document",
            "authz.word_document_unused",
            // The published add-on catalog, the same for every signed-in user.
            "public.get_skill_addon_asset_files",
            "public.personal_org_ids_among",
        ]);
    });

    it("gives a signed-in user their own rows and nobody else's, whatever the statement", async () => {
        const client = await connect();
        const asBob = async (statement: string) => last(await transaction(client, [...opening(bob), statement]));
        const asAlice = async (statement: string) => last(await transaction(client, [...opening(alice), statement]));

        expect((await asAlice(`select id from public.projects where id = '${project}'`)).rows).toEqual([{ id: project }]);
        expect((await asBob(`select id from public.projects where id = '${project}'`)).rows).toEqual([]);
        expect((await asBob(`select id from public.chats where id = '${chat}'`)).rows).toEqual([]);
        expect((await asBob(`select count(*)::int as n from public.projects where user_id = '${alice.id}'`)).rows).toEqual([{ n: 0 }]);
        expect((await asBob(`select count(*)::int as n from public.user_profiles where user_id <> '${bob.id}'`)).rows).toEqual([{ n: 0 }]);
        // A subquery, a join and a set-returning function reach no further.
        expect((await asBob(`select (select name from public.projects where id = '${project}') as name`)).rows).toEqual([{ name: null }]);
        expect((await asBob(`select c.id from public.chats c join public.projects p on p.id = c.project_id where p.id = '${project}'`)).rows).toEqual([]);
        expect((await asBob(`update public.projects set name = 'taken' where id = '${project}' returning id`)).rows).toEqual([]);
        expect((await asBob(`delete from public.projects where id = '${project}' returning id`)).rows).toEqual([]);
        expect((await asBob(`insert into public.projects (user_id, name) values ('${alice.id}', 'planted') returning id`)).code).toBe(REFUSED);
        expect((await asBob(`insert into public.chats (user_id, project_id, title) values ('${bob.id}', '${project}', 'in hers') returning id`)).code).not.toBeNull();
        // Saying he is Alice, in the arguments a function takes, is checked against who he is.
        expect((await asBob(`select * from public.get_projects_overview('${alice.id}', '${alice.email}')`)).code).toBe(REFUSED);
        // The role cannot be left for a stronger one mid-request either.
        expect((await asBob("set local role service_role")).code).not.toBeNull();
        expect(sql(`select name from public.projects where id = '${project}'`)).toBe("Alice only");
        expect(sql(`select count(*) from public.projects where user_id = '${alice.id}' and name = 'planted'`)).toBe("0");
    });

    it("refuses a session that has ended or run out, on the next statement", async () => {
        const client = await connect();
        const gone = await stack.createUser("login-gone");
        const late = await stack.createUser("login-late");
        const works = async (user: RlsUser) => last(await transaction(client, [...opening(user), "select authz.uid() as uid"]));
        expect((await works(gone)).rows?.[0].uid).toBe(gone.id);
        expect((await works(late)).rows?.[0].uid).toBe(late.id);

        endSession(gone);
        expireSession(late);
        for (const user of [gone, late]) {
            const answer = await works(user);
            expect(answer.code).toBe(REFUSED);
            expect(answer.code && answer.message).toBe("session_not_found");
        }
        // Through the backend's own handle too.
        expect((await gone.db.from("projects").select("id")).error?.message).toBe("session_not_found");
        expect((await late.db.rpc("auth_session_state")).error?.message).toBe("session_not_found");
    });

    it("signs with HMAC-SHA256 as everyone else computes it", () => {
        const cases: Array<[Buffer, Buffer]> = [
            [Buffer.from("key"), Buffer.from("The quick brown fox jumps over the lazy dog")],
            [Buffer.alloc(0), Buffer.alloc(0)],
            [Buffer.alloc(64, 0xaa), Buffer.from("exactly one block of key")],
            [Buffer.alloc(131, 0xaa), Buffer.from("Test Using Larger Than Block-Size Key - Hash Key First")],
            [Buffer.from("k".repeat(40)), Buffer.alloc(300, 7)],
        ];
        for (const [key, message] of cases) {
            const ours = sql(`select encode(authz.hmac_sha256('\\x${key.toString("hex")}'::bytea, '\\x${message.toString("hex")}'::bytea), 'hex')`);
            expect(ours).toBe(createHmac("sha256", key).update(message).digest("hex"));
        }
    });
});
