// Import-free: the runtime configuration check, the database clients and the
// storage broker all read it.

/**
 * How a user request reaches the database: `service`, with the secret key
 * (the default), or `user`, as the signed-in user under row-level security.
 */
export type DbAccessMode = "service" | "user";

export function dbAccessMode(env: NodeJS.ProcessEnv = process.env): DbAccessMode {
  const value = (env.DB_ACCESS_MODE ?? "").trim().toLowerCase();
  if (value === "" || value === "service") return "service";
  if (value === "user") return "user";
  throw new Error(
    `DB_ACCESS_MODE must be "service" or "user" (received "${value}")`,
  );
}

/** The header authz.check_request() reads SUPABASE_GATE_SECRET from. */
export const GATE_HEADER = "x-mike-backend";

export const GATE_SECRET_MIN_LENGTH = 32;

/** WORKERS_MODE=none: a separate worker process runs the background work. */
export function apiRunsWithoutWorkers(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.WORKERS_MODE === "none";
}
