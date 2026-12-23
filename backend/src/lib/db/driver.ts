/**
 * Which driver backs the data handle, from `DB_DRIVER`, and what the direct
 * one connects with.
 *
 * Not in runtimeConfig.ts: every process that opens a database loads this, and
 * some may not load the secrets read there (roleSecrets.contract.test.ts).
 */
export type DatabaseDriver = "supabase" | "postgres";

export function databaseDriver(env: NodeJS.ProcessEnv = process.env): DatabaseDriver {
  const driver = env.DB_DRIVER?.trim().toLowerCase() || "supabase";
  if (driver === "supabase" || driver === "postgres") return driver;
  throw new Error('DB_DRIVER must be "supabase" (the default) or "postgres"');
}

/**
 * The connection URL of the runtime role. It holds a password, so neither the
 * URL nor the parser's error, which quotes it, appears in what is thrown.
 */
export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const value = env.MIKE_DATABASE_URL?.trim();
  if (!value) throw new Error("MIKE_DATABASE_URL is required when DB_DRIVER=postgres");
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    // Reported below, without the value.
  }
  if (!url || !["postgres:", "postgresql:"].includes(url.protocol) || !url.username) {
    throw new Error("MIKE_DATABASE_URL must be a URL such as postgres://mike_app:password@host:5432/database");
  }
  return value;
}

/** How many connections each process and worker thread may open. */
export function databasePoolMax(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const value = env.MIKE_DATABASE_POOL_MAX?.trim();
  if (!value) return undefined;
  const max = Number(value);
  if (!Number.isInteger(max) || max < 1 || max > 1000) {
    throw new Error("MIKE_DATABASE_POOL_MAX must be a whole number from 1 to 1000");
  }
  return max;
}

/** What is wrong with the settings above, for the startup check. Names no value. */
export function databaseConfigurationErrors(env: NodeJS.ProcessEnv = process.env): string[] {
  const errors: string[] = [];
  const read = <T>(setting: (from: NodeJS.ProcessEnv) => T): T | null => {
    try {
      return setting(env);
    } catch (error) {
      errors.push((error as Error).message);
      return null;
    }
  };
  if (read(databaseDriver) === "postgres") {
    read(databaseUrl);
    read(databasePoolMax);
  }
  return errors;
}
