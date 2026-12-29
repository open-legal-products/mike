import { supabaseServiceClient } from "../supabaseServiceClient";
import type { Db } from "./types";

/**
 * Data access through PostgREST. supabase-js already has the shape of `Db`,
 * but comparing its recursive builder generics with it exceeds the checker's
 * instantiation depth, hence the cast. `__tests__/db.test.ts` checks the
 * builder against `DbTable` and `DbQuery` method by method instead.
 */
export function createSupabaseDb(): Db {
  return supabaseServiceClient() as unknown as Db;
}
