import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { requestsActAsUser } from "./requestAccessMode";
import { currentRequestContext } from "./requestContext";

/**
 * The server-side database handle every service function takes as its first
 * argument. One name for the whole backend: services and job handlers accept
 * a `Db`, route handlers obtain one from `createServerSupabase()` and pass it
 * down. Declaring the alias here (instead of a private
 * `type Db = ReturnType<typeof createServerSupabase>` in every file) keeps
 * the seam explicit and lets tests substitute a fake with a single cast.
 */
export type Db = SupabaseClient<any, "public", any>;

let cachedAdminClient:
  | {
      url: string;
      key: string;
      client: SupabaseClient<any, "public", any>;
    }
  | undefined;

/**
 * Server-side Supabase client using the service role key.
 * Bypasses RLS — only use in API routes after verifying the user.
 *
 * A signed-in request that acts as its user (DB_ACCESS_MODE=user, or a
 * request moved to it) reaches the database through requestDb, and asking
 * for this client inside one is refused: a
 * forgotten `db` argument would otherwise fall back to the key that row-level
 * security does not apply to, and nothing would show it.
 */
export function createServerSupabase(): Db {
  if (currentRequestContext() && requestsActAsUser()) {
    throw new Error(
      "The secret-key database client was requested inside a signed-in request that acts as its user; pass the request's client (requestDb) instead",
    );
  }
  const url = process.env.SUPABASE_URL || "";
  const key = process.env.SUPABASE_SECRET_KEY || "";
  if (!url || !key) {
    throw new Error("SUPABASE_URL and SUPABASE_SECRET_KEY must be set");
  }

  if (cachedAdminClient?.url === url && cachedAdminClient.key === key) {
    return cachedAdminClient.client;
  }

  const client = createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  cachedAdminClient = { url, key, client };
  return client;
}
