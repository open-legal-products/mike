import { createRequestSupabase } from "../authSession";
import { requestsActAsUser } from "../requestAccessMode";
import { supabaseServiceClient } from "../supabaseServiceClient";
import { createTokenVerifier } from "../userDb";
import { builtinRequestAuth } from "./builtin/session";
import { databaseRequestAuth } from "./databaseSession";
import { authDriver, signInUrl } from "./driver";
import type { RequestAuth } from "./types";

/** Request auth from the driver `AUTH_DRIVER` names. Throws when it is not configured. */
export function createRequestAuth(): RequestAuth {
  if (authDriver() !== "builtin") return gotrueRequestAuth();
  // Beside a sign-in process this one holds nothing to read a session with,
  // and the database says whose it is.
  return signInUrl() ? databaseRequestAuth() : builtinRequestAuth();
}

function gotrueRequestAuth(): RequestAuth {
  // Where requests act as their user (DB_ACCESS_MODE=user) a token is verified
  // with the publishable key: the process may hold no service-role key.
  const { auth } = requestsActAsUser() ? createTokenVerifier() : supabaseServiceClient();
  return {
    async verifyToken(token) {
      const { data, error } = await auth.getUser(token);
      return { user: data.user, error };
    },
    async verifyCookieSession(req, res) {
      const client = createRequestSupabase(req, res);
      const session = await client.auth.getSession();
      const token = session.data.session?.access_token ?? "";
      if (!token) return { user: null, token, error: session.error, client };
      const { data, error } = await client.auth.getUser(token);
      return { user: data.user, token, error, client };
    },
    assuranceLevel: (token) => auth.mfa.getAuthenticatorAssuranceLevel(token),
    endSessions: (token) => auth.admin.signOut(token, "global"),
  };
}
