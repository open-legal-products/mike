import { databaseDriver } from "../db/driver";
import type { Identity } from "../db/postgres";
import { sealedToken } from "./builtin/betterAuth";
import { authDriver } from "./driver";

/**
 * What the database is handed to learn whose request this is, where the data
 * is reached directly: a Supabase Auth access token as it is, and a session of
 * the built-in sign-in in the form its sessions table keeps, which is what the
 * database can look up (authz.begin_request).
 */
export function databaseIdentity(token: string): Identity {
  return authDriver() === "builtin"
    ? { scheme: "session", credential: sealedToken(token) }
    : { scheme: "jwt", credential: token };
}

/**
 * The same, as the one string the storage broker is sent
 * (lib/storageBroker/userClient.ts tells the two kinds apart). Through the
 * data API it is the access token, as PostgREST wants it. The sealed form of a
 * session is of no use against this API, so the broker is handed less than
 * the user's own token.
 */
export function brokerCredential(token: string): string {
  return databaseDriver() === "postgres" ? databaseIdentity(token).credential : token;
}
