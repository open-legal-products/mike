import { createHmac, randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { databaseIdentity } from "../../lib/auth/credential";
import {
    createRlsStack,
    endSession,
    expireSession,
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
            return `${text}.${createHmac("sha256", key).update(text).digest("base64url")}`;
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
