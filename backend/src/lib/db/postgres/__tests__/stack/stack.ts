import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { Client } from "pg";
import { describe } from "vitest";
import type { Db, DbResponse } from "../../../types";
import { openPostgresDb, type PostgresDb } from "../../index";
import { DATA_LOGIN } from "../../dataLogin";
import { seed } from "./seed";
import type { Rows } from "./snapshot";

/**
 * The two drivers side by side on scripts/pg-direct-stack.sh: supabase-js
 * through PostgREST on the stack's own database, and the direct driver on a
 * file-level copy of it. Both start from the same bytes, so everything seeded
 * must come back identical; ./snapshot.ts says what else may differ.
 *
 * The suites drop and recreate the stack's database. So they take no setting
 * that anything else uses: these are set by backend/scripts/test-pg-direct.sh
 * alone, for an instance of its own. It leaves a random word in that instance
 * as well, and nothing is changed on a server that does not have it.
 */
const SETTINGS = {
  /** The owner of the schema, on the stack's own database. */
  ownerUrl: "PG_DIRECT_TEST_OWNER_URL",
  /** The runtime role there. */
  appUrl: "PG_DIRECT_TEST_APP_URL",
  restUrl: "PG_DIRECT_TEST_REST_URL",
  restKey: "PG_DIRECT_TEST_REST_KEY",
  marker: "PG_DIRECT_TEST_MARKER",
} as const;
type Settings = Record<keyof typeof SETTINGS, string>;

export const settings = Object.fromEntries(
  Object.entries(SETTINGS).map(([name, variable]) => [name, process.env[variable] ?? ""]),
) as Settings;

export function describeStack(name: string, suite: () => void): void {
  const missing = Object.entries(SETTINGS).filter(([name]) => !settings[name as keyof Settings]);
  if (missing.length === Object.keys(SETTINGS).length) {
    describe.skip(`${name} (skipped: needs a stack of its own; npm run test:pg-direct --prefix backend)`, suite);
    return;
  }
  if (missing.length > 0) throw new Error(`The stack's settings are incomplete: ${missing.map(([, variable]) => variable).join(", ")}`);
  describe(name, suite);
}

const on = (connectionString: string, database: string): string => {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
};
const COPY = "mike_direct";
export const PRISTINE = "mike_pristine";

export async function connect(connectionString: string): Promise<Client> {
  const client = new Client({ connectionString });
  // Recreating a database ends the connections to it.
  client.on("error", () => {});
  await client.connect();
  // As the runtime role has it, so that rows print alike wherever they are read.
  await client.query("set timezone = 'UTC'");
  return client;
}

/**
 * The owner on the instance whose databases may be dropped, or an error.
 * PostgREST is on it too if it answers {@link Stack.migrate}'s probe, which
 * openStack waits for.
 */
export async function connectDisposable({ ownerUrl, appUrl, marker }: Settings): Promise<Client> {
  if (new URL(ownerUrl).host !== new URL(appUrl).host) throw new Error("The test stack's two connection strings name different servers");
  const admin = await connect(on(ownerUrl, "postgres"));
  const { rows } = await admin.query("select word from public.pg_direct_test_marker").catch(() => ({ rows: [] }));
  if (rows.length === 1 && marker !== "" && rows[0].word === marker) return admin;
  await admin.end();
  throw new Error("This Postgres server is not the instance backend/scripts/test-pg-direct.sh started; nothing on it was changed");
}

/** Copy a database, which Postgres allows only while nobody is connected to it. */
export async function copyDatabase(admin: Client, from: string, to: string): Promise<void> {
  await admin.query(`alter database "${from}" with allow_connections false`);
  try {
    await admin.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = $1", [from]);
    await admin.query(`drop database if exists "${to}" with (force)`);
    await admin.query(`create database "${to}" template "${from}"`);
  } finally {
    await admin.query(`alter database "${from}" with allow_connections true`);
  }
}

export type Stack = {
  /** supabase-js over PostgREST. */
  rest: Db;
  /** The driver under test. */
  direct: Db;
  directDb: PostgresDb;
  /** The schema owner, connected to each driver's database. */
  owners: { rest: Client; direct: Client };
  /** The runtime role's URL for the direct driver's database. */
  directUrl: string;
  /** Run DDL in both databases and wait until PostgREST knows. */
  migrate(sql: string): Promise<void>;
  close(): Promise<void>;
};

/** Objects the suites need that Mike's schema has no reason to have. */
const OBJECTS = `
create table public.zz_types (
  id integer primary key, ts timestamptz, plain timestamp, d date, t time, tz timetz, n numeric, n2 numeric(10,2),
  f8 double precision, f4 real, raw bytea, j json, jb jsonb, ta text[], ia integer[], ua uuid[], ja jsonb[],
  span interval, big bigint, flag boolean, u uuid, padded character(5), short character varying(5),
  filled text not null default 'filled', doubled integer generated always as (id * 2) stored,
  counted integer generated by default as identity, period int4range
);
create type public.zz_mood as enum ('calm', 'cross');
create table public.zz_parent (id integer primary key, name text not null default 'unnamed', mood public.zz_mood);
create table public.zz_child (id integer primary key, parent_id integer references public.zz_parent (id), note text);
create table public.zz_twice (id integer primary key, first_id integer references public.zz_parent (id), second_id integer references public.zz_parent (id));
create table public.zz_nokey (a integer, b text);
create function public.zz_raise(p_code text, p_message text, p_detail text default null, p_hint text default null)
returns void language plpgsql as $$
begin
  if p_detail is null and p_hint is null then raise exception using errcode = p_code, message = p_message; end if;
  raise exception using errcode = p_code, message = p_message, detail = coalesce(p_detail, ''), hint = coalesce(p_hint, '');
end $$;
create function public.zz_type_error() returns integer language plpgsql as $$
begin return pg_catalog.length(1); end $$;
create function public.zz_scalars(n integer) returns setof integer language sql stable as $$ select generate_series(1, n) $$;
create function public.zz_table(n integer) returns table (v integer) language sql stable as $$ select generate_series(1, n) $$;
create function public.zz_null_text() returns text language sql stable as $$ select null::text $$;
create function public.zz_null_row() returns public.zz_parent language sql stable as $$ select null::public.zz_parent $$;
create function public.zz_out(out a integer, out b text) language sql stable as $$ select 1, 'x' $$;
create function public.zz_instant() returns timestamptz language sql stable as $$ select '2026-01-02 03:04:05.123456+00'::timestamptz $$;
create function public.zz_json_null() returns jsonb language sql stable as $$ select 'null'::jsonb $$;
create function public.zz_defaults(a integer, b integer default 5, c text default 'cc') returns text language sql stable
as $$ select a || '-' || coalesce(b::text, 'null') || '-' || coalesce(c, 'null') $$;
create function public.zz_either(a integer, b integer default 5) returns text language sql stable as $$ select 'integer' $$;
create function public.zz_either(a integer, c text default 'cc') returns text language sql stable as $$ select 'text' $$;
create function public.zz_shapes(p jsonb, a text[], b jsonb default null) returns jsonb language sql stable
as $$ select jsonb_build_object('type', jsonb_typeof(p), 'p', p, 'a', to_jsonb(a), 'b', b) $$;
create function public.zz_nothing() returns void language sql as $$ select null $$;
create function public.zz_count_calls() returns integer language sql volatile as $$
  insert into public.zz_nokey (a, b) values (1, 'called') returning a $$;
create view public.zz_writing as select public.zz_count_calls() as called;
create table public.zz_defaults_only (made integer generated by default as identity, label text default 'unnamed');
`;

export async function openStack(given: Settings = settings): Promise<Stack> {
  const { ownerUrl, appUrl, restUrl, restKey } = given;
  const database = new URL(ownerUrl).pathname.slice(1);
  const admin = await connectDisposable(given);
  const { rows } = await admin.query("select 1 from pg_database where datname = $1", [PRISTINE]);
  if (rows.length === 0) await copyDatabase(admin, database, PRISTINE);
  await copyDatabase(admin, PRISTINE, database);
  const seeding = await connect(on(ownerUrl, database));
  await seeding.query(OBJECTS);
  await seed(seeding);
  await seeding.end();
  await copyDatabase(admin, database, COPY);
  await admin.end();

  const client: SupabaseClient = createClient(restUrl, restKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const rest = client as unknown as Db;
  const directUrl = on(appUrl, COPY);
  const directDb = openPostgresDb({ connectionString: directUrl }, DATA_LOGIN);
  const owners = {
    rest: await connect(on(ownerUrl, database)),
    direct: await connect(on(ownerUrl, COPY)),
  };
  // PostgREST may still hold the schema of an earlier run, so no name repeats.
  let marker = Math.floor(Date.now() / 1000);
  const migrate = async (sql: string) => {
    marker += 1;
    const probe = `zz_ready_${marker}`;
    const statements = `${sql}; create function public.${probe}() returns integer language sql as 'select ${marker}'`;
    await owners.direct.query(statements);
    await owners.rest.query(`${statements}; notify pgrst, 'reload schema'`);
    // PostgREST reconnects and reloads in its own time.
    const deadline = Date.now() + 60_000;
    while ((await rest.rpc(probe)).data !== marker) {
      if (Date.now() > deadline) throw new Error("PostgREST did not pick up the new schema");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  await migrate("select 1");
  return {
    rest,
    direct: directDb.db,
    directDb,
    owners,
    directUrl,
    migrate,
    close: async () => {
      await Promise.all([directDb.close(), owners.rest.end(), owners.direct.end()]);
    },
  };
}

export type Answer = {
  data: unknown;
  error: { code: unknown; message: unknown; details: unknown; hint: unknown } | null;
  count: unknown;
  status: unknown;
};

/** PostgREST guesses at the name that was meant; the direct driver does not. */
const GUESSING = new Set<unknown>(["PGRST200", "PGRST202", "PGRST205"]);
const isGuess = (hint: unknown): boolean => typeof hint === "string" && hint.startsWith("Perhaps you meant");

/** The four fields of `DbResponse` and the four of its error, without a guess in the hint. */
export function answerOf(response: DbResponse<unknown>): Answer {
  const { data, error, count, status } = response;
  const { code, message, details, hint } = error ?? {};
  const guessed = GUESSING.has(code) && isGuess(hint);
  return { data, error: error && { code, message, details, hint: guessed ? null : hint }, count, status };
}

/** Every row of `tables`. */
export async function rowsOf(owner: Client, tables: readonly string[]): Promise<Rows> {
  const found: Rows = Object.fromEntries(tables.map((table) => [table, []]));
  if (tables.length === 0) return found;
  const each = tables.map((table) => `select '${table}' as name, to_jsonb(t)::text as row from public."${table}" t`);
  const { rows } = await owner.query<{ name: string; row: string }>(each.join(" union all "));
  for (const { name, row } of rows) found[name].push(JSON.parse(row));
  return found;
}

export async function allTables(owner: Client): Promise<string[]> {
  const { rows } = await owner.query<{ name: string }>(
    "select relname as name from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1",
  );
  return rows.map(({ name }) => name);
}
