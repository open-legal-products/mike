import { createDb, type Db } from "../db";
import { databaseDriver, holdsDataLogin } from "../db/driver";
import { accountsLoginDb, verifyAccountsLogin } from "./builtin/admin";
import { authDriver, signInUrl } from "./driver";

/** The version of backend/scripts/builtin-auth.sql this code speaks to. */
const BUILTIN_AUTH_VERSION = 8;

/**
 * Boot check that the accounts in the database are this driver's own, for the
 * API and the worker. GoTrue and the built-in driver both keep them in the
 * `auth` schema, and neither can read the other's: sessions, authenticators and
 * password hashes differ. The database's owner decided which it is when the
 * database was set up.
 */
export async function verifyAuth(): Promise<void> {
  if (databaseDriver() !== "postgres") return;
  // An API whose requests act as their user, beside a worker, is not given the
  // runtime role's connection (lib/roleSecrets.ts). It asks what it can with
  // the logins it has; the worker, which has that connection, asks the rest
  // before it takes a job.
  const dataLogin = holdsDataLogin();
  if (!dataLogin && (authDriver() === "supabase" || signInUrl())) {
    // Beside a sign-in process this one has no login that reaches the accounts at all.
    console.log(`[startup] Whose accounts the database has is left to the ${signInUrl() ? "sign-in and worker processes" : "worker process"} to check (DB_ACCESS_MODE=user, WORKERS_MODE=none).`);
    return;
  }
  const installed = await installedVersion(dataLogin ? createDb() : accountsLoginDb());
  if (authDriver() === "supabase") {
    if (installed === null) return;
    throw mismatch("The accounts in this database belong to the built-in sign-in. Set AUTH_DRIVER=builtin, or point MIKE_DATABASE_URL at the database Supabase Auth uses");
  }
  if (installed === null) {
    throw mismatch("AUTH_DRIVER=builtin needs a database prepared with backend/scripts/builtin-auth.sql (docs/plain-postgres.md)");
  }
  if (installed < 7) {
    throw mismatch("AUTH_DRIVER=builtin: the accounts in this database are from before Better Auth, and are not converted. Prepare a new database (docs/plain-postgres.md)");
  }
  if (installed !== BUILTIN_AUTH_VERSION) {
    throw mismatch(`AUTH_DRIVER=builtin: the database has version ${installed} of backend/scripts/builtin-auth.sql and this backend needs version ${BUILTIN_AUTH_VERSION}. Run the current backend/scripts/plain-postgres-prelude.sql, and then that file, as the database's owner`);
  }
  await verifyAccountsLogin();
  if (dataLogin) await verifyLoginMfaPreference();
}

/** The version of builtin-auth.sql in the database, or null when it was never run there. */
async function installedVersion(db: Db): Promise<number | null> {
  const { data, error } = await db.rpc("builtin_auth_version");
  if (error?.code === "PGRST202") return null;
  if (error) throw error;
  return data as number;
}

/**
 * Whether an account asks for a code at every login is in its profile, and
 * middleware/auth.ts refuses requests when it cannot find that out. A database
 * whose schema is too old to say would refuse them all.
 */
async function verifyLoginMfaPreference(): Promise<void> {
  const { error } = await createDb().from("user_profiles").select("mfa_on_login").limit(1);
  if (error?.code === "42703") {
    throw mismatch("AUTH_DRIVER=builtin needs the column user_profiles.mfa_on_login, which this database does not have. Run backend/scripts/migrate.sh up");
  }
  if (error) throw error;
}

function mismatch(message: string): Error {
  return Object.assign(new Error(message), {
    code: "configuration_invalid",
    configurationFields: ["AUTH_DRIVER"],
    configurationReasons: { AUTH_DRIVER: "invalid" },
  });
}
