import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { databaseIdentity } from "./auth/credential";
import { createUserDirectDb } from "./db/userLogin";
import { databaseDriver } from "./db/driver";
import { createServerSupabase, type Db } from "./supabase";
import { supabaseSessionConfiguration } from "./runtimeConfig";
import { GATE_SECRET_MIN_LENGTH, dbAccessMode } from "./dbAccessMode";
import { GATE_HEADER } from "./dbAccessMode";

export { dbAccessMode, type DbAccessMode } from "./dbAccessMode";

/** The header authz.check_request() looks for on a signed-in user's request. */
export { GATE_HEADER };

/**
 * The secret that proves a database request came through this backend. Its
 * SHA-256 is registered in the database (authz.register_gate_key); the value
 * itself never leaves the backend. Holding it does not bypass a policy: it
 * only lets a signed-in user's own token reach the data API.
 */
export function gateSecret(env: NodeJS.ProcessEnv = process.env): string {
  const secret = env.SUPABASE_GATE_SECRET?.trim() ?? "";
  if (secret.length < GATE_SECRET_MIN_LENGTH) {
    throw new Error(
      `SUPABASE_GATE_SECRET must contain at least ${GATE_SECRET_MIN_LENGTH} characters when DB_ACCESS_MODE=user`,
    );
  }
  return secret;
}

function userConfiguration() {
  const { url, key } = supabaseSessionConfiguration();
  if (!url || !key) {
    throw new Error(
      "SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY (or SUPABASE_ANON_KEY) must be set",
    );
  }
  return { url, key };
}

/**
 * A database client that acts as one signed-in user for one request.
 *
 * Built from the publishable key and the user's access token, so everything
 * it does is subject to row-level security. It cannot reach `auth.*`: the
 * `accessToken` option disables the client's own session handling.
 */
export function createUserSupabase(token: string): Db {
  if (!token) throw new Error("createUserSupabase requires an access token");
  const { url, key } = userConfiguration();
  // supabase-js has the shape of `Db`; see lib/db/supabase.ts for the cast.
  return createClient(url, key, {
    accessToken: async () => token,
    global: { headers: { [GATE_HEADER]: gateSecret() } },
  }) as unknown as Db;
}

/**
 * The database handle of one signed-in user's request, whichever driver the
 * deployment uses. Either way the database is given the user's own token and
 * decides by it; this process has no credential that reads another user's
 * rows on the path a request takes.
 *
 * On the direct driver the token goes to authz.begin_request with every
 * statement (lib/db/postgres/pool.ts), in the form lib/auth/credential.ts
 * gives it.
 */
export function createUserDb(token: string): Db {
  if (databaseDriver() !== "postgres") return createUserSupabase(token);
  if (!token) throw new Error("createUserDb requires an access token");
  return createUserDirectDb(databaseIdentity(token));
}

let cachedAuthClient:
  | { url: string; key: string; client: SupabaseClient }
  | undefined;

/**
 * A client for verifying tokens (`auth.getUser(token)`, the MFA assurance
 * level) with the publishable key. It holds no session and is never used for
 * table access.
 */
export function createTokenVerifier(): SupabaseClient {
  const { url, key } = userConfiguration();
  if (cachedAuthClient?.url === url && cachedAuthClient.key === key) {
    return cachedAuthClient.client;
  }
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  cachedAuthClient = { url, key, client };
  return client;
}

/**
 * The database handle for the request in hand. In `user` mode it is the
 * signed-in user's own client, placed on `res.locals.db` by requireAuth; in
 * `service` mode it is the secret-key client, as before.
 *
 * A handler that has not passed through requireAuth has no user to act as. In
 * `user` mode that is an error rather than a silent fall back to the secret
 * key, which the process does not hold.
 */
export function requestDb(res: { locals: Record<string, unknown> }): Db {
  const db = res.locals.db as Db | undefined;
  if (db) return db;
  if (dbAccessMode() === "user") {
    throw new Error(
      "No user database client on this request: the route is not behind requireAuth",
    );
  }
  return createServerSupabase();
}
