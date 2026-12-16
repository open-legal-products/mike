// Whether request handlers reach the database as the signed-in user
// (DB_ACCESS_MODE=user), for shared code the worker also loads. It answers
// what lib/userDb's dbAccessMode answers, without loading the session
// configuration (and the secrets it reads) into the worker.
//
// The worker always runs with the secret key, so a worker caller passes the
// service client and takes the service branch regardless; the branch only
// changes what a request handler's user client is asked.

export function requestsActAsUser(env: NodeJS.ProcessEnv = process.env): boolean {
    return (env.DB_ACCESS_MODE ?? "").trim().toLowerCase() === "user";
}
