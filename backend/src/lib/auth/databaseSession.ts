import type { Request, Response } from "express";
import { readSessionCookie } from "../authSession";
import { createUserDirectDb } from "../db/userLogin";
import { authSessionMaxMs } from "../runtimeConfig";
import { answer, BuiltinAuthError, secondFactorRequired, sessionOver, storeFailure } from "./builtin/errors";
import type { AssuranceAnswer, AuthUser, RequestAuth } from "./types";

/**
 * Whose request this is, asked of the database, for an API beside which
 * sign-in runs as a process of its own (./driver.ts, signInUrl). This process
 * then has neither the login that reads sessions nor the secret they are
 * sealed with. It hands the database the token it was sent, on the login that
 * acts only as a user, and is told whose session that is: nothing here can
 * name anybody whose token it was not given.
 */
type Found = {
  user_id: string;
  email: string;
  email_confirmed: boolean;
  aal: string;
  /** Null without an authenticator; false for one whose first code was never given. */
  second_factor: boolean | null;
};

/** What the sign-in issues. Anything else is not worth asking the database about. */
const TOKEN = /^[A-Za-z0-9]{32}$/;
/** Raised by authz.begin_request while the owner has not registered the secret. */
const NOT_REGISTERED = "session_secret_not_registered";
const notRegistered = (cause: unknown) => new BuiltinAuthError(
  "The database cannot verify sessions: AUTH_SESSION_SECRET is not registered there. Run backend/scripts/migrate.sh session-secret as the database's owner",
  500, undefined, { cause },
);

type Refusal = { code?: string; message?: string };

async function found(token: string): Promise<Found> {
  if (!TOKEN.test(token)) throw sessionOver();
  const { data, error, status } = await createUserDirectDb({ scheme: "session", credential: token })
    .rpc("auth_session_identity", { p_max_seconds: Math.floor(authSessionMaxMs() / 1000) });
  if (error) {
    const refusal = error as Refusal;
    if (refusal.message === NOT_REGISTERED) throw notRegistered(error);
    // The database knows no such session, or it has just ended.
    if (refusal.code === "42501") throw sessionOver();
    throw storeFailure(error, status);
  }
  const row = (Array.isArray(data) ? data[0] : data) as Found | null | undefined;
  // No row: older than a session may get, and ended for it.
  if (!row) throw sessionOver();
  return row;
}

const userOf = (row: Found): AuthUser => ({
  id: row.user_id,
  email: row.email,
  // Only whether there is one is asked of it.
  email_confirmed_at: row.email_confirmed ? new Date(0).toISOString() : null,
  factors: row.second_factor === null ? [] : [{ factor_type: "totp", status: row.second_factor ? "verified" : "unverified" }],
});

const levels = ({ aal, second_factor }: Found) => {
  const currentLevel = aal === "aal2" ? "aal2" : "aal1";
  return { currentLevel, nextLevel: second_factor ? "aal2" : currentLevel };
};

async function endSessions(token: string): Promise<void> {
  const { error, status } = await createUserDirectDb({ scheme: "session", credential: token }).rpc("auth_end_own_sessions");
  if (!error) return;
  const refusal = error as Refusal;
  if (refusal.message === "insufficient_aal") throw secondFactorRequired();
  if (refusal.code === "42501") throw sessionOver();
  throw storeFailure(error, status);
}

export function databaseRequestAuth(): RequestAuth {
  return {
    async verifyToken(token) {
      const { data, error } = await answer(() => found(token));
      return { user: data && userOf(data), error };
    },
    async verifyCookieSession(req: Request, _res: Response) {
      const token = readSessionCookie(req)?.value ?? "";
      if (!token) return { user: null, token, error: null, client: null };
      const { data, error } = await answer(() => found(token));
      return { user: data && userOf(data), token: data ? token : "", error, client: null };
    },
    assuranceLevel: (token): Promise<AssuranceAnswer> => answer(async () => levels(await found(token))),
    endSessions: async (token) => ({ error: (await answer(() => endSessions(token))).error }),
  };
}

/**
 * Boot check that the database can verify a session at all: a token nobody
 * holds is refused as no session, not for want of the secret.
 */
export async function verifySessionLookup(): Promise<void> {
  const { error } = await answer(() => found("0".repeat(32)));
  if (error && error.status !== 403) {
    throw Object.assign(new Error(error.message, { cause: error.cause }), {
      code: "configuration_invalid",
      configurationFields: ["SIGN_IN_URL"],
    });
  }
}
