import { createDb, type Db } from "./db";

export type { Db };

/**
 * The server-side database handle. Route handlers obtain it here and pass it
 * down; services and job handlers take a `Db` as their first argument.
 *
 * The name predates the driver seam in `lib/db/`, which decides what actually
 * backs the handle, and is kept so that its call sites did not have to move.
 */
export function createServerSupabase(): Db {
  return createDb();
}
