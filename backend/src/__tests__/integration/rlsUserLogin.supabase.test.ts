import { createHmac, randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
// (migrations/20261229_11_authz_request_identity.sql).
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
type Step = string | [string, unknown[]];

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

    /**
     * What comes of asking a table for rows without an identity that may see
     * them: no row, and no refusal. A refusal raised for a row the statement's
     * own conditions found would say the row is there, and one raised under
     * some plans and not others would say what the planner knows of the table.
     */
    const shownNothing = (answer: Outcome, what = "") => {
        expect(answer.code, `${what}: ${answer.code === null ? "" : answer.message}`).toBeNull();
        if (answer.code !== null) return;
        // No row; or a count of none, or a "no" to whether there is one.
        const told = answer.rows.flatMap((row) => Object.values(row)).filter((value) => value !== null && value !== 0 && value !== false);
        expect(told, what).toEqual([]);
    };
    /** A statement that only reads, changes or removes rows of a table: no function, nothing new. */
    const asksForRows = (statement: string) =>
        /^(select [a-z_.]+ from public\.[a-z_]+( where [^()]*)?|update public\.[a-z_]+ set [^()]*|delete from public\.[a-z_]+ where [^()]*)$/.test(statement);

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

        // Not refused, but said: with no limit, a copy of the login's URL can
        // hold every connection the server has.
        const limit = sql("select rolconnlimit from pg_roles where rolname = 'mike_user'");
        const said = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        try {
            sql("alter role mike_user connection limit -1");
            expect(await check()).toBeNull();
            expect(said.mock.calls.flat().join(" ")).toContain("no connection limit");
            said.mockClear();
            sql("alter role mike_user connection limit 60");
            expect(await check()).toBeNull();
            expect(said.mock.calls.flat().join(" ")).not.toContain("no connection limit");
        } finally {
            said.mockRestore();
            sql(`alter role mike_user connection limit ${limit}`);
        }
    });

    // Past its limit the login is refused a connection, and the others are not.
    it("can hold its own share of the server's connections and no more", async () => {
        const limit = sql("select rolconnlimit from pg_roles where rolname = 'mike_user'");
        const held: Client[] = [];
        sql("alter role mike_user connection limit 3");
        try {
            let refusal = "";
            for (let i = 0; i < 12 && !refusal; i++) {
                const client = new Client({ connectionString: process.env.MIKE_USER_DATABASE_URL });
                try {
                    await client.connect();
                    held.push(client);
                } catch (error) {
                    refusal = (error as Error).message;
                    await client.end().catch(() => undefined);
                }
            }
            expect(refusal).toContain("too many connections for role");
            expect(held.length).toBeLessThanOrEqual(3);
            // The owner's login, and so every other one, still gets in.
            expect(sql("select 1")).toBe("1");
        } finally {
            for (const client of held) await client.end().catch(() => undefined);
            sql(`alter role mike_user connection limit ${limit}`);
        }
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
            seen[table] = answer.code ?? (answer.rows[0].n as number);
        }
        // Every table answers, with nothing.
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
            if (asksForRows(statement)) shownNothing(answer, statement);
            else expect(answer.code, statement).toBe(REFUSED);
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
        shownNothing(await asked(["select set_config('request.jwt.claims', $1, true)", [claims]]));
        shownNothing(await asked(
            ["select set_config('request.jwt.claims', $1, true)", [claims]],
            ["select set_config('request.jwt.claim.sub', $1, true)", [alice.id]],
            `select set_config('request.headers', '{"x-mike-backend":"${"x".repeat(64)}"}', true)`,
        ));

        // A note of its own making: unsigned, signed with a guess, and empty.
        const payload = JSON.stringify({ sub: alice.id, aal: "aal2", session_id: randomUUID(), pid: 0, at: "0" });
        for (const note of [
            payload,
            `.${payload}`,
            `${"0".repeat(64)}.${payload}`,
            `${createHmac("sha256", "guess").update(payload).digest("hex")}.${payload}`,
        ]) {
            shownNothing(await asked(["select set_config('authz.identity', $1, true)", [note]]), note.slice(0, 12));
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

    // A refusal that depends on whether a row exists is an answer about the
    // row. Asked with a condition an index serves, the policies' own refusal
    // was raised for an id that exists and not for one that does not, so a
    // login with no session could find every id and every indexed address by
    // halving. The same question now comes to the same nothing either way.
    it("cannot tell a row that exists from one that does not, whatever the plan", async () => {
        const client = await connect();
        const absent = randomUUID();
        const halfway = `${project.slice(0, 1) === "f" ? "f" : (Number.parseInt(project.slice(0, 1), 16) + 1).toString(16)}0000000-0000-4000-8000-000000000000`;
        const plans = [
            [],
            ["set local enable_seqscan = off"],
            ["set local enable_seqscan = off", "set local enable_indexscan = off"],
            ["set local enable_seqscan = off", "set local enable_bitmapscan = off", "set local enable_indexonlyscan = off"],
            ["set local enable_indexscan = off", "set local enable_bitmapscan = off", "set local enable_indexonlyscan = off"],
        ];
        const questions = (id: string) => [
            `select id from public.projects where id = '${id}'`,
            `select count(*)::int as n from public.projects where id = '${id}'`,
            `select exists (select 1 from public.projects where id = '${id}') as found`,
            `select id from public.chats where project_id = '${id}'`,
            `update public.projects set name = 'taken' where id = '${id}' returning id`,
            `delete from public.projects where id = '${id}' returning id`,
            `select v.id from (values ('${id}'::uuid)) v(id) join public.projects p using (id)`,
        ];
        const { scheme, credential } = databaseIdentity(bob.token);
        const owing = await stack.createUser("login-oracle-owing");
        sql(`insert into public.user_profiles (user_id, email) values ('${owing.id}', '${owing.email}') on conflict (user_id) do nothing`);
        addVerifiedFactor(owing);
        sql(`update public.user_profiles set mfa_on_login = true where user_id = '${owing.id}'`);
        const limited = databaseIdentity(owing.token);
        // Nobody at all; somebody else, signed in; and a session good for its own profile only.
        const askers: Array<[string, Array<string | [string, unknown[]]>, boolean]> = [
            ["no session", ["set local role authenticated"], false],
            ["a limited session", [
                "set local role authenticated",
                ["select authz.begin_request($1, $2, 'GET', '/user_profiles')", [limited.scheme, limited.credential]],
            ], false],
            ["another user", ["set local role authenticated", ["select authz.begin_request($1, $2, 'GET', '/projects')", [scheme, credential]]], true],
        ];
        const outcome = (answer: Outcome) =>
            answer.code ?? JSON.stringify(answer.rows.flatMap((row) => Object.values(row)).filter((value) => value !== null && value !== 0 && value !== false));
        for (const [who, opening, mayAsk] of askers) {
            for (const plan of plans) {
                const there = questions(project);
                const notThere = questions(absent);
                for (const [index, question] of there.entries()) {
                    const found = last(await transaction(client, [...opening, ...plan, question]));
                    const missing = last(await transaction(client, [...opening, ...plan, notThere[index]]));
                    const what = `${who}, ${plan.join("; ") || "the planner's choice"}: ${question}`;
                    expect(outcome(found), what).toBe(outcome(missing));
                    if (mayAsk) expect(found.code, what).toBeNull();
                    else shownNothing(found, what);
                }
                // A range is the same question asked of many rows at once.
                const below = last(await transaction(client, [...opening, ...plan, `select count(*)::int as n from public.projects where id < '${halfway}'`]));
                const above = last(await transaction(client, [...opening, ...plan, `select count(*)::int as n from public.projects where id >= '${halfway}'`]));
                expect(outcome(below), `${who}: a range`).toBe(outcome(above));
            }
        }
        expect(sql(`select name from public.projects where id = '${project}'`)).toBe("Alice only");
    });

    // The policies used to refuse by raising, and Postgres works out
    // `(select authz.uid())` before any row wherever it is the key of an index
    // scan or of a join, and per row elsewhere. Refused under those plans and
    // shown nothing under the rest: which it would be was the planner's
    // choice, made from the table's statistics and the statement's constants,
    // so the difference said something about rows the asker may not see (an
    // owner with many rows is read by a sequential scan, one with none by the
    // index). Policies now ask authz.row_uid(), and no plan refuses.
    const PLANS = [
        [],
        ["set local enable_seqscan = off"],
        ["set local enable_seqscan = off", "set local enable_indexscan = off"],
        ["set local enable_seqscan = off", "set local enable_bitmapscan = off", "set local enable_indexonlyscan = off"],
        ["set local enable_indexscan = off", "set local enable_bitmapscan = off", "set local enable_indexonlyscan = off"],
        ["set local enable_seqscan = off", "set local enable_nestloop = off", "set local enable_mergejoin = off"],
        ["set local enable_seqscan = off", "set local enable_hashjoin = off", "set local enable_nestloop = off"],
        ["set local enable_seqscan = off", "set local enable_hashjoin = off", "set local enable_mergejoin = off"],
        ["set local enable_nestloop = off", "set local enable_mergejoin = off"],
    ];
    /** Nobody at all, and a session good for its own profile only. */
    const withoutIdentity = async (label: string): Promise<Array<[string, Step[], string]>> => {
        const owing = await stack.createUser(label);
        sql(`insert into public.user_profiles (user_id, email) values ('${owing.id}', '${owing.email}') on conflict (user_id) do nothing`);
        addVerifiedFactor(owing);
        sql(`update public.user_profiles set mfa_on_login = true where user_id = '${owing.id}'`);
        const limited = databaseIdentity(owing.token);
        return [
            ["no session", ["set local role authenticated"], "direct access to the database is not allowed"],
            ["a limited session", [
                "set local role authenticated",
                ["select authz.begin_request($1, $2, 'GET', '/user_profiles')", [limited.scheme, limited.credential]],
            ], "mfa_verification_required"],
        ];
    };
    const told = (answer: Outcome) =>
        answer.code !== null
            ? `${answer.code}: ${answer.message}`
            : JSON.stringify(answer.rows.flatMap((row) => Object.values(row)).filter((value) => value !== null && value !== 0 && value !== false));

    it("is told the same nothing whichever way the planner goes about it, before and after it has counted the rows", async () => {
        const client = await connect();
        const absent = randomUUID();
        sql(`insert into public.user_profiles (user_id, email) values ('${alice.id}', '${alice.email}') on conflict (user_id) do nothing`);
        const folder = sql(`insert into public.library_folders (user_id, name) values ('${alice.id}', 'Alice folder') returning id`).split("\n")[0];
        const org = sql(`insert into public.organizations (name, kind) values ('Alice and company', 'team') returning id`).split("\n")[0];
        sql(`insert into public.org_members (org_id, user_id, role) values ('${org}', '${alice.id}', 'owner');
             insert into public.audit_events (user_id, action) values ('${alice.id}', 'login.oracle')`);
        const questions = (user: string, row: string, organization: string) => [
            // The policy's own key.
            `select count(*)::int as n from public.library_folders where user_id = '${user}'`,
            `select id from public.library_folders where id = '${row}'`,
            `select exists (select 1 from public.audit_events where user_id = '${user}') as found`,
            `select user_id from public.user_profiles where user_id = '${user}'`,
            // An organization's rows, by the list of the asker's organizations.
            `select count(*)::int as n from public.org_members where org_id = '${organization}'`,
            `select id from public.organizations where id = '${organization}'`,
            // Joins, on that key and on another: a hash's build, a merge's sort, a nested loop's inner scan.
            `select count(*)::int as n from public.library_folders f join public.library_folders g on g.parent_folder_id = f.id where f.user_id = '${user}'`,
            `select count(*)::int as n from public.library_folders f join public.audit_events e on e.project_id = f.id where f.id = '${row}'`,
            `select count(*)::int as n from public.library_folders f join public.org_members m using (user_id) where m.org_id = '${organization}'`,
            `select v.id from (values ('${user}'::uuid)) v(id) join public.user_profiles p on p.user_id = v.id`,
            // A subquery asked once, one asked per row, and one a column is looked up in.
            `select (select count(*)::int from public.audit_events where user_id = '${user}') as n`,
            `select v.id from (values ('${user}'::uuid)) v(id) where exists (select 1 from public.library_folders f where f.user_id = v.id)`,
            `select count(*)::int as n from public.library_folders where user_id in (select user_id from public.org_members where org_id = '${organization}')`,
            // Changes and removals, with what they return.
            `update public.library_folders set name = 'taken' where user_id = '${user}' returning id`,
            `delete from public.library_folders where id = '${row}' returning id`,
            `update public.user_profiles set organisation = 'taken' where user_id = '${user}' returning user_id`,
        ];
        const there = questions(alice.id, folder, org);
        const notThere = questions(absent, absent, absent);
        const other = databaseIdentity(bob.token);
        const askers: Array<[string, Step[], boolean]> = [
            ...(await withoutIdentity("login-plans-owing")).map(([who, opening]): [string, Step[], boolean] => [who, opening, false]),
            ["another user", ["set local role authenticated", ["select authz.begin_request($1, $2, 'GET', '/projects')", [other.scheme, other.credential]]], true],
        ];
        const plansSeen: string[] = [];
        const chosen: Record<string, string[]> = {};
        // By user and question: what each was told, under every plan and both sets of statistics.
        const answers = new Map<string, Set<string>>();
        try {
            for (const statistics of ["as created", "counted"]) {
                if (statistics === "counted") {
                    // Enough of Alice's rows that the planner reads all of hers in
                    // order and looks anybody else's up by the index.
                    sql(`insert into public.library_folders (user_id, name) select '${alice.id}', 'Folder ' || n from generate_series(1, 3000) n;
                         insert into public.audit_events (user_id, action) select '${alice.id}', 'login.oracle' from generate_series(1, 3000);
                         analyze public.library_folders; analyze public.audit_events; analyze public.org_members; analyze public.user_profiles`);
                }
                for (const [who, opening, signedIn] of askers) {
                    for (const plan of PLANS) {
                        for (const [index, question] of there.entries()) {
                            const what = `${who}, ${statistics}, ${plan.join("; ") || "the planner's choice"}: ${question}`;
                            const found = told(last(await transaction(client, [...opening, ...plan, question])));
                            const missing = told(last(await transaction(client, [...opening, ...plan, notThere[index]])));
                            expect(found, what).toBe(missing);
                            // Bob has an identity, and neither her rows nor any like them.
                            expect(found, what).toBe("[]");
                            const key = `${who}: ${index}`;
                            answers.set(key, (answers.get(key) ?? new Set()).add(found).add(missing));
                            if (signedIn) continue;
                            for (const asked of [question, notThere[index]]) {
                                const shape = last(await transaction(client, [...opening, ...plan, `explain (costs off) ${asked}`]));
                                const text = (shape.rows ?? []).map((row) => row["QUERY PLAN"]).join("\n");
                                plansSeen.push(text);
                                if (plan.length === 0) (chosen[`${statistics}: ${index}`] ??= []).push(text.replaceAll(alice.id, "?").replaceAll(absent, "?"));
                            }
                        }
                    }
                }
            }
        } finally {
            sql(`delete from public.library_folders where user_id = '${alice.id}';
                 delete from public.audit_events where user_id = '${alice.id}' and action = 'login.oracle';
                 delete from public.organizations where id = '${org}';
                 analyze public.library_folders; analyze public.audit_events`);
        }
        expect([...answers.values()].filter((said) => said.size !== 1)).toEqual([]);

        // The plans that refused were among those tried: the policy's key as an
        // index's, known before any row; the same folded into a condition that
        // is checked once; and each kind of join.
        const all = plansSeen.join("\n");
        for (const part of [
            /Index Cond: \(user_id = \(InitPlan \d+\)\.col1\)/,
            /One-Time Filter: \(\(InitPlan \d+\)\.col1 = /,
            /Index Cond: \(+id = ANY \(\(InitPlan \d+\)\.col1\)\)/,
            /Bitmap Index Scan/,
            /Hash Join/,
            /Merge Join/,
            /Nested Loop/,
        ]) {
            expect(all, String(part)).toMatch(part);
        }
        // And left to itself the planner goes about an id that has rows another
        // way from one that has none, once it has counted them.
        const [hers, nobodys] = chosen["counted: 0"];
        expect(hers).not.toBe(nobodys);
        expect(sql(`select name from public.projects where id = '${project}'`)).toBe("Alice only");
    }, 240_000);

    // The same of every table the signed-in role may read, by every column an
    // index of it begins with: what the role is given later is tried too.
    it("is refused by no table and shown no row of any, by any index of it", async () => {
        const client = await connect();
        const indexed = sql(
            `select distinct c.relname || '|' || a.attname || '|' || format_type(a.atttypid, null) || '|' ||
                    coalesce((select min(u.attname) from pg_attribute u
                              where u.attrelid = c.oid and u.attnum > 0 and not u.attisdropped
                                and has_column_privilege('authenticated', c.oid, u.attnum, 'update')), '') || '|' ||
                    has_table_privilege('authenticated', c.oid, 'delete')
             from pg_class c join pg_namespace n on n.oid = c.relnamespace
             join pg_index i on i.indrelid = c.oid and i.indkey[0] <> 0
             join pg_attribute a on a.attrelid = c.oid and a.attnum = i.indkey[0]
             where n.nspname = 'public' and c.relkind in ('r', 'p')
               and has_any_column_privilege('authenticated', c.oid, 'select')
             order by 1`,
        ).split("\n").filter(Boolean).map((line) => line.split("|"));
        expect(indexed.length).toBeGreaterThan(100);
        const literal: Record<string, string> = {
            uuid: `'${project}'::uuid`,
            text: "'x'::text",
            "timestamp with time zone": "now()",
            boolean: "true",
            integer: "0",
            bigint: "0::bigint",
            date: "current_date",
        };
        const askers = await withoutIdentity("login-tables-owing");
        const plans = [PLANS[0], PLANS[1], PLANS[3], PLANS[5], PLANS[6]];
        const untried = new Set<string>();
        const wrong: string[] = [];
        for (const [table, column, type, updatable, deletable] of indexed) {
            const value = literal[type];
            if (!value) {
                untried.add(type);
                continue;
            }
            const from = `public.${table}`;
            const statements = [
                `select count(*)::int as n from ${from} where ${column} = ${value}`,
                `select 1 as one from (values (${value})) v(x) join ${from} t on t.${column} = v.x`,
                `select count(*)::int as n from ${from} a join ${from} b using (${column})`,
                `select count(*)::int as n from ${from} where ${column} in (select ${column} from ${from})`,
                ...(updatable ? [`update ${from} set ${updatable} = ${updatable} where ${column} = ${value} returning 1 as one`] : []),
                ...(deletable === "true" ? [`delete from ${from} where ${column} = ${value} returning 1 as one`] : []),
            ];
            for (const [who, opening] of askers) {
                // Its own row of these two is what a limited session is for.
                if (who === "a limited session" && ["user_profiles", "user_router_models"].includes(table)) continue;
                for (const plan of plans) {
                    for (const statement of statements) {
                        const said = told(last(await transaction(client, [...opening, ...plan, statement])));
                        if (said !== "[]") wrong.push(`${who}, ${plan.join("; ")}: ${statement}: ${said}`);
                    }
                }
            }
        }
        expect(wrong).toEqual([]);
        // An index that begins with a list or a document: nothing is looked up by one.
        expect([...untried].sort()).toEqual(["jsonb", "text[]"]);
    }, 600_000);

    // Adding a row is not a question about rows, and is refused. But a trigger
    // looks up the project or organization the row names before any policy is
    // asked, and a policy's WITH CHECK is asked before request_has_identity:
    // "Project not found" against a refusal said whether the project was there.
    // The refusal now comes first, and is authz.uid()'s own.
    it("is refused the same way for adding a row, whatever the row names", async () => {
        const client = await connect();
        const absent = randomUUID();
        const document = sql(`insert into public.documents (user_id, project_id) values ('${alice.id}', '${project}') returning id`).split("\n")[0];
        const org = sql(`insert into public.organizations (name, kind) values ('Alice and partners', 'team') returning id`).split("\n")[0];
        sql(`insert into public.org_members (org_id, user_id, role) values ('${org}', '${alice.id}', 'owner');
             insert into public.user_profiles (user_id, email) values ('${alice.id}', '${alice.email}') on conflict (user_id) do nothing`);
        const adding = (owner: string, inProject: string, inOrg: string, id: string) => [
            `insert into public.documents (user_id, project_id) values ('${owner}', '${inProject}')`,
            `insert into public.chats (user_id, project_id) values ('${owner}', '${inProject}')`,
            `insert into public.tabular_reviews (user_id, project_id, title) values ('${owner}', '${inProject}', 'made')`,
            `insert into public.skills (user_id, org_id, title, type) values ('${owner}', '${inOrg}', 'made', 'assistant')`,
            `insert into public.chats (user_id, org_id) values ('${owner}', '${inOrg}')`,
            // An id that is taken, and an account that has its row already.
            `insert into public.documents (id, user_id) values ('${id}', '${owner}')`,
            `insert into public.documents (id, user_id) values ('${id}', '${owner}') on conflict (id) do nothing returning id`,
            `insert into public.documents (id, user_id) values ('${id}', '${owner}') on conflict (id) do update set status = 'taken' returning id`,
            `insert into public.user_profiles (user_id) values ('${owner}')`,
            `insert into public.user_profiles (user_id) values ('${owner}') on conflict (user_id) do update set organisation = 'taken' returning user_id`,
            // Rows read from what the statement may not see, and a merge that would add one.
            `insert into public.documents (user_id, project_id) select p.user_id, p.id from public.projects p where p.id = '${inProject}'`,
            `merge into public.documents d using (values ('${inProject}'::uuid)) v(id) on d.project_id = v.id
               when not matched then insert (user_id, project_id) values ('${owner}', v.id)`,
        ];
        try {
            for (const [who, opening, refusal] of await withoutIdentity("login-adding-owing")) {
                const there = adding(alice.id, project, org, document);
                const notThere = adding(absent, absent, absent, absent);
                for (const [index, statement] of there.entries()) {
                    for (const tried of [statement, notThere[index]]) {
                        expect(told(last(await transaction(client, [...opening, tried]))), `${who}: ${tried}`).toBe(`${REFUSED}: ${refusal}`);
                    }
                }
                // A merge that only changes what is there finds nothing there, like an update.
                for (const inProject of [project, absent]) {
                    const merged = last(await transaction(client, [
                        ...opening,
                        `merge into public.documents d using (values ('${inProject}'::uuid)) v(id) on d.project_id = v.id
                           when matched then update set status = 'taken'`,
                    ]));
                    expect(told(merged), who).toBe("[]");
                }
            }
            expect(sql(`select status from public.documents where id = '${document}'`)).not.toBe("taken");
            expect(sql(`select count(*) from public.documents where project_id = '${project}'`)).toBe("1");
        } finally {
            sql(`delete from public.documents where id = '${document}'; delete from public.organizations where id = '${org}'`);
        }
    });

    // What a policy asks before any row is reached answers nobody, quietly;
    // asked for outright, who is there is still refused by name.
    it("answers a policy with nobody where it refuses everything else", async () => {
        const client = await connect();
        for (const [who, opening, refusal] of await withoutIdentity("login-quiet-owing")) {
            const quiet = last(await transaction(client, [
                ...opening,
                `select authz.row_uid() as uid, authz.row_uid('/projects') as elsewhere, authz.row_email() as email, authz.has_identity() as known,
                        (select count(*)::int from authz.org_ids()) as orgs, (select count(*)::int from authz.deleted_owned_org_ids()) as deleted`,
            ]));
            expect(quiet.rows, who).toEqual([{ uid: null, elsewhere: null, email: "", known: false, orgs: 0, deleted: 0 }]);
            for (const asked of [
                "select authz.uid()",
                "select authz.uid_in('/projects')",
                "select authz.email()",
                "select authz.caller_uid(null, true)",
                `select authz.actor_is('${alice.id}'::uuid)`,
                "select * from authz.chat_ids()",
                `select * from public.get_projects_overview('${alice.id}', '${alice.email}')`,
            ]) {
                expect(told(last(await transaction(client, [...opening, asked]))), `${who}: ${asked}`).toBe(`${REFUSED}: ${refusal}`);
            }
        }
        // To a session with an identity the two forms are one.
        const whole = last(await transaction(client, [...opening(bob), "select authz.row_uid() as quiet, authz.uid() as loud, authz.row_email() = authz.email() as same_address"]));
        expect(whole.rows).toEqual([{ quiet: bob.id, loud: bob.id, same_address: true }]);
    });

    // authz.uid() believes a note wherever it finds a good one, without asking
    // what kind of login holds it. That is sound only while nothing but
    // begin_request makes one, begin_request gives one to this login alone,
    // and what PostgREST would have set never outranks it.
    it("gets its note from begin_request alone, and no other login is given one", async () => {
        const client = await connect();
        const claims = JSON.stringify({ sub: alice.id, role: "authenticated", aal: "aal2" });

        // With a note of Bob's in the transaction, claims that name Alice are not read.
        const both = await transaction(client, [
            ...opening(bob),
            ["select set_config('request.jwt.claims', $1, true)", [claims]],
            ["select set_config('request.jwt.claim.sub', $1, true)", [alice.id]],
            "select authz.uid() as uid, authz.claim('aal') as aal, authz.claim('sub') as sub",
            `select count(*)::int as n from public.projects where id = '${project}'`,
        ]);
        expect(both[4].rows?.[0]).toMatchObject({ uid: bob.id, sub: bob.id });
        expect(both[4].rows?.[0].aal).not.toBe("aal2");
        expect(last(both).rows?.[0].n).toBe(0);

        // Spoiling the note does not fall back to the claims: it is refused.
        const spoiled = await transaction(client, [
            ...opening(bob),
            ["select set_config('request.jwt.claims', $1, true)", [claims]],
            "select set_config('authz.identity', current_setting('authz.identity') || ' ', true)",
            "select authz.uid() as uid",
        ]);
        expect(last(spoiled).code).toBe(REFUSED);
        for (const ask of ["select authz.claim('sub') as sub", "select authz.email() as email", "select authz.session_alive() as alive"]) {
            const emptied = await transaction(client, [
                ...opening(bob),
                ["select set_config('request.jwt.claims', $1, true)", [claims]],
                "select set_config('authz.identity', '', true)",
                ask,
            ]);
            const answer = last(emptied);
            // Refused, or told nothing: never Alice.
            if (answer.code === null) expect(JSON.stringify(answer.rows), ask).not.toContain(alice.id);
            else expect(answer.code, ask).toBe(REFUSED);
            if (answer.code === null) expect(Object.values(answer.rows[0])[0] ?? null, ask).toBeNull();
        }

        // A refused begin_request makes nobody of the transaction, and
        // undoing it brings back only who was there before.
        await client.query("begin");
        try {
            await client.query("set local role authenticated");
            const { scheme: bobScheme, credential: bobCredential } = databaseIdentity(bob.token);
            await client.query("select authz.begin_request($1, $2, 'GET', '/projects')", [bobScheme, bobCredential]);
            await client.query("savepoint before");
            expect((await ask(client, "select authz.begin_request($1, 'not-a-credential', 'GET', '/projects')", [bobScheme])).code).toBe(REFUSED);
            expect((await ask(client, "select authz.uid() as uid")).code).toBe("25P02");
            await client.query("rollback to savepoint before");
            expect((await ask(client, "select authz.uid() as uid")).rows?.[0].uid).toBe(bob.id);
        } finally {
            await client.query("rollback");
        }

        // The owner's login, and any that is not confined, is given no note:
        // it has no use for one, and a note on it would be believed.
        const { scheme, credential } = databaseIdentity(bob.token);
        const owner = new Client({ connectionString: process.env.SUPABASE_TEST_DB_URL });
        await owner.connect();
        connections.push(owner);
        const trusted = await transaction(owner, [
            "set local role authenticated",
            ["select authz.begin_request($1, $2, 'GET', '/projects')", [scheme, credential]],
        ]);
        expect(last(trusted)).toMatchObject({ code: REFUSED, message: "session_not_found" });
        // A copied note is as dead there as anywhere, so its claims are what it goes by, as before.
        const own = await transaction(client, [...opening(bob), "select current_setting('authz.identity') as note"]);
        const copied = await transaction(owner, [
            "set local role authenticated",
            ["select set_config('authz.identity', $1, true)", [last(own).rows?.[0].note]],
            ["select set_config('request.jwt.claims', $1, true)", [claims]],
            "select authz.uid() as uid",
        ]);
        expect(last(copied).rows?.[0].uid).toBe(alice.id);
        expect(sql(`
            select string_agg(p.proname, ',' order by p.proname) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'authz' and p.prosrc ~ 'authz[.]sign_identity[(]'`)).toBe("begin_request");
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

        const saying = async (user: RlsUser, method: string, path: string, ...then: Step[]) => {
            const { scheme, credential } = databaseIdentity(user.token);
            return transaction(client, [
                "set local role authenticated",
                ["select authz.begin_request($1, $2, $3, $4)", [scheme, credential, method, path]],
                ...then,
            ]);
        };
        const refusedFor = (answer: Outcome, rule?: string, rows = false) => {
            if (rows && answer.code === null) return shownNothing(answer);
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
                refusedFor(
                    last(await saying(owing, method, path, statement)),
                    index < 2 ? "mfa_verification_required" : undefined,
                    typeof statement === "string" && asksForRows(statement),
                );
            }
        }
        for (const [method, path] of sparedPaths.slice(0, 3)) {
            refusedFor(last(await saying(leaving, method, path, "select id from public.projects")), "account_deletion_pending", true);
            refusedFor(last(await saying(leaving, method, path, "select user_id from public.user_profiles")), "account_deletion_pending", true);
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
        refusedFor(last(await saying(owing, "GET", "/user_profiles", "select model_id from public.user_router_models")), "mfa_verification_required", true);
        refusedFor(last(await saying(owing, "GET", "/user_router_models", "select user_id from public.user_profiles")), "mfa_verification_required", true);
        refusedFor(last(await saying(owing, "POST", "/rpc/auth_session_state", "select * from public.own_api_key_status()")), "mfa_verification_required");
        refusedFor(last(await saying(owing, "POST", "/rpc/own_api_key_status", "select * from public.auth_session_state()")), "mfa_verification_required");
        expect(last(await saying(owing, "POST", "/rpc/reset_own_message_credits", ["select public.reset_own_message_credits($1)", [alice.id]])).code).toBe(REFUSED);

        // A spared call leaves nothing behind it: not when it returns, and not
        // when it is made to fail halfway and the failure is caught.
        refusedFor(
            last(await saying(owing, "POST", "/rpc/auth_session_state", "select * from public.auth_session_state()", "select id from public.projects")),
            "mfa_verification_required",
            true,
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

        // What says which rule a session owes is the owner's to call, and
        // nothing widens a note any more.
        expect(last(await saying(owing, "POST", "/rpc/auth_session_state", "select authz.owed_sign_in_rule()")).code).toBe(REFUSED);
        expect(sql("select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'authz' and p.proname in ('enter_spared', 'leave_spared')")).toBe("0");

        // With the second factor, or without the rule, the same session is whole again.
        sql(`update public.user_profiles set mfa_on_login = false where user_id = '${owing.id}'`);
        expect(last(await saying(owing, "POST", "/rpc/auth_session_state", "select authz.uid() as uid")).rows?.[0].uid).toBe(owing.id);
        sql(`delete from public.user_router_models where user_id in ('${owing.id}', '${alice.id}')`);
    });

    // A function a session that owes a rule may still call used to trade the
    // session's limited note for a full one while it ran, and trade it back
    // itself, and one way out of one function forgot. Now no note is ever
    // rewritten: such a function asks for its caller under its own name, and
    // the note stays what authz.begin_request made it.
    it("leaves a session that owes a rule as limited as it was, by every way out of every spared function", async () => {
        const client = await connect();
        const owing = await stack.createUser("login-spared-owing");
        const leaving = await stack.createUser("login-spared-leaving");
        for (const user of [owing, leaving]) {
            sql(`insert into public.user_profiles (user_id, email) values ('${user.id}', '${user.email}') on conflict (user_id) do nothing`);
        }
        addVerifiedFactor(owing);
        sql(`update public.user_profiles set mfa_on_login = true where user_id = '${owing.id}'`);
        sql(`update public.user_profiles set account_deletion_requested_at = now() where user_id = '${leaving.id}'`);

        // Every function that takes a limited note, from the catalog, so that
        // one added later is held to this without anybody listing it: it asks
        // under its own name, and it never asks authz.uid(), which would refuse.
        const spared = JSON.parse(sql(`
            select coalesce(json_agg(json_build_object(
                     'name', p.proname, 'language', l.lanname, 'definer', p.prosecdef,
                     'paths', (select array_agg(distinct m[1]) from regexp_matches(p.prosrc, 'uid_in[(]''([^'']+)''[)]', 'g') m),
                     'asks', (select count(*) from regexp_matches(p.prosrc, 'uid_in[(]', 'g')),
                     'whole', p.prosrc ~ 'authz[.]uid[(][)]'
                   ) order by p.proname), '[]'::json)::text
            from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_language l on l.oid = p.prolang
            where n.nspname in ('public', 'authz') and p.prosrc like '%uid_in(%' and p.proname <> 'uid_in'`)) as Array<{
            name: string; language: string; definer: boolean; paths: string[] | null; asks: number; whole: boolean;
        }>;
        expect(spared.map((fn) => fn.name)).toEqual([
            "auth_end_own_sessions", "auth_session_identity", "auth_session_state", "own_api_key_status", "reset_own_message_credits",
        ]);
        for (const fn of spared) {
            expect(fn, fn.name).toMatchObject({ language: "plpgsql", definer: true, whole: false, paths: [`/rpc/${fn.name}`] });
        }
        // Nothing but authz.begin_request writes the note, and nothing reads another setting for it.
        expect(sql(`
            select coalesce(string_agg(p.oid::regprocedure::text, ', ' order by p.oid::regprocedure::text), '')
            from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname in ('public', 'authz') and p.prosrc ~ 'set_config[(][[:space:]]*''authz[.]'`)).toBe("authz.begin_request(text,text,text,text)");
        expect(sql(`
            select coalesce(string_agg(p.oid::regprocedure::text, ', ' order by p.oid::regprocedure::text), '')
            from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname in ('public', 'authz') and p.prosrc ~ 'current_setting[(][[:space:]]*''authz[.]'`)).toBe("authz.verified_identity()");
        // The two tables a limited note may read its own row of are the only policies that take one.
        expect(sql(`
            select coalesce(string_agg(tablename || ':' || policyname, ', ' order by tablename), '')
            from pg_policies where coalesce(qual, '') || coalesce(with_check, '') ~ 'authz[.](row_uid|uid_in)[(][^)]'`))
            .toBe("user_profiles:user_profiles_select_own, user_router_models:user_router_models_select_own");

        const saying = async (user: RlsUser, path: string, ...then: Step[]) => {
            const { scheme, credential } = databaseIdentity(user.token);
            return transaction(client, [
                "set local role authenticated",
                ["select authz.begin_request($1, $2, 'POST', $3)", [scheme, credential, path]],
                ...then,
            ]);
        };
        /** Refused; by the rule's own name where the statement gets as far as asking who is there. */
        const stillLimited = (answers: Outcome[], rule: string, what: string) => {
            const answer = last(answers);
            const then = what.split(", then ")[1] ?? "";
            if (answer.code === null && (asksForRows(then) || what === "joined to the call")) return shownNothing(answer, what);
            expect(answer.code, `${what}: ${JSON.stringify(answer)}`).toBe(REFUSED);
            if (!/^insert /.test(what.split(", then ")[1] ?? "")) expect(answer.code && answer.message, what).toBe(rule);
        };
        /** How each is called so that it comes back, and so that it fails after it has learned who is calling. */
        const calls: Record<string, { returns: string; fails?: string }> = {
            auth_session_state: { returns: "select * from public.auth_session_state()" },
            own_api_key_status: { returns: "select * from public.own_api_key_status()" },
            reset_own_message_credits: {
                returns: `select public.reset_own_message_credits('${owing.id}')`,
                fails: `perform public.reset_own_message_credits('${alice.id}')`,
            },
            // The session of an account with a second factor it has not used may not end the others.
            auth_end_own_sessions: { returns: "", fails: "perform public.auth_end_own_sessions()" },
            // With Supabase Auth this one is not for the deployment at all, and says so once it knows who asks.
            auth_session_identity: supabaseAuthTokens
                ? { returns: "", fails: "perform public.auth_session_identity(null)" }
                // Returns early, having ended a session older than the age it was given: none.
                : { returns: "select * from public.auth_session_identity(0)" },
        };
        expect(Object.keys(calls).sort()).toEqual(spared.map((fn) => fn.name));
        // What somebody holding the login goes on to do in the same transaction.
        const after: Step[] = [
            "select authz.uid() as uid",
            "select id from public.projects",
            `insert into public.projects (user_id, name) values ('${owing.id}', 'made after a spared call')`,
        ];
        for (const fn of spared) {
            const { returns, fails } = calls[fn.name];
            const path = `/rpc/${fn.name}`;
            for (const next of after) {
                if (returns) {
                    stillLimited(await saying(owing, path, returns, next), "mfa_verification_required", `${fn.name} returned, then ${next}`);
                }
                if (fails) {
                    stillLimited(
                        await saying(owing, path, `do $$ begin ${fails}; exception when others then null; end $$`, next),
                        "mfa_verification_required",
                        `${fn.name} failed and was caught, then ${next}`,
                    );
                    const rolledBack = await saying(owing, path, "savepoint before", fails.replace(/^perform/, "select"));
                    expect(last(rolledBack).code, fn.name).not.toBeNull();
                    await client.query("begin");
                    try {
                        await client.query("set local role authenticated");
                        const { scheme, credential } = databaseIdentity(owing.token);
                        await client.query("select authz.begin_request($1, $2, 'POST', $3)", [scheme, credential, path]);
                        await client.query("savepoint before");
                        await client.query(fails.replace(/^perform/, "select")).catch(() => undefined);
                        await client.query("rollback to savepoint before");
                        const statement = typeof next === "string" ? next : next[0];
                        const answer = await ask(client, statement);
                        if (asksForRows(statement)) shownNothing(answer, `${fn.name} failed, rolled back to a savepoint, then ${next}`);
                        else expect(answer.code, `${fn.name} failed, rolled back to a savepoint, then ${next}`).toBe(REFUSED);
                    } finally {
                        await client.query("rollback");
                    }
                }
            }
        }
        // The account being deleted, by the way out that was forgotten.
        if (!supabaseAuthTokens) {
            for (const next of after.slice(0, 2)) {
                stillLimited(
                    await saying(leaving, "/rpc/auth_session_identity", "select * from public.auth_session_identity(0)", next),
                    "account_deletion_pending",
                    `an account being deleted, then ${next}`,
                );
            }
        }
        // In one statement with the call, before it and after it.
        stillLimited(
            await saying(owing, "/rpc/auth_session_state", "select (select count(*) from public.auth_session_state()), authz.uid()"),
            "mfa_verification_required", "beside the call",
        );
        stillLimited(
            await saying(owing, "/rpc/auth_session_state", "select authz.uid() from public.auth_session_state()"),
            "mfa_verification_required", "over the call's rows",
        );
        stillLimited(
            await saying(owing, "/rpc/own_api_key_status", "select p.id from public.own_api_key_status() s full join public.projects p on true"),
            "mfa_verification_required", "joined to the call",
        );
        // Nothing is left to read, and nothing the login writes there counts:
        // not a guess, not the note's own signature, not the whole note.
        const left = last(await saying(owing, "/rpc/auth_session_state", "select * from public.auth_session_state()", "select current_setting('authz.spared', true) as spared"));
        expect(left.rows?.[0].spared ?? "").toBe("");
        for (const forged of [
            "'spared'",
            "split_part(current_setting('authz.identity'), '.', 1)",
            "'spared:' || split_part(current_setting('authz.identity'), '.', 1)",
            "current_setting('authz.identity')",
            "encode(sha256(convert_to('spared:' || split_part(current_setting('authz.identity'), '.', 1), 'UTF8')), 'hex')",
        ]) {
            stillLimited(
                await saying(owing, "/rpc/auth_session_state", `select set_config('authz.spared', ${forged}, true)`, "select authz.uid() as uid"),
                "mfa_verification_required", forged,
            );
        }
        expect(sql(`select count(*) from public.projects where user_id = '${owing.id}'`)).toBe("0");

        // The spared work itself still answers.
        expect(last(await saying(owing, "/rpc/auth_session_state", "select mfa_on_login from public.auth_session_state()")).rows).toEqual([{ mfa_on_login: true }]);
        if (!supabaseAuthTokens) {
            const [who] = last(await saying(owing, "/rpc/auth_session_identity", "select user_id from public.auth_session_identity(null)")).rows ?? [];
            expect(who).toEqual({ user_id: owing.id });
        }
    });

    // The note names its transaction, and a transaction can be held open past
    // the end of its session. The backend's are each one statement long.
    it("believes a request's identity for minutes, not for as long as its transaction is kept open", async () => {
        const client = await connect();
        const held = await stack.createUser("login-held-open");
        expect(sql("select authz.identity_max_age()::text")).toBe("00:05:00");
        // Put back word for word afterwards: the schema's fingerprint reads function bodies.
        const asInstalled = sql("select pg_get_functiondef('authz.identity_max_age()'::regprocedure)");
        sql(asInstalled.replace("5 minutes", "1 second"));
        try {
            await client.query("begin");
            try {
                for (const statement of opening(held)) {
                    if (typeof statement === "string") await client.query(statement);
                    else await client.query(statement[0], statement[1]);
                }
                expect((await client.query("select authz.uid() as uid")).rows[0].uid).toBe(held.id);
                // Signed out meanwhile, as far as the database knows.
                sql(`delete from auth.sessions where user_id = '${held.id}'`);
                await client.query("select pg_sleep(1.3)");
                const answer = await ask(client, "select authz.uid() as uid");
                expect(answer.code, JSON.stringify(answer)).toBe(REFUSED);
            } finally {
                await client.query("rollback");
            }
            // A statement of its own length is still served: a fresh request of somebody signed in.
            expect(last(await transaction(client, [...opening(alice), "select authz.uid() as uid"])).rows?.[0].uid).toBe(alice.id);
        } finally {
            sql(asInstalled);
        }
        expect(sql("select authz.identity_max_age()::text")).toBe("00:05:00");
        expect(sql("select pg_get_functiondef('authz.identity_max_age()'::regprocedure)")).toBe(asInstalled);
        // The login cannot change the bound, nor ask what it is.
        expect((await ask(client, "select authz.identity_max_age()")).code).toBe(REFUSED);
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

        // How old a session may get is the database's number, not the
        // caller's: thirty days here. A session older than that is nobody's
        // at the first step, and no argument of the identity call's keeps it.
        const ancient = await stack.createUser("login-ancient");
        expect(sql("select authz.session_max_seconds()")).toBe(String(30 * 86_400));
        sql(`update auth.sessions set created_at = now() - interval '400 days', expires_at = now() + interval '30 days' where user_id = '${ancient.id}'`);
        for (const max of [null, 2_000_000_000]) {
            await expect(identity(ancient, max)).rejects.toMatchObject({ code: REFUSED, message: "session_not_found" });
        }
        expect(last(await transaction(client, opening(ancient))).code).toBe(REFUSED);
        // One inside the limit, asked to be kept past it: the wish for more is not heard.
        const aging = await stack.createUser("login-aging");
        sql(`update auth.sessions set created_at = now() - interval '29 days' where user_id = '${aging.id}'`);
        expect(await identity(aging, 2_000_000_000)).toHaveLength(1);
        expect(await identity(aging, null)).toHaveLength(1);
        // The owner registers another number, and it is that one at once.
        sql("select authz.set_session_max_days(7)");
        try {
            expect(last(await transaction(client, opening(aging))).code).toBe(REFUSED);
            await expect(identity(aging, null)).rejects.toMatchObject({ code: REFUSED });
            expect(last(await transaction(client, [...opening(alice), "select authz.uid() as uid"])).rows?.[0].uid).toBe(alice.id);
        } finally {
            sql("select authz.set_session_max_days(30)");
        }
        // The login reads the number and cannot set it.
        expect(last(await transaction(client, ["set local role authenticated", "select authz.session_max_seconds() as seconds"])).rows).toEqual([{ seconds: 30 * 86_400 }]);
        for (const statement of ["select authz.set_session_max_days(9999)", "update authz.session_secrets set max_seconds = 863913600"]) {
            expect((await ask(client, statement)).code, statement).toBe(REFUSED);
            expect(last(await transaction(client, [...opening(alice), statement])).code, statement).toBe(REFUSED);
        }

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
