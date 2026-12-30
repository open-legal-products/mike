import { authDriver } from "../auth/driver";
import { dbAccessMode } from "../dbAccessMode";
import { databaseDriver, databasePoolMax, databaseUrl, describeDatabaseDriver, holdsDataLogin } from "./driver";
import { openPostgresDb, type PostgresDb } from "./postgres";
import { DATA_LOGIN } from "./postgres/dataLogin";
import type { LoginPurpose } from "./postgres/role";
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
  /** As {@link PostgresDb.as}: a handle for one signed-in user's request, on a login that acts as its users. */
  as: PostgresDb["as"];
  /** Boot check that it can do that, and nothing else, in the same database as the data handle. */
  verify(): Promise<void>;
};

/** The connections of {@link defineLogin}, for {@link closeDb}. */
const logins = new Set<PostgresDb>();
/** The login requests act on, where one was declared (./userLogin.ts). */
let standIn: { open: () => PostgresDb; variable: string } | null = null;

/**
 * Declare a login that one part of the backend keeps to itself: the built-in
 * sign-in has two (lib/auth/builtin). Connects on first use, like the data
 * handle, and is closed with it.
 */
export function defineLogin(
  purpose: LoginPurpose, settings: () => { connectionString: string; poolMax?: number; rowSecurity?: true },
): Login {
  let opened: PostgresDb | null = null;
  const open = () => {
    if (!opened) logins.add((opened = openPostgresDb(settings(), purpose)));
    return opened;
  };
  // What the other logins are compared with in a process that was not given
  // the runtime role's: an API whose requests act as their user, and which
  // leaves the background work to a worker.
  if (purpose.actsAsUser) standIn = { open, variable: purpose.variable };
  return {
    db: () => open().db,
    as: (identity) => open().as(identity),
    lend: () => open().lend(),
    verify: () => retried(async () => {
      await open().verify();
      await assertSameDatabase(open(), purpose);
    }, pause, purpose),
  };
}

/**
 * Each login can be right in its own database and the pair still wrong: with one
 * URL left on a restored copy, an account disabled or deleted here goes on
 * signing in there, and the data it is then given is this database's.
 */
async function assertSameDatabase(login: PostgresDb, purpose: LoginPurpose): Promise<void> {
  // The data is where the process reaches it: as the runtime role, or, for an
  // API that was given only the login its requests act on, as that.
  const [data, variable] = holdsDataLogin() || !standIn ? [directDb(), DATA_LOGIN.variable] : [standIn.open(), standIn.variable];
  if (data === login || (await data.sharesDatabaseWith(login))) return;
  const fields = [variable, purpose.variable];
  throw Object.assign(
    new Error(
      `${variable} and ${purpose.variable} reach different databases. Both must name the same one, on its primary server, or accounts and their data come apart. See docs/plain-postgres.md.`,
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
  // An API that was given only the login its requests act on has no runtime
  // role to check; that login has its own check (./userLogin.ts).
  if (holdsDataLogin() || dbAccessMode() !== "user") await retried(() => directDb().verify(), wait, DATA_LOGIN);
}

/** A database that does not answer yet gets a short retry window, as the document-lifecycle check gives it. */
async function retried(check: () => Promise<void>, wait = pause, login?: Pick<LoginPurpose, "variable" | "actsAsUser">): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await check();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (attempt === VERIFY_ATTEMPTS && login && typeof code === "string" && LOGIN_REFUSED.has(code)) throw loginRefused(error, code, login);
      if (code === "configuration_invalid" || attempt === VERIFY_ATTEMPTS) throw error;
      console.warn(`[startup] ${(error as Error).message}. Retrying (${attempt}/${VERIFY_ATTEMPTS})...`);
      await wait(Math.min(250 * 2 ** (attempt - 1), 4_000));
    }
  }
}

/** Postgres's answers to a login it does not have, or a password that is not that login's. */
const LOGIN_REFUSED = new Set(["28P01", "28000"]);

/** The same failure, saying which setting it is about and where the login is made. */
function loginRefused(cause: unknown, code: string, login: Pick<LoginPurpose, "variable" | "actsAsUser">): Error {
  const made = login.actsAsUser
    ? 'Create it as the database\'s owner: run backend/scripts/plain-postgres-prelude.sql again with -v mike_user_password=... beside the passwords it was given before, or with Docker Compose set MIKE_DB_USER_PASSWORD in the root .env (docs/deployment.md, "On plain Postgres", step 1)'
    : 'backend/scripts/plain-postgres-prelude.sql creates the logins, as the database\'s owner (docs/plain-postgres.md, "Three logins")';
  return Object.assign(
    new Error(
      `The database refused the login in ${login.variable} (${code}): there is no such login there, or its password is another. ${made}.`,
      { cause },
    ),
    { code: "configuration_invalid", configurationFields: [login.variable], configurationReasons: { [login.variable]: "invalid" } },
  );
}

/**
 * Shutdown: let running statements finish and close the direct driver's
 * connections. The closed handle stays, so that what still asks for one is
 * refused rather than given a pool nobody will close.
 */
export async function closeDb(): Promise<void> {
  await Promise.all([direct, ...logins].map((database) => database?.close()));
}
