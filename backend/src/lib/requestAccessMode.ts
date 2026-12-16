/**
 * Whether user requests reach the database as the signed-in user
 * (DB_ACCESS_MODE=user). The same reading as dbAccessMode() in userDb.ts,
 * which validates the value at startup, without that module's client
 * imports: shared code the worker also loads asks here, so the worker's
 * environment need not hold the publishable key.
 */
export function requestsActAsUser(env: NodeJS.ProcessEnv = process.env): boolean {
    return (env.DB_ACCESS_MODE ?? "").trim().toLowerCase() === "user";
}
