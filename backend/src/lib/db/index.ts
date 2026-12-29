import { authDriver } from "../auth/driver";
import { databaseDriver, databasePoolMax, databaseUrl, describeDatabaseDriver } from "./driver";
import { openPostgresDb, type PostgresDb } from "./postgres";
import { DATA_LOGIN, type LoginPurpose } from "./postgres/role";
import { createSupabaseDb } from "./supabase";
import type { Db } from "./types";

export type { Db } from "./types";

/** This process's direct connection, opened by the first caller and shared by the rest. */
let direct: PostgresDb | null = null;

function directDb(): PostgresDb {
  return (direct ??= openPostgresDb(
    { connectionString: databaseUrl(), poolMax: databasePoolMax() },
    { ...DATA_LOGIN, signIn: authDriver() === "builtin" ? [] : null },
  ));
}

/**
 * The data handle for this deployment, from the driver its settings choose
 * (databaseDriver in ./driver.ts).
 * It bypasses RLS: use it only after the caller has been authorized.
 */
export function createDb(): Db {
  return databaseDriver() === "postgres" ? directDb().db : createSupabaseDb();
}

/** Another login to the same database, for what the data handle's is not allowed to do. */
export type Login = {
  db(): Db;
  /** As {@link PostgresDb.lend}. */
  lend: PostgresDb["lend"];
  /** Boot check that it can do that, and nothing else, in the same database as the data handle. */
  verify(): Promise<void>;
};

/** The connections of {@link defineLogin}, for {@link closeDb}. */
const logins = new Set<PostgresDb>();

/**
 * Declare a login that one part of the backend keeps to itself: the built-in
 * sign-in has two (lib/auth/builtin). Connects on first use, like the data
 * handle, and is closed with it.
 */
export function defineLogin(purpose: LoginPurpose, settings: () => { connectionString: string; poolMax?: number }): Login {
  let opened: PostgresDb | null = null;
  const open = () => {
    if (!opened) logins.add((opened = openPostgresDb(settings(), purpose)));
    return opened;
  };
  return {
    db: () => open().db,
    lend: () => open().lend(),
    verify: () => retried(async () => {
      await open().verify();
      await assertSameDatabase(open(), purpose);
    }),
  };
}

/**
 * Each login can be right in its own database and the pair still wrong: with one
 * URL left on a restored copy, an account disabled or deleted here goes on
 * signing in there, and the data it is then given is this database's.
 */
async function assertSameDatabase(login: PostgresDb, purpose: LoginPurpose): Promise<void> {
  if (await directDb().sharesDatabaseWith(login)) return;
  const fields = ["MIKE_DATABASE_URL", purpose.variable];
  throw Object.assign(
    new Error(
      `MIKE_DATABASE_URL and ${purpose.variable} reach different databases. Both must name the same one, on its primary server, or accounts and their data come apart. See docs/plain-postgres.md.`,
    ),
    { code: "configuration_invalid", configurationFields: fields, configurationReasons: Object.fromEntries(fields.map((field) => [field, "invalid"])) },
  );
}

const VERIFY_ATTEMPTS = 6;
const pause = (delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs));

/**
 * Boot check of the direct driver's database role, and a line in the log that
 * says which driver runs. Supabase provides its own roles, so there is nothing
 * to check for it.
 */
export async function verifyDatabase(wait = pause): Promise<void> {
  console.log(`[startup] Database driver: ${describeDatabaseDriver()}`);
  if (databaseDriver() !== "postgres") return;
  await retried(() => directDb().verify(), wait);
}

/** A database that does not answer yet gets a short retry window, as the document-lifecycle check gives it. */
async function retried(check: () => Promise<void>, wait = pause): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await check();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "configuration_invalid" || attempt === VERIFY_ATTEMPTS) throw error;
      console.warn(`[startup] ${(error as Error).message}. Retrying (${attempt}/${VERIFY_ATTEMPTS})...`);
      await wait(Math.min(250 * 2 ** (attempt - 1), 4_000));
    }
  }
}

/**
 * Shutdown: let running statements finish and close the direct driver's
 * connections. The closed handle stays, so that what still asks for one is
 * refused rather than given a pool nobody will close.
 */
export async function closeDb(): Promise<void> {
  await Promise.all([direct, ...logins].map((database) => database?.close()));
}
