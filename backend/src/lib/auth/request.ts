import { createRequestSupabase } from "../authSession";
import { supabaseServiceClient } from "../supabaseServiceClient";
import { builtinRequestAuth } from "./builtin/session";
import { authDriver } from "./driver";
import type { RequestAuth } from "./types";

/** Request auth from the driver `AUTH_DRIVER` names. Throws when it is not configured. */
export function createRequestAuth(): RequestAuth {
  return authDriver() === "builtin" ? builtinRequestAuth() : gotrueRequestAuth();
}

function gotrueRequestAuth(): RequestAuth {
  const { auth } = supabaseServiceClient();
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
