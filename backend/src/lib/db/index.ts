import { databaseDriver, databasePoolMax, databaseUrl } from "./driver";
import { openPostgresDb, type PostgresDb } from "./postgres";
import { createSupabaseDb } from "./supabase";
import type { Db } from "./types";

export type { Db } from "./types";

/** This process's direct connection, opened by the first caller and shared by the rest. */
let direct: PostgresDb | null = null;

function directDb(): PostgresDb {
  return (direct ??= openPostgresDb({ connectionString: databaseUrl(), poolMax: databasePoolMax() }));
}

/**
 * The data handle for this deployment, from the driver `DB_DRIVER` names.
 * It bypasses RLS: use it only after the caller has been authorized.
 */
export function createDb(): Db {
  return databaseDriver() === "postgres" ? directDb().db : createSupabaseDb();
}

const VERIFY_ATTEMPTS = 6;
const pause = (delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs));

/**
 * Boot check of the direct driver's database role. Supabase provides its own
 * roles, so there is nothing to check for it. A database that does not answer
 * yet gets a short retry window, as the document-lifecycle check gives it.
 */
export async function verifyDatabase(wait = pause): Promise<void> {
  if (databaseDriver() !== "postgres") return;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await directDb().verify();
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
  await direct?.close();
}
