import { createDb, type Db } from "./db";
import { requestsActAsUser } from "./requestAccessMode";
import { currentRequestContext } from "./requestContext";

export type { Db };

/**
 * The server-side database handle. Route handlers obtain it here and pass it
 * down; services and job handlers take a `Db` as their first argument.
 *
 * The name predates the driver seam in `lib/db/`, which decides what actually
 * backs the handle, and is kept so that its call sites did not have to move.
 *
 * It bypasses row-level security. A signed-in request that acts as its user
 * (DB_ACCESS_MODE=user, or a request moved to it) reaches the database through
 * requestDb, and asking for this handle inside one is refused: a forgotten
 * `db` argument would otherwise fall back to the key that row-level security
 * does not apply to, and nothing would show it.
 */
export function createServerSupabase(): Db {
  if (currentRequestContext() && requestsActAsUser()) {
    throw new Error(
      "The secret-key database client was requested inside a signed-in request that acts as its user; pass the request's client (requestDb) instead",
    );
  }
  return createDb();
}
