import { createClient, type SupabaseClient } from "@supabase/supabase-js";

let cached: { url: string; key: string; client: SupabaseClient<any, "public", any> } | undefined;

/**
 * The supabase-js client holding the service-role key, which bypasses RLS.
 * One per process and configuration, shared by what is built on it:
 * `lib/db/supabase.ts` (data) and `lib/auth/` (auth). Nothing else may import
 * it (architecture.test.ts), so no caller can reach one through the other.
 */
export function supabaseServiceClient(): SupabaseClient<any, "public", any> {
  const url = process.env.SUPABASE_URL || "";
  const key = process.env.SUPABASE_SECRET_KEY || "";
  if (!url || !key) {
    throw new Error("SUPABASE_URL and SUPABASE_SECRET_KEY must be set");
  }

  if (cached?.url === url && cached.key === key) return cached.client;

  const client = createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  cached = { url, key, client };
  return client;
}
