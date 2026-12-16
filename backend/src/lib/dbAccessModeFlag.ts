/**
 * Whether requests reach the database as the signed-in user
 * (DB_ACCESS_MODE=user), for code the worker also loads.
 *
 * lib/userDb.ts owns the setting, but it also reads the gate secret and the
 * publishable key, which the worker role is not given (see
 * roleSecrets.contract.test.ts). Shared code that only needs to know the mode
 * asks here. The parsing is userDb's dbAccessMode(): an unknown value throws
 * there at startup, so it is not repeated.
 */
export function isUserAccessMode(env: NodeJS.ProcessEnv = process.env): boolean {
    return (env.DB_ACCESS_MODE ?? "").trim().toLowerCase() === "user";
}
