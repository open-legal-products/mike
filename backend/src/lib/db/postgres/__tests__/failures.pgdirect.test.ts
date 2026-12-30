import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { enforceDocumentLifecycleMigration, evaluateLifecycleProbe, probeDocumentLifecycle } from "../../../dbq/lifecycleGuard";
import { pollFailureClass } from "../../../observability/pollFailureGate";
import { schemaOutOfDateCode } from "../../../schemaOutOfDate";
import type { Db } from "../../types";
import { openPostgresDb, type PostgresDb } from "../index";
import { DATA_LOGIN } from "../dataLogin";
import type { PostgresSettings } from "../pool";
import { openProxy, type Proxy } from "./stack/proxy";
import { id } from "./stack/seed";
import { connect, connectDisposable, copyDatabase, describeStack, openStack, PRISTINE, settings, type Stack } from "./stack/stack";

const count = (db: Db) => db.from("projects").select("id", { count: "exact", head: true });
const slept = async (db: Db) => (await db.from("zz_nokey").select("b").eq("b", "slept")).data;

// The login every deployment has. What the built-in sign-in's are asked is in lib/auth/builtin/__tests__.
describeStack("the direct driver when the database fails", () => {
  let stack: Stack;
  let proxy: Proxy;
  const opened: PostgresDb[] = [];
  const open = (settings: Partial<PostgresSettings> = {}): PostgresDb => {
    const db = openPostgresDb({ connectionString: stack.directUrl, ...settings }, DATA_LOGIN);
    opened.push(db);
    return db;
  };
  const urlWith = (change: (url: URL) => void): string => {
    const url = new URL(stack.directUrl);
    change(url);
    return url.toString();
  };
  /** Every session of the runtime role, ended from the server's side. */
  const terminate = () =>
    stack.owners.direct.query("select pg_terminate_backend(pid) from pg_stat_activity where usename = 'mike_app'");
  const running = async (statement: string) =>
    vi.waitFor(async () => {
      const { rowCount } = await stack.owners.direct.query(
        "select 1 from pg_stat_activity where usename = 'mike_app' and state = 'active' and query like $1", [`%${statement}%`]);
      expect(rowCount).toBeGreaterThan(0);
    });

  beforeAll(async () => {
    stack = await openStack();
    await stack.owners.direct.query(`
      create function public.zz_sleep(p_seconds double precision) returns integer language plpgsql as $$
      begin insert into public.zz_nokey values (9, 'slept'); perform pg_sleep(p_seconds); return 1; end $$`);
    proxy = await openProxy(stack.directUrl);
  }, 120_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(opened.splice(0).map((db) => db.close()));
  });
  afterAll(async () => {
    await proxy?.stop();
    await stack?.close();
  });

  describe("no connection", () => {
    it.each<[string, (url: URL) => void, string, string]>([
      ["nothing listens there", (url) => void (url.port = "1"), "ECONNREFUSED", "dependency_unreachable"],
      ["the host is unknown", (url) => void (url.hostname = "database.invalid"), "ENOTFOUND", "dependency_unreachable"],
      ["the password is wrong", (url) => void (url.password = "wrong"), "28P01", "Error:28P01"],
      ["the database does not exist", (url) => void (url.pathname = "/nowhere"), "3D000", "Error:3D000"],
    ])("answers with an error when %s", async (_, change, code, pollClass) => {
      const connectionString = urlWith(change);
      const { db } = open({ connectionString });
      const answer = await count(db);
      const error = { code, message: `Could not connect to the database (${code})`, details: null, hint: null };
      expect(answer).toEqual({ data: null, error, count: null, status: 503 });
      expect(pollFailureClass(answer.error)).toBe(pollClass);
      expect((await db.from("projects").delete().eq("id", id("projects", 1))).error).toEqual(error);
      expect((await db.rpc("document_lifecycle_version")).error).toEqual(error);
      await expect(db.from("projects").select("id").throwOnError()).rejects.toMatchObject({ name: "PostgrestError", code });
      // Callers show `message` and `details` to people.
      const { hostname, port, username, password, pathname } = new URL(connectionString);
      for (const secret of [hostname, `:${port}`, username, password, pathname.slice(1)]) {
        expect(JSON.stringify(answer)).not.toContain(secret);
      }
    });

    it("reports a server without a free slot as unavailable", async () => {
      await stack.owners.direct.query("alter role mike_app connection limit 0");
      try {
        const { error, status } = await count(open().db);
        expect({ code: error?.code, status }).toEqual({ code: "53300", status: 503 });
      } finally {
        await stack.owners.direct.query("alter role mike_app connection limit -1");
      }
    });

    it("does not look like a missing migration to the boot check or the poll loops", async () => {
      const { db } = open({ connectionString: urlWith((url) => void (url.port = "1")) });
      expect(await probeDocumentLifecycle(db)).toMatchObject({ status: "inconclusive" });
      const { error } = await db.rpc("claim_db_jobs", { p_limit: 1, p_stale_seconds: 60 });
      expect(pollFailureClass(error)).toBe("dependency_unreachable");
      expect(schemaOutOfDateCode(error)).toBeNull();

      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      const waits: number[] = [];
      const exit = vi.fn(() => {
        throw new Error("exited");
      });
      await expect(
        enforceDocumentLifecycleMigration(db, exit as never, { sleep: async (ms) => void waits.push(ms) }),
      ).rejects.toThrow("exited");
      expect(waits).toHaveLength(5);
      expect(exit).toHaveBeenCalledWith(1);
    });

    it("tells a database behind this build from one that is away", async () => {
      const { db } = open();
      expect(await probeDocumentLifecycle(db)).toEqual({ status: "ok" });
      const { data, error } = await db.rpc("function_of_a_later_migration");
      expect(evaluateLifecycleProbe({ data, error })).toMatchObject({ status: "missing" });
      expect(schemaOutOfDateCode(error)).toBe("PGRST202");
      expect(schemaOutOfDateCode((await db.from("projects").select("later")).error)).toBe("42703");
      expect(schemaOutOfDateCode((await db.from("projects").insert({ later: 1 })).error)).toBe("PGRST204");
      expect(schemaOutOfDateCode((await db.from("later").select("id")).error)).toBe("PGRST205");
    });
  });

  describe("a connection lost", () => {
    it("works again once the database is back, without a restart", async () => {
      const { db } = open({ connectionString: proxy.through(stack.directUrl) });
      expect((await count(db)).error).toBeNull();
      await proxy.stop();
      expect((await count(db)).error?.code).toBe("ECONNREFUSED");
      await proxy.start();
      expect((await count(db)).error).toBeNull();
    });

    it("does not end the process when it was idle, and says so in the log", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { db } = open();
      await count(db);
      await terminate();
      await vi.waitFor(() => expect(warn).toHaveBeenCalled());
      expect(warn.mock.calls.join()).toContain("an idle database connection was lost");
      expect((await count(db)).error).toBeNull();
    });

    it("asks again when it was reading", async () => {
      await stack.owners.direct.query(`create view public.zz_slow as select 1 as one, pg_sleep(0.5)::text as slept`);
      const { db } = open();
      const reading = db.from("zz_slow").select("one").then((answer) => answer);
      await running("zz_slow");
      await terminate();
      expect(await reading).toMatchObject({ data: [{ one: 1 }], error: null });
    });

    it("does not repeat a function, which may have taken effect", async () => {
      const { db } = open();
      const calling = db.rpc("zz_sleep", { p_seconds: 30 }).then((answer) => answer);
      await running("zz_sleep");
      await terminate();
      const { error, status } = await calling;
      expect({ code: error?.code, status }).toEqual({ code: "57P01", status: 503 });
      expect(pollFailureClass(error)).toBe("dependency_unreachable");
      expect(await slept(db)).toEqual([]);
    });

    it.each([
      ["with a statement timeout", (): Partial<PostgresSettings> => ({ connectionString: proxy.through(stack.directUrl), statementTimeoutMs: 100 })],
      // For a pooler that refuses startup settings.
      ["without one", () => ({ connectionString: `${proxy.through(stack.directUrl)}?statement_timeout=0`, answerTimeoutMs: 1_000 })],
    ])("notices a connection that went silent, %s", async (_, deadline) => {
      const { db } = open({ acquireTimeoutMs: 500, ...deadline() });
      await count(db);
      proxy.silent = true;
      try {
        const { error, status } = await db.rpc("document_lifecycle_version");
        expect({ code: error?.code, status }).toEqual({ code: "ETIMEDOUT", status: 503 });
        expect((await count(db)).error?.code).toBe("ETIMEDOUT");
      } finally {
        proxy.silent = false;
        proxy.cut();
      }
      expect((await count(db)).error).toBeNull();
    }, 20_000);
  });

  it.each([
    ["the setting", (): Partial<PostgresSettings> => ({ statementTimeoutMs: 200 })],
    ["the URL", () => ({ connectionString: `${stack.directUrl}?statement_timeout=200` })],
  ])("cancels and undoes a statement that runs longer than %s allows", async (_, settings) => {
    const { db } = open(settings());
    const { error, status } = await db.rpc("zz_sleep", { p_seconds: 5 });
    expect({ code: error?.code, message: error?.message, status }).toEqual({
      code: "57014",
      message: "canceling statement due to statement timeout",
      status: 500,
    });
    expect(await slept(db)).toEqual([]);
  });

  describe("a transaction that Postgres did not begin or end", () => {
    const called = async () =>
      (await stack.owners.direct.query("select from public.zz_nokey where b = 'called'")).rowCount;
    afterEach(() => {
      proxy.garble = null;
    });

    it("does not run a read outside its read-only transaction", async () => {
      const { db } = open({ connectionString: proxy.through(stack.directUrl) });
      // This view writes, so on its own it would.
      expect((await db.from("zz_writing").select("called")).error?.code).toBe("25006");
      proxy.garble = "BEGIN READ ONLY";
      expect((await db.from("zz_writing").select("called")).error?.code).toBe("42601");
      expect(await called()).toBe(0);
      proxy.garble = null;
      expect((await count(db)).error).toBeNull();
    });

    it.each<[string, string, (db: Db) => PromiseLike<{ error: { code: string } | null }>, string]>([
      ["a read that did not end", "COMMIT", (db) => count(db), "42601"],
      ["a write that was not committed", "COMMIT", (db) => db.from("zz_nokey").insert({ a: 5, b: "half" }).select("a").single(), "42601"],
      ["a write that was not undone", "ROLLBACK", (db) => db.from("zz_nokey").update({ b: "half" }).eq("a", 404).select("a").single(), "PGRST116"],
    ])("leaves nothing of %s to whoever has the connection next", async (_, garble, work, code) => {
      const { db } = open({ connectionString: proxy.through(stack.directUrl), poolMax: 1 });
      await count(db);
      proxy.garble = garble;
      expect((await work(db)).error?.code).toBe(code);
      proxy.garble = null;
      expect(await db.from("zz_nokey").insert({ a: 6, b: "next" }).select("b")).toMatchObject({ data: [{ b: "next" }], error: null });
      expect((await stack.owners.direct.query("delete from public.zz_nokey where b in ('half', 'next') returning b")).rows).toEqual([{ b: "next" }]);
    });
  });

  it("says the pool is busy, and serves the next caller once it is not", async () => {
    const { db } = open({ poolMax: 1, acquireTimeoutMs: 100 });
    const holding = db.rpc("zz_sleep", { p_seconds: 0.5 }).then((answer) => answer);
    await running("zz_sleep");
    const { error, status } = await count(db);
    expect({ error, status }).toEqual({
      error: { code: "PGRST003", message: "Timed out acquiring connection from connection pool.", details: null, hint: null },
      status: 504,
    });
    expect(pollFailureClass(error)).toBe("dependency_unreachable");
    expect((await holding).data).toBe(1);
    expect((await count(db)).error).toBeNull();
    await db.from("zz_nokey").delete().eq("b", "slept");
  });

  it("opens no more connections than it is allowed", async () => {
    const { db } = open({ poolMax: 3 });
    const answers = await Promise.all(Array.from({ length: 60 }, () => count(db)));
    expect(answers.every(({ error }) => error === null)).toBe(true);
    const { rows } = await stack.owners.direct.query(
      "select count(*)::int as open from pg_stat_activity where application_name = 'mike-backend' and datname = current_database()",
    );
    expect(rows[0].open).toBeLessThanOrEqual(3);
  });

  it("finishes the running statement before it closes", async () => {
    const pg = open();
    const finishing = pg.db.rpc("zz_sleep", { p_seconds: 0.3 }).then((answer) => answer);
    await running("zz_sleep");
    await pg.close();
    expect((await finishing).data).toBe(1);
    const { rowCount } = await stack.owners.direct.query("select 1 from pg_stat_activity where application_name = 'mike-backend'");
    expect(rowCount).toBe(0);
  });

  describe("closing", () => {
    const sessions = async () =>
      (await stack.owners.direct.query("select 1 from pg_stat_activity where application_name = 'mike-backend'")).rowCount;
    // close() says goodbye on each connection. When Postgres has acted on it is
    // up to Postgres, a moment later on a busy machine.
    const allGone = () => vi.waitFor(async () => expect(await sessions()).toBe(0), 5000);

    it.each([
      ["before the catalog was ever read", async () => {}],
      ["when the catalog has to be read again", async (pg: PostgresDb) => void (await pg.db.from("zz_not_there").select("id"))],
      ["with everything known", async (pg: PostgresDb) => void (await count(pg.db))],
    ])("answers what was asked %s, and leaves no connection", async (_, warm) => {
      const pg = open();
      await warm(pg);
      const queries: PromiseLike<{ error: { code: string } | null }>[] = [
        count(pg.db), pg.db.rpc("document_lifecycle_version"), pg.db.from("zz_not_there").select("id"),
      ];
      const asked = [...queries.map((query) => query.then(({ error }) => error?.code ?? "answered")), pg.verify().then(() => "verified")];
      await pg.close();
      await allGone();
      expect(await Promise.all(asked)).toEqual(["answered", "answered", "PGRST205", "verified"]);
      await allGone();
    });

    it("opens nothing for what is asked afterwards", async () => {
      const pg = open();
      await count(pg.db);
      await Promise.all([pg.close(), pg.close()]);
      for (const { error, status } of [await count(pg.db), await pg.db.from("projects").delete().eq("id", id("projects", 1)), await pg.db.rpc("version")]) {
        expect({ message: error?.message, status }).toEqual({ message: "Could not connect to the database (ECONNRESET)", status: 503 });
      }
      await allGone();
    });
  });

  describe("the boot check of the database role", () => {
    const role = async (name: string, options: string): Promise<string> => {
      await stack.owners.direct.query(`
        drop role if exists ${name}; create role ${name} login password 'zz' ${options};
        grant usage on schema public to ${name}; grant select on all tables in schema public to ${name}`);
      return urlWith((url) => {
        url.username = name;
        url.password = "zz";
      });
    };
    const drop = (name: string) => stack.owners.direct.query(`drop owned by ${name}; drop role ${name}`);

    it("accepts the role docs/plain-postgres.md sets up", async () => {
      await expect(open().verify()).resolves.toBeUndefined();
    });

    it("refuses a superuser", async () => {
      const owner = new URL(settings.ownerUrl);
      const connectionString = urlWith((url) => {
        url.username = owner.username;
        url.password = owner.password;
      });
      await expect(open({ connectionString }).verify()).rejects.toMatchObject({
        code: "configuration_invalid",
        message: expect.stringContaining("it is a superuser"),
      });
    });

    it.each([
      ["createrole", "it has CREATEROLE"],
      ["createdb", "it has CREATEDB"],
      ["replication", "it has REPLICATION"],
      ["createdb createrole", "it has CREATEDB, CREATEROLE"],
    ])("refuses a role with %s, or membership in one", async (attributes, reason) => {
      const defaults = "set search_path = public; alter role";
      const connectionString = await role("zz_admin", `bypassrls ${attributes}`);
      await stack.owners.direct.query(`alter role zz_admin ${defaults} zz_admin set timezone = 'UTC'`);
      try {
        await expect(open({ connectionString }).verify()).rejects.toMatchObject({ code: "configuration_invalid", message: expect.stringContaining(reason) });
        await stack.owners.direct.query("create role zz_member login password 'zz' bypassrls in role zz_admin");
        await stack.owners.direct.query(`alter role zz_member ${defaults} zz_member set timezone = 'UTC'`);
        const member = new URL(connectionString);
        member.username = "zz_member";
        await expect(open({ connectionString: member.toString() }).verify()).rejects.toMatchObject({ message: expect.stringContaining(reason) });
      } finally {
        await stack.owners.direct.query("drop role if exists zz_member");
        await drop("zz_admin");
      }
    });

    // None of these is an attribute, and none owns anything.
    it("refuses a role that is a member of one of Postgres's own, itself or through another", async () => {
      const { direct } = stack.owners;
      const refusal = async () => ((await open().verify().catch((error: Error) => error)) as Error | undefined)?.message;
      const { rows } = await direct.query("select rolname from pg_roles where rolname like 'pg\\_%' and rolname <> 'pg_database_owner' order by 1");
      const names: string[] = rows.map(({ rolname }) => rolname);
      expect(names).toEqual(expect.arrayContaining(["pg_execute_server_program", "pg_read_server_files", "pg_write_server_files", "pg_read_all_data", "pg_signal_backend"]));
      for (const name of names) {
        await direct.query(`grant ${name} to mike_app`);
        try {
          const message = await refusal();
          expect(message, name).toMatch(new RegExp(`it is a member of [a-z_, ]*\\b${name}\\b`));
          expect(message, name).not.toContain("superuser");
        } finally {
          await direct.query(`revoke ${name} from mike_app`);
        }
      }
      await direct.query("create role zz_careless; grant pg_execute_server_program to zz_careless");
      try {
        // Whether it has the rights without asking or has to `set role` for them.
        for (const how of ["inherit true", "inherit false, set true"]) {
          await direct.query(`grant zz_careless to mike_app with ${how}`);
          expect(await refusal(), how).toContain("it is a member of pg_execute_server_program");
        }
      } finally {
        await direct.query("drop role zz_careless");
      }
      expect(await refusal()).toBeUndefined();
    });

    // What a standby looks like to the login: scripts/pg-direct-stack.test.sh has a real one.
    it("refuses a role whose transactions cannot write", async () => {
      const { direct } = stack.owners;
      const reason = expect.objectContaining({ code: "configuration_invalid", message: expect.stringContaining("its transactions are read-only") });
      await direct.query("alter role mike_app set default_transaction_read_only = on");
      try {
        await expect(open().verify()).rejects.toEqual(reason);
      } finally {
        await direct.query("alter role mike_app reset default_transaction_read_only");
      }
      const connectionString = urlWith((url) => url.searchParams.set("options", "-c default_transaction_read_only=on"));
      await expect(open({ connectionString }).verify()).rejects.toEqual(reason);
      await expect(open().verify()).resolves.toBeUndefined();
    });

    /**
     * The owner that docs/plain-postgres.md describes for a server that gives
     * out no superuser: it runs the prelude and schema.sql, and so owns what
     * they create.
     */
    it("refuses the bootstrap owner, superuser or not", async () => {
      const database = "mike_owned";
      const on = (name: string, user?: string) => {
        const url = new URL(settings.ownerUrl);
        url.pathname = `/${name}`;
        if (user) [url.username, url.password] = [user, "zz"];
        return url.toString();
      };
      const admin = await connectDisposable(settings);
      const owned = async (sql: string) => {
        const owner = await connect(on(database));
        await owner.query(sql).finally(() => owner.end());
      };
      const reasons = async (user: string) => ((await open({ connectionString: on(database, user) }).verify().catch((error: Error) => error)) as Error | undefined)?.message;
      try {
        await copyDatabase(admin, PRISTINE, database);
        await admin.query("create role zz_owner login password 'zz' createrole bypassrls");
        await admin.query("create role zz_plain_owner login password 'zz' bypassrls");
        for (const name of ["zz_owner", "zz_plain_owner"]) {
          await admin.query(`alter role ${name} set search_path = public`);
          await admin.query(`alter role ${name} set timezone = 'UTC'`);
        }
        await admin.query(`alter database ${database} owner to zz_owner`);
        await owned(`
          do $$ declare o record; begin
            for o in select c.oid::regclass as name from pg_class c where relnamespace = 'public'::regnamespace and relkind = 'r'
            loop execute format('alter table %s owner to zz_owner', o.name); end loop;
            for o in select p.oid::regprocedure as name from pg_proc p where pronamespace = 'public'::regnamespace
              and not exists (select from pg_depend d where d.objid = p.oid and d.deptype = 'e')
            loop execute format('alter routine %s owner to zz_owner', o.name); end loop;
          end $$`);
        const refusal = await reasons("zz_owner");
        expect(refusal).toMatch(/it owns the database, the schema public, \d+ tables and views, \d+ functions/);
        expect(refusal).toContain("it has CREATEROLE");
        expect(refusal).toContain("connect as mike_app");
        expect(refusal).not.toContain("superuser");
        // One table is enough: its owner can switch row-level security off.
        expect(await reasons("zz_plain_owner")).toBeUndefined();
        await owned("alter table public.projects owner to zz_plain_owner");
        expect(await reasons("zz_plain_owner")).toContain("it owns 1 tables and views");
      } finally {
        await admin.query(`drop database if exists ${database} with (force)`);
        await admin.query("drop role if exists zz_owner, zz_plain_owner");
        await admin.end();
      }
    }, 60_000);

    it("refuses a privileged login that only takes on the role", async () => {
      const owner = new URL(settings.ownerUrl);
      const assumed = (user: string, password: string) => urlWith((url) => {
        [url.username, url.password] = [user, password];
        url.searchParams.set("options", "-c role=mike_app");
      });
      const failure = await open({ connectionString: assumed(owner.username, owner.password) }).verify().catch((error: Error) => error);
      expect(failure).toMatchObject({ code: "configuration_invalid", message: expect.stringContaining('logs in as "postgres" and only takes on "mike_app"') });
      expect((failure as Error).message).toContain("it is a superuser");
      // Set on the login instead of in the URL, and with less to it: still two roles.
      const connectionString = await role("zz_assuming", "bypassrls in role mike_app");
      await stack.owners.direct.query("alter role zz_assuming set role = 'mike_app'");
      try {
        await expect(open({ connectionString }).verify()).rejects.toMatchObject({
          message: expect.stringContaining('logs in as "zz_assuming" and only takes on "mike_app"'),
        });
      } finally {
        await drop("zz_assuming");
      }
    });

    it("refuses a login that could have the owner run its code", async () => {
      const refusal = async () => ((await open().verify().catch((error: Error) => error)) as Error | undefined)?.message;
      const { direct } = stack.owners;
      for (const privilege of ["trigger", "truncate", "references"]) {
        for (const grantee of ["service_role", "mike_app", "public"]) {
          await direct.query(`grant ${privilege} on public.org_departure_events to ${grantee}`);
          expect(await refusal(), `${privilege} to ${grantee}`).toMatch(/it has TRIGGER, TRUNCATE or REFERENCES on [\w.]*org_departure_events:[^]*migrate\.sh up/);
          await direct.query(`revoke ${privilege} on public.org_departure_events from ${grantee}`);
        }
      }
      // Any such function, not only the three on auth.users: also one nobody has thought of yet.
      await direct.query("create function public.zz_owner_code() returns trigger language plpgsql security definer as $$ begin return new; end $$");
      try {
        expect(await refusal()).toMatch(/it may attach zz_owner_code to a table of its own/);
        await direct.query("revoke all on function public.zz_owner_code() from public, service_role");
        expect(await refusal()).toBeUndefined();
      } finally {
        await direct.query("drop function public.zz_owner_code()");
      }
      // Nor only those in public, but only where the login can get at them:
      // naming a function takes USAGE on its schema.
      await direct.query("create schema zz_tools");
      try {
        await direct.query("create function zz_tools.record() returns trigger language plpgsql security definer as $$ begin return new; end $$");
        expect(await refusal()).toBeUndefined();
        await direct.query("grant usage on schema zz_tools to service_role");
        expect(await refusal()).toMatch(/it may attach record to a table of its own/);
      } finally {
        await direct.query("drop schema zz_tools cascade");
      }
    });

    it("can tell a database from a copy of it", async () => {
      // stack.directUrl is a file-level copy of the other driver's database.
      const [one, same, copy] = [open(), open(), open({ connectionString: settings.appUrl })];
      expect(await one.sharesDatabaseWith(same)).toBe(true);
      expect(await one.sharesDatabaseWith(copy)).toBe(false);
      expect(await copy.sharesDatabaseWith(one)).toBe(false);
      expect(await Promise.all([one.sharesDatabaseWith(same), same.sharesDatabaseWith(one), copy.sharesDatabaseWith(same)])).toEqual([true, true, false]);
    });

    it("refuses a role that row-level security applies to, and one with other defaults", async () => {
      const connectionString = await role("zz_limited", "");
      await stack.owners.direct.query("alter role zz_limited set search_path = pg_catalog; alter role zz_limited set timezone = 'Europe/Paris'");
      try {
        const failure = await open({ connectionString }).verify().catch((error: Error) => error);
        expect((failure as Error).message).toMatch(/row-level security hides \d+ of \d+ tables/);
        expect((failure as Error).message).toContain("alter role \"zz_limited\" bypassrls");
        expect((failure as Error).message).toContain("search_path does not include public");
        expect((failure as Error).message).toContain("Europe/Paris, not UTC");
        // Nor is a statement sent for whoever does not check first.
        const { db } = open({ connectionString });
        await expect(db.rpc("zz_count_calls")).rejects.toMatchObject({ code: "configuration_invalid" });
        await expect(db.from("projects").select("id")).rejects.toMatchObject({ code: "configuration_invalid" });
      } finally {
        await drop("zz_limited");
      }
    });

    // The check above is of one connection, at startup. Rows that go missing
    // later would read as "no such account, no second factor asked for".
    it("has every later connection say so when row-level security starts to apply", async () => {
      const pg = open();
      await pg.verify();
      expect((await pg.db.from("projects").select("id")).data).not.toEqual([]);
      await stack.owners.direct.query("alter role mike_app nobypassrls");
      try {
        await terminate();
        expect(await pg.db.from("projects").select("id")).toMatchObject({
          data: null, error: { code: "42501", message: expect.stringContaining("row-level security") },
        });
        expect((await pg.db.from("projects").update({ name: "x" }).eq("id", id("projects", 1))).error?.code).toBe("42501");
      } finally {
        await stack.owners.direct.query("alter role mike_app bypassrls");
      }
    });

    it("refuses a login that can reach the migration ledger, reset a sequence or create in its search path", async () => {
      const refusal = async (connectionString = stack.directUrl) =>
        ((await open({ connectionString }).verify().catch((error: Error) => error)) as Error | undefined)?.message;
      const { direct } = stack.owners;
      const { rows: [{ name: sequence }] } = await direct.query(
        "select oid::regclass::text as name from pg_class where relnamespace = 'public'::regnamespace and relkind = 'S' order by 1 limit 1");
      const LEDGER = "it can reach schema_migrations";
      for (const [privilege, reason] of [
        ["select on public.schema_migrations", LEDGER],
        ["insert on public.schema_migrations", LEDGER],
        ["update (filename) on public.schema_migrations", LEDGER],
        ["delete on public.schema_migrations", LEDGER],
        [`update on sequence ${sequence}`, `it can set ${sequence}`],
        ["create on schema public", "it can create objects in public"],
      ]) {
        for (const grantee of ["service_role", "mike_app", "public"]) {
          await direct.query(`grant ${privilege} to ${grantee}`);
          try {
            expect((await refusal()) ?? "accepted", `${privilege} to ${grantee}`).toContain(reason);
          } finally {
            await direct.query(`revoke ${privilege} from ${grantee}`);
          }
        }
      }
      await direct.query("create schema zz_first; grant usage on schema zz_first to mike_app");
      try {
        const path = (schemas: string) => urlWith((url) => url.searchParams.set("options", `-c search_path=${schemas}`));
        expect(await refusal(path("zz_first,public"))).toContain("its search_path finds zz_first before public");
        // Behind public it hides nothing, as long as it cannot be filled.
        expect(await refusal(path("public,zz_first"))).toBeUndefined();
        await direct.query("grant create on schema zz_first to service_role");
        expect(await refusal(path("public,zz_first"))).toContain("it can create objects in zz_first");
      } finally {
        await direct.query("drop schema zz_first");
      }
      expect(await refusal()).toBeUndefined();
    });

    it("reports an unreachable database as that", async () => {
      await expect(open({ connectionString: urlWith((url) => void (url.port = "1")) }).verify()).rejects.toMatchObject({ code: "ECONNREFUSED" });
    });
  });
});
