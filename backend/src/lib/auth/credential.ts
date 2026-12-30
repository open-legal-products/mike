import type { Identity } from "../db/postgres";
import { authDriver } from "./driver";

/**
 * What the database is handed to learn whose request this is, where the data
 * is reached directly: the caller's own token, as it came. A Supabase Auth
 * access token the database verifies; a session of the built-in sign-in it
 * seals and looks up (authz.begin_request). So this process needs no secret
 * to say who is asking, and cannot say it for anybody whose token it was not
 * given.
 */
export function databaseIdentity(token: string): Identity {
  return { scheme: authDriver() === "builtin" ? "session" : "jwt", credential: token };
}
