import { supabaseServiceClient } from "../supabaseServiceClient";
import { builtinAdminAuth } from "./builtin/admin";
import { authDriver } from "./driver";
import type { AdminAuth } from "./types";

/**
 * Account administration: GoTrue's admin API, reached with the service-role
 * key, or the built-in driver. Throws when it is not configured. Kept apart
 * from `./request` because the worker uses this and must not load session code
 * or the keys it reads (roleSecrets.contract.test.ts).
 */
export function createAdminAuth(): AdminAuth {
  return authDriver() === "builtin" ? builtinAdminAuth() : supabaseServiceClient().auth.admin;
}
