// Whether requests reach the database as the signed-in user: lib/userDb's
// dbAccessMode() === "user". Read here rather than imported because the job
// worker loads this module, and lib/userDb carries the user client's
// configuration, which the worker's role does not hold.
export function actsAsUser(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.DB_ACCESS_MODE ?? "").trim().toLowerCase() === "user";
}
