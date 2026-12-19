/**
 * How a user request reaches the database. Kept free of imports so both the
 * runtime configuration check and the database clients can read it.
 *
 * - `service`: with the secret key, which bypasses row-level security. Access
 *   is decided by application code alone. The default.
 * - `user`: as the signed-in user. The request carries the user's own token
 *   and the backend's gate header; row-level security policies and guarded
 *   functions decide what it can touch.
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

export const GATE_SECRET_MIN_LENGTH = 32;

/**
 * True when this API process runs no background workers of its own
 * (WORKERS_MODE=none: a separate worker process owns them). Together with
 * DB_ACCESS_MODE=user that is the split deployment, in which the API must
 * hold no credential that bypasses row-level security.
 */
export function apiRunsWithoutWorkers(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.WORKERS_MODE === "none";
}
