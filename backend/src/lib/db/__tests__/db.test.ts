import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateRuntimeConfiguration } from "../../runtimeConfig";
import type { Db } from "../index";
import type { DbQuery, DbResponse, DbTable } from "../types";

const pg = vi.hoisted(() => ({ loaded: 0, pools: [] as { settings: any; ended: boolean }[], connect: async (): Promise<unknown> => null }));
vi.mock("pg", () => {
  pg.loaded += 1;
  return {
    Client: class {},
    Query: class {
      readonly text: string;
      constructor(statement: { text: string }, readonly callback: (error: unknown, results?: unknown) => void) {
        this.text = statement.text;
      }
      submit() {}
    },
    Pool: class {
      private readonly state: (typeof pg.pools)[number];
      constructor(settings: unknown) {
        this.state = { settings, ended: false };
        pg.pools.push(this.state);
      }
      on() {}
      connect = () => pg.connect();
      end = async () => void (this.state.ended = true);
    },
  };
});

const URL_WITH_PASSWORD = "postgres://mike_app:hunter2@db.internal:5432/mike";
const refusing = (code: string) => async () => {
  throw Object.assign(new Error(`connect ${code} db.internal:5432`), { code });
};

type Sent = { text: string; callback?: (error: unknown, results?: unknown) => void };
/** A connection that answers each statement with what `rows` returns, or fails as that throws. */
const connection = (rows: (text: string) => object[]) => ({
  on() {},
  off() {},
  release: vi.fn(),
  getTransactionStatus: () => "I",
  query({ text, callback }: Sent) {
    const answer = (async () => ({ rows: rows(text) }))();
    if (!callback) return answer;
    // A read and the BEGIN sent with it, as one query with two results.
    void answer.then((result) => callback(null, [{ rows: [] }, result]), callback);
  },
});

// Closing is for good, so each test has a process of its own.
type Seam = typeof import("../index");
let closeDb: Seam["closeDb"];
let createDb: Seam["createDb"];
let defineLogin: Seam["defineLogin"];
let verifyDatabase: Seam["verifyDatabase"];
let createServerSupabase: typeof import("../../supabase").createServerSupabase;
beforeEach(async () => {
  vi.resetModules();
  ({ closeDb, createDb, defineLogin, verifyDatabase } = await import("../index.js"));
  ({ createServerSupabase } = await import("../../supabase.js"));
  vi.stubEnv("SUPABASE_URL", "https://project.supabase.test");
  vi.stubEnv("SUPABASE_SECRET_KEY", "service-role");
  vi.stubEnv("DB_DRIVER", "");
  vi.stubEnv("MIKE_DATABASE_URL", "");
  vi.stubEnv("MIKE_DATABASE_POOL_MAX", "");
});
afterEach(async () => {
  await closeDb();
  pg.pools.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("createDb", () => {
  // Which settings choose which driver: driver.test.ts.
  it.each([
    ["", "", "supabase (MIKE_DATABASE_URL is not set)"],
    ["supabase", URL_WITH_PASSWORD, "supabase (DB_DRIVER)"],
  ])("uses Supabase for DB_DRIVER=%j with URL %j, says so, and does not load pg", async (driver, url, chosen) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubEnv("DB_DRIVER", driver);
    vi.stubEnv("MIKE_DATABASE_URL", url);
    expect(createDb().from).toBeTypeOf("function");
    expect(createServerSupabase()).toBe(createDb());
    await verifyDatabase();
    await closeDb();
    expect(pg.loaded).toBe(0);
    expect(log.mock.calls).toEqual([[`[startup] Database driver: ${chosen}`]]);
  });

  it("connects directly when there is only a URL to go by", async () => {
    vi.stubEnv("MIKE_DATABASE_URL", URL_WITH_PASSWORD);
    pg.connect = refusing("ECONNREFUSED");
    await createDb().from("projects").select("id");
    expect(pg.pools.map((pool) => pool.settings.connectionString)).toEqual([URL_WITH_PASSWORD]);
  });

  it("refuses an unknown driver, and one without its URL, at once", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const wait = vi.fn();
    vi.stubEnv("DB_DRIVER", "mysql");
    expect(() => createDb()).toThrow('DB_DRIVER must be "postgres" or "supabase", or left out to go by MIKE_DATABASE_URL');
    await expect(verifyDatabase(wait)).rejects.toMatchObject({ code: "configuration_invalid", configurationFields: ["DB_DRIVER"] });
    vi.stubEnv("DB_DRIVER", "postgres");
    await expect(verifyDatabase(wait)).rejects.toMatchObject({ code: "configuration_invalid", configurationReasons: { MIKE_DATABASE_URL: "missing" } });
    // Waiting mends neither.
    expect(wait).not.toHaveBeenCalled();
  });

  it("shares one direct connection pool, opened by the first statement", async () => {
    vi.stubEnv("DB_DRIVER", "postgres");
    vi.stubEnv("MIKE_DATABASE_URL", URL_WITH_PASSWORD);
    vi.stubEnv("MIKE_DATABASE_POOL_MAX", "4");
    pg.connect = refusing("ECONNREFUSED");
    const db = createDb();
    expect(createServerSupabase()).toBe(db);
    expect(pg.pools).toEqual([]);
    const { error } = await db.from("projects").select("id");
    await db.rpc("anything");
    expect(error?.code).toBe("ECONNREFUSED");
    expect(pg.pools).toHaveLength(1);
    expect(pg.pools[0].settings).toMatchObject({
      connectionString: URL_WITH_PASSWORD, max: 4, connectionTimeoutMillis: 10_000, statement_timeout: 60_000,
    });
    await closeDb();
    expect(pg.pools[0].ended).toBe(true);
    // Whatever still runs during shutdown gets an error, not a new pool.
    for (const late of [db, createDb()]) {
      expect(await late.from("projects").select("id")).toMatchObject({ data: null, status: 503 });
    }
    expect(pg.pools).toHaveLength(1);
  });

  it.each([
    ["?statement_timeout=5000", { statement_timeout: 5_000, query_timeout: 10_000 }],
    // Whatever the server is told, the wait for an answer ends.
    ["?statement_timeout=0", { statement_timeout: undefined, query_timeout: 65_000 }],
    ["?statement_timeout=0&query_timeout=300000", { statement_timeout: undefined, query_timeout: 300_000 }],
    ["?statement_timeout=0&query_timeout=0", { statement_timeout: undefined, query_timeout: 65_000 }],
    ["?query_timeout=nonsense", { statement_timeout: 60_000, query_timeout: 65_000 }],
    // More than a Node timer can wait would make it fire at once.
    ["?statement_timeout=9999999999", { statement_timeout: 2 ** 31 - 1, query_timeout: 2 ** 31 - 1 }],
    ["?sslmode=verify-full&statement_timeout=nonsense", { statement_timeout: 60_000 }],
  ])("takes the time limits from the URL: %s", async (query, expected) => {
    vi.stubEnv("DB_DRIVER", "postgres");
    vi.stubEnv("MIKE_DATABASE_URL", `${URL_WITH_PASSWORD}${query}`);
    pg.connect = refusing("ECONNREFUSED");
    await createDb().from("projects").select("id");
    const { settings } = pg.pools[0];
    expect({ ...settings }).toEqual(expect.objectContaining(Object.fromEntries(Object.entries(expected).filter(([, value]) => value !== undefined))));
    for (const [name, value] of Object.entries(expected)) expect(settings[name]).toBe(value);
    expect(settings.connectionString).not.toMatch(/statement_timeout|query_timeout/);
    expect(settings.connectionString.includes("sslmode=verify-full")).toBe(query.includes("sslmode"));
  });
});

describe("defineLogin", () => {
  it("connects apart from the data handle, on first use, and is closed with it", async () => {
    vi.stubEnv("DB_DRIVER", "postgres");
    vi.stubEnv("MIKE_DATABASE_URL", URL_WITH_PASSWORD);
    pg.connect = refusing("ECONNREFUSED");
    const connectionString = "postgres://mike_auth:another@db.internal:5432/mike";
    const settings = vi.fn(() => ({ connectionString, poolMax: 2 }));
    const login = defineLogin({ variable: "MIKE_AUTH_DATABASE_URL", login: "mike_auth", data: false, signIn: [] }, settings);
    await createDb().rpc("anything");
    expect(settings).not.toHaveBeenCalled();
    await login.db().rpc("anything");
    expect(login.db()).toBe(login.db());
    expect(settings).toHaveBeenCalledOnce();
    expect(pg.pools.map((pool) => pool.settings.connectionString)).toEqual([URL_WITH_PASSWORD, connectionString]);
    await closeDb();
    expect(pg.pools.map((pool) => pool.ended)).toEqual([true, true]);
    expect(await login.db().rpc("anything")).toMatchObject({ data: null, status: 503 });
    expect(pg.pools).toHaveLength(2);
  });
});

describe("a connection that turns out to be closed", () => {
  // Which code it has depends on whether its end or the next statement was first.
  it.each(["ECONNRESET", "EPIPE"])("has a read repeated once on another, and nothing else: %s", async (code) => {
    const { Connections } = await import("../postgres/pool.js");
    const sent: string[] = [];
    const opened: ReturnType<typeof connection>[] = [];
    let lost = 1;
    pg.connect = async () => {
      const closed = lost-- > 0;
      const client = connection((text) => {
        sent.push(text);
        if (closed) throw Object.assign(new Error(`write ${code}`), { code });
        return [{ one: "1" }];
      });
      opened.push(client);
      return client;
    };
    const connections = new Connections({ connectionString: URL_WITH_PASSWORD });
    expect(await connections.read("select 1 as one")).toEqual([{ one: "1" }]);
    expect(sent.filter((text) => text === "select 1 as one")).toHaveLength(2);
    expect(opened.map(({ release }) => release.mock.calls)).toEqual([[[true]], [[false]]]);

    lost = 2;
    await expect(connections.read("select 2")).rejects.toMatchObject({ code, status: 503 });
    lost = 1;
    await expect(connections.query("insert")).rejects.toMatchObject({ code, status: 503 });
    expect(sent.filter((text) => text === "select 2" || text === "insert")).toEqual(["select 2", "select 2", "insert"]);
    await connections.close();
  });
});

describe("startup with the direct driver", () => {
  const configured = {
    SUPABASE_URL: "https://project.supabase.test",
    SUPABASE_PUBLISHABLE_KEY: "publishable",
    SUPABASE_SECRET_KEY: "service-role",
    DB_DRIVER: "postgres",
    MIKE_DATABASE_URL: URL_WITH_PASSWORD,
  };
  const failureOf = (env: NodeJS.ProcessEnv): any => {
    try {
      validateRuntimeConfiguration(env);
    } catch (error) {
      return error;
    }
    return null;
  };

  it("accepts a complete configuration, and asks for no database URL with Supabase", () => {
    expect(failureOf(configured)).toBeNull();
    expect(failureOf({ ...configured, MIKE_DATABASE_POOL_MAX: "20" })).toBeNull();
    expect(failureOf({ ...configured, DB_DRIVER: "", MIKE_DATABASE_URL: "" })).toBeNull();
    expect(failureOf({ ...configured, DB_DRIVER: "supabase", MIKE_DATABASE_URL: "nonsense" })).toBeNull();
  });

  it.each<[string, NodeJS.ProcessEnv, Record<string, string>]>([
    ["no URL", { MIKE_DATABASE_URL: " " }, { MIKE_DATABASE_URL: "missing" }],
    ["something that is not a URL", { MIKE_DATABASE_URL: "host=db password=hunter2" }, { MIKE_DATABASE_URL: "malformed" }],
    ["another kind of URL", { MIKE_DATABASE_URL: "https://mike_app:hunter2@db.internal" }, { MIKE_DATABASE_URL: "malformed" }],
    ["a URL without a role", { MIKE_DATABASE_URL: "postgres://db.internal/mike?password=hunter2" }, { MIKE_DATABASE_URL: "malformed" }],
    ["a pool of none", { MIKE_DATABASE_POOL_MAX: "0" }, { MIKE_DATABASE_POOL_MAX: "invalid" }],
    ["an unknown driver", { DB_DRIVER: "mysql" }, { DB_DRIVER: "invalid" }],
    ["no Supabase key, which sign-in needs", { SUPABASE_SECRET_KEY: "" }, { SUPABASE_SECRET_KEY: "missing" }],
  ])("refuses %s, by name and without the value", (_, change, configurationReasons) => {
    const failure = failureOf({ ...configured, ...change });
    expect(failure).toMatchObject({ code: "configuration_invalid", configurationReasons });
    expect(JSON.stringify([failure.message, failure])).not.toMatch(/hunter2|db\.internal/);
  });

  it("waits for a database that is not up yet, then gives up", async () => {
    vi.stubEnv("DB_DRIVER", "postgres");
    vi.stubEnv("MIKE_DATABASE_URL", URL_WITH_PASSWORD);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    pg.connect = refusing("ECONNREFUSED");
    const waits: number[] = [];
    await expect(verifyDatabase(async (ms) => void waits.push(ms))).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(waits).toEqual([250, 500, 1_000, 2_000, 4_000]);
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/hunter2|db\.internal/);
  });

  it("says which setting a refused login is in, and where logins are made, without the URL", async () => {
    vi.stubEnv("DB_DRIVER", "postgres");
    vi.stubEnv("MIKE_DATABASE_URL", URL_WITH_PASSWORD);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    pg.connect = async () => {
      throw Object.assign(new Error('password authentication failed for user "mike_app"'), { severity: "FATAL", code: "28P01" });
    };
    const failure = await verifyDatabase(async () => {}).then(
      () => new Error("the check passed"),
      (error: unknown) => error as Error,
    );
    expect(failure).toMatchObject({
      code: "configuration_invalid",
      configurationFields: ["MIKE_DATABASE_URL"],
      cause: expect.objectContaining({ code: "28P01" }),
    });
    expect(failure.message).toMatch(/refused the login in MIKE_DATABASE_URL \(28P01\).*plain-postgres-prelude\.sql/);
    expect(failure.message).not.toMatch(/hunter2|db\.internal/);
  });

  it("stops at once for a role the backend cannot run as", async () => {
    vi.stubEnv("DB_DRIVER", "postgres");
    vi.stubEnv("MIKE_DATABASE_URL", URL_WITH_PASSWORD);
    const role = { name: "app", login: "app", superuser: "f", bypasses: "f", timezone: "UTC", resolves_public: "t", tables: "79", hidden: "79" };
    const client = connection(() => [role]);
    pg.connect = async () => client;
    const wait = vi.fn();
    await expect(verifyDatabase(wait)).rejects.toMatchObject({
      code: "configuration_invalid",
      configurationFields: ["MIKE_DATABASE_URL"],
      message: expect.stringContaining('alter role "app" bypassrls'),
    });
    expect(wait).not.toHaveBeenCalled();
    role.bypasses = "t";
    await expect(verifyDatabase(wait)).resolves.toBeUndefined();
    expect(client.release).toHaveBeenCalledWith(false);
  });

  it("asks what the role may do before the first statement, whether or not the process did", async () => {
    vi.stubEnv("DB_DRIVER", "postgres");
    vi.stubEnv("MIKE_DATABASE_URL", URL_WITH_PASSWORD);
    const role = { name: "owner", login: "owner", superuser: "t", bypasses: "t", timezone: "UTC", resolves_public: "t", tables: "79", hidden: "0" };
    const sent: string[] = [];
    pg.connect = async () => connection((text) => {
      if (text === "COMMIT") return [];
      sent.push(text);
      if (text.includes("rolsuper")) return [role];
      throw Object.assign(new Error("no catalog here"), { severity: "ERROR", code: "XX000" });
    });
    const statement = () => createDb().rpc("backfill_document_text", { p_limit: 500 });
    const audits = () => sent.filter((text) => text.includes("rolsuper")).length;
    await expect(statement()).rejects.toMatchObject({ code: "configuration_invalid", message: expect.stringContaining("superuser") });
    await expect(createDb().from("projects").delete().eq("id", "1")).rejects.toMatchObject({ code: "configuration_invalid" });
    expect(sent).toHaveLength(audits());

    // Once accepted, a statement does not ask again. The boot check always does.
    role.superuser = "f";
    const refused = audits();
    expect((await statement()).error?.code).toBe("XX000");
    await statement();
    expect(audits()).toBe(refused + 1);
    await verifyDatabase();
    await statement();
    expect(audits()).toBe(refused + 2);
    role.superuser = "t";
    await expect(verifyDatabase()).rejects.toMatchObject({ code: "configuration_invalid" });
  });
});

// Checked by `npm run typecheck:test`; nothing here runs a query. The driver
// casts supabase-js to `Db` (see ../supabase.ts), so these assignments are
// what notices a supabase-js release that no longer fits the interface.
describe("the Db contract", () => {
  /** Every method of `T` with its arguments; results are compared separately. */
  type Calls<T> = {
    [Name in Exclude<keyof T, "then">]: T[Name] extends (...args: infer Args) => unknown
      ? (...args: Args) => unknown
      : never;
  };

  it("is met by supabase-js, method by method", () => {
    const client: SupabaseClient<any, "public", any> = createClient("https://project.supabase.test", "key");
    const table = client.from("projects");
    const read = table.select("id, name");
    const handle: Calls<Db> = client;
    const verbs: Calls<DbTable> = table;
    const statements: Calls<DbQuery<{ id: any; name: any }[]>>[] = [
      read,
      table.insert([{ id: "1" }]),
      table.update({ id: "1" }),
      table.upsert({ id: "1" }),
      table.delete(),
      client.rpc("claim_db_jobs", { p_limit: 1 }),
    ];
    expect(handle.from).toBeTypeOf("function");
    expect(verbs.upsert).toBeTypeOf("function");
    for (const statement of statements) expect(statement.throwOnError).toBeTypeOf("function");
  });

  it("resolves as supabase-js does", () => {
    const typeOnly = async (client: SupabaseClient<any, "public", any>) => {
      const table = client.from("projects");
      const read = await table.select("id, name");
      const rows: DbResponse<{ id: any; name: any }[]> = read;
      const single = await table.select("id").single();
      const one: DbResponse<{ id: any }> = single;
      const maybeSingle = await table.select("id").maybeSingle();
      const maybe: DbResponse<{ id: any } | null> = maybeSingle;
      const write = await table.update({ name: "x" }).eq("id", "1");
      const written: DbResponse<null> = write;
      return [rows, one, maybe, written];
    };
    expect(typeOnly).toBeTypeOf("function");
  });

  it("offers data access only, and still checks selected columns and missing rows", () => {
    const typeOnly = async (db: Db) => {
      // @ts-expect-error auth is lib/auth/, not the data handle
      void db.auth;
      // @ts-expect-error object storage is lib/storage.ts, not the data handle
      void db.storage;
      const { data: rows } = await db.from("projects").select("id, name");
      // @ts-expect-error a column that was not selected
      void rows?.[0]?.owner;
      const { data: row } = await db.from("projects").select("id").maybeSingle();
      // @ts-expect-error the row may be missing
      void row.id;
      const { data: written } = await db.from("projects").delete().eq("id", "1");
      const nothing: null = written;
      return nothing;
    };
    expect(typeOnly).toBeTypeOf("function");
  });
});
