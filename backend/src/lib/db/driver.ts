/**
 * Which driver backs the data handle, and what the direct one connects with.
 *
 * Not in runtimeConfig.ts: every process that opens a database loads this, and
 * some may not load the secrets read there (roleSecrets.contract.test.ts).
 */
export type DatabaseDriver = "supabase" | "postgres";

/**
 * `DB_DRIVER` when it is set. Otherwise the direct driver exactly when
 * `MIKE_DATABASE_URL` is set, which no install from before that driver has: so
 * an install that changes nothing goes on through Supabase, and a new one, which
 * is given that URL, does not have to choose.
 *
 * Nothing else is a sign. `SUPABASE_URL` and its keys are needed for sign-in
 * with either driver, and `DATABASE_URL`, the owner's connection, is what older
 * installs run their migrations with.
 */
export function databaseDriver(env: NodeJS.ProcessEnv = process.env): DatabaseDriver {
  const driver = env.DB_DRIVER?.trim().toLowerCase();
  if (!driver) return env.MIKE_DATABASE_URL?.trim() ? "postgres" : "supabase";
  if (driver === "supabase" || driver === "postgres") return driver;
  throw refusal("DB_DRIVER", "invalid", 'DB_DRIVER must be "postgres" or "supabase", or left out to go by MIKE_DATABASE_URL');
}

/**
 * A setting the backend cannot start with, in the shape a boot report
 * understands (processLifecycle.ts), so that startup does not retry it either.
 */
function refusal(name: string, reason: "invalid" | "missing" | "malformed", message: string): Error {
  return Object.assign(new Error(message), {
    code: "configuration_invalid",
    configurationFields: [name],
    configurationReasons: { [name]: reason },
  });
}

/** The driver and the setting that chose it, for the startup log. Names no value. */
export function describeDatabaseDriver(env: NodeJS.ProcessEnv = process.env): string {
  const driver = databaseDriver(env);
  if (env.DB_DRIVER?.trim()) return `${driver} (DB_DRIVER)`;
  return driver === "postgres" ? "postgres (MIKE_DATABASE_URL is set)" : "supabase (MIKE_DATABASE_URL is not set)";
}

/**
 * Check that `raw`, from the setting `name`, is a connection URL for a login
 * like `login`. It holds a password, so neither the URL nor the parser's error,
 * which quotes it, appears in what is thrown.
 */
export function connectionUrl(name: string, raw: string | undefined, login: string, neededWhen: string): string {
  const value = raw?.trim();
  if (!value) throw refusal(name, "missing", `${name} is required when ${neededWhen}`);
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    // Reported below, without the value.
  }
  if (!url || !["postgres:", "postgresql:"].includes(url.protocol) || !url.username) {
    throw refusal(name, "malformed", `${name} must be a URL such as postgres://${login}:password@host:5432/database`);
  }
  return value;
}

/** The connection URL of the runtime role. It can only be missing where `DB_DRIVER` asks for the direct driver. */
export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return connectionUrl("MIKE_DATABASE_URL", env.MIKE_DATABASE_URL, "mike_app", "DB_DRIVER=postgres");
}

/** How many connections each process and worker thread may open. */
export function databasePoolMax(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const value = env.MIKE_DATABASE_POOL_MAX?.trim();
  if (!value) return undefined;
  const max = Number(value);
  if (!Number.isInteger(max) || max < 1 || max > 1000) {
    throw refusal("MIKE_DATABASE_POOL_MAX", "invalid", "MIKE_DATABASE_POOL_MAX must be a whole number from 1 to 1000");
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
