import { supabaseServiceClient } from "../supabaseServiceClient";
import type { AdminAuth } from "./types";

/**
 * Account administration: GoTrue's admin API, reached with the service-role
 * key. Throws when GoTrue is not configured. Kept apart from `./request`
 * because the worker uses this and must not load session code or the keys it
 * reads (roleSecrets.contract.test.ts).
 */
export function createAdminAuth(): AdminAuth {
  return supabaseServiceClient().auth.admin;
}
