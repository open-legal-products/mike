import { requestsActAsUser } from "../requestAccessMode";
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

/**
 * Account administration for a signed-in request. One that acts as its user
 * (DB_ACCESS_MODE=user) does that work through database functions or leaves it
 * to the worker, and its process may hold no service-role key to build this
 * with: there every method refuses when it is called, not when this is made.
 */
export function createRequestAdminAuth(): AdminAuth {
  if (!requestsActAsUser()) return createAdminAuth();
  const refuse = async (): Promise<never> => {
    throw new Error("Account administration is not available to a request that acts as its user");
  };
  return { createUser: refuse, listUsers: refuse, getUserById: refuse, deleteUser: refuse };
}
