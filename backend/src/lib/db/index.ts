import { createSupabaseDb } from "./supabase";
import type { Db } from "./types";

export type { Db } from "./types";

/**
 * The data handle for this deployment. It bypasses RLS: use it only after the
 * caller has been authorized.
 */
export function createDb(): Db {
  return createSupabaseDb();
}
