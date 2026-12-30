import { Request, Response, NextFunction } from "express";
import type { ParamsFlatDictionary } from "express-serve-static-core";
import { confirmedEmail } from "../lib/auth/confirmedEmail";
import { authDriver } from "../lib/auth/driver";
import { databaseDriver } from "../lib/db/driver";
import { createRequestAuth } from "../lib/auth/request";
import type { AuthUser, RequestAuth } from "../lib/auth/types";
import { createServerSupabase, type Db } from "../lib/supabase";
import { createUserDb } from "../lib/userDb";
import { syncProfileEmail } from "../lib/userLookup";
import { sendInternalError, sendUpstreamUnavailable } from "../lib/httpError";
import { CLEAR_SESSION_COOKIES, isSessionOver } from "../lib/sessionOver";
import { gateSecretRefused, tokenAcceptedByDatabase, tokenRefusedByDatabase } from "../lib/unregisteredSecrets";
import { authErrorShape, isAuthUpstreamFailure } from "../lib/authUpstream";
import { noteUpstreamReachable } from "../lib/upstreamOutage";
import { clearRequestAuthCookies } from "../lib/authSession";
import { reportSchemaOutOfDateOnce } from "../lib/schemaOutOfDate";
import { requestOriginIsTrusted } from "../lib/origins";
import { devLog, isDev } from "../lib/log";
import { AppError } from "../lib/appError";
import { runWithRequestContext } from "../lib/requestContext";
import { tokenLastingForRuns, type RefreshableSession } from "../lib/runAccessToken";
import { streamRunDeadlines } from "../lib/runtimeConfig";
import { requestsActAsUser, resolveRequestAccessMode } from "../lib/requestAccessMode";
import {
  reportError,
  requestRoutePattern,
  setCurrentUser,
} from "../lib/observability/sentry";

/**
 * Supabase could not say which assurance level the session has. That is an
 * outage or a misconfiguration on our side, not a sign-out, so it is reported
 * under its own kind (a warning: the user is asked to sign in again and can
 * recover) before the client gets the answer it always did.
 */
function reportMfaAssuranceFailure(req: Request, error: unknown): AppError {
  const failure = new AppError(
    "auth.mfa_assurance_failed",
    "MFA assurance level lookup failed",
    { cause: error },
  );
  reportError(failure, {
    level: "warning",
    tags: {
      component: "http",
      http_method: req.method,
      http_route: requestRoutePattern(req),
    },
  });
  return failure;
}

function summarizeMfaFactors(
  factors: Array<{
    factor_type?: string;
    status?: string;
  }> | null | undefined,
) {
  return (factors ?? []).map((factor) => ({
    type: factor.factor_type ?? "unknown",
    status: factor.status ?? "unknown",
  }));
}

function isLoginMfaBootstrapRoute(req: Request) {
  const path = req.originalUrl.split("?")[0];
  if (path === "/auth/session" || path.startsWith("/auth/mfa/")) {
    return true;
  }
  return (
    (req.method === "GET" || req.method === "POST") &&
    path === "/user/profile"
  );
}

// user_profiles.mfa_on_login missing (42703) means a deployment that has not
// run the migration yet. Enforcement cannot apply without the preference, so
// the request proceeds for compatibility — but it must not be silent. 42703
// is a schema-out-of-date code, so this goes through the same once-per-process
// gate as every other missing migration (lib/schemaOutOfDate.ts): one
// error-level schema_out_of_date event, then an hourly log reminder, and no
// second once-flag that could report the same missing column again.
//
// That is for deployments older than the preference. The built-in sign-in is
// newer, and its startup check requires the column (lib/auth/verify.ts): there
// a request that cannot learn whether a code is asked for is refused.
function reportLoginMfaColumnMissing(error: { code?: string }) {
  reportSchemaOutOfDateOnce(error, {
    key: "auth.login_mfa_preference",
    // requireAuth runs before any handler names the flow, so name it here:
    // without it the event reads as any other missing column, not as login
    // MFA silently not being enforced.
    tags: { component: "http", operation: "auth.login_mfa" },
    consequence: "login MFA enforcement is not active until the migration runs",
  });
}

async function enforceLoginMfaIfEnabled(
  req: Request,
  res: Response,
  db: Db,
  requestAuth: RequestAuth,
  token: string,
  // Already read (auth_session_state, user mode): skips the lookup.
  knownPreference?: boolean,
) {
  if (isLoginMfaBootstrapRoute(req)) return true;

  const { data, error } =
    knownPreference === undefined
      ? await db
          .from("user_profiles")
          .select("mfa_on_login")
          .eq("user_id", res.locals.userId)
          .maybeSingle()
      : { data: { mfa_on_login: knownPreference }, error: null };

  if (error) {
    devLog("[auth/mfa] login preference lookup failed", {
      method: req.method,
      path: req.originalUrl.split("?")[0],
      userId: res.locals.userId,
      error: error.message,
      code: error.code,
    });
    if (error.code === "42703" && authDriver() === "supabase") {
      reportLoginMfaColumnMissing(error);
      return true;
    }
    sendInternalError(
      res,
      new AppError("db.query_failed", "login MFA preference lookup failed", {
        cause: error,
      }),
    );
    return false;
  }

  const profile = data as { mfa_on_login?: boolean } | null;
  if (profile?.mfa_on_login !== true) return true;

  const { data: assurance, error: assuranceError } =
    await requestAuth.assuranceLevel(token);

  if (assuranceError) {
    devLog("[auth/mfa] login assurance lookup failed", {
      method: req.method,
      path: req.originalUrl.split("?")[0],
      userId: res.locals.userId,
      error: assuranceError.message,
    });
    console.error(
      "[auth/mfa] login assurance lookup failed",
      reportMfaAssuranceFailure(req, assuranceError),
    );
    res.status(401).json({
      code: "authentication_failed",
      detail: "Unable to verify authentication. Please sign in again.",
    });
    return false;
  }

  if (assurance.nextLevel === "aal2" && assurance.currentLevel !== "aal2") {
    devLog("[auth/mfa] login verification required", {
      method: req.method,
      path: req.originalUrl.split("?")[0],
      userId: res.locals.userId,
    });
    res.status(403).json({
      code: "mfa_verification_required",
      detail: "MFA verification required",
    });
    return false;
  }

  return true;
}

// The request gate's answer to a secret it does not know. Every signed-in
// request in user mode then fails while /health still answers, so it gets an
// error code of its own that names the fix.
function isGateRefusal(error: { code?: string; message: string }) {
  return (
    error.code === "42501" &&
    error.message === "direct access to the database API is not allowed"
  );
}

/** Whether the database itself verifies Supabase Auth's tokens: the direct driver, where requests act as their user. */
const verifiesSupabaseTokens = () => databaseDriver() === "postgres" && authDriver() === "supabase";

/** `create()`, or null once the response has answered that it is not configured. */
function configured<T>(res: Response, create: () => T): T | null {
  try {
    return create();
  } catch (error) {
    // Without the auth provider or the database no request can authenticate:
    // report the configuration failure once, with the route it refused.
    sendInternalError(
      res,
      new AppError("auth.supabase_unavailable", "Server auth is not configured", {
        cause: error,
      }),
    );
    return null;
  }
}

export async function requireAuth(
  req: Request<ParamsFlatDictionary>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const auth = req.headers.authorization ?? "";
  // With DB_ACCESS_MODE=user every request acts as its user and the process
  // may hold no secret key, so the secret-key handle is not asked for; the
  // request's token is then verified with the publishable key
  // (lib/auth/request.ts).
  const clients = configured(res, () => ({
    serviceDb: requestsActAsUser() ? null : createServerSupabase(),
    requestAuth: createRequestAuth(),
  }));
  if (!clients) return;
  const { serviceDb, requestAuth } = clients;

  let token = "";
  let user: AuthUser | null = null;
  // auth-js returns, rather than throws, the error behind a missing user.
  let lookupError: unknown = null;

  if (auth.startsWith("Bearer ")) {
    // Temporary compatibility path for older Word add-ins, load tests, and
    // API clients. Updated browser clients authenticate with HttpOnly cookies.
    token = auth.slice(7).trim();
    const result = await requestAuth.verifyToken(token);
    user = result.user;
    lookupError = result.error;
  } else {
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      !requestOriginIsTrusted(req.get("origin"))
    ) {
      res.status(403).json({
        code: "untrusted_origin",
        detail: "The request origin is not allowed.",
      });
      return;
    }

    try {
      const session = await requestAuth.verifyCookieSession(req, res);
      user = session.user;
      lookupError = session.error;
      if (user) {
        token = session.token;
        res.locals.authClient = session.client;
        res.locals.authSource = "cookie";
      }
    } catch (error) {
      sendInternalError(
        res,
        new AppError(
          "auth.session_lookup_failed",
          "cookie session initialization failed",
          { cause: error },
        ),
      );
      return;
    }
  }

  const failure = user ? null : authErrorShape(lookupError);
  if (failure) {
    if (isAuthUpstreamFailure(lookupError)) {
      // GoTrue could not be reached, so nobody could say whether the session
      // is valid. A 401 would sign the user out of a session that may be
      // fine; a 503 tells the client to wait and retry.
      // The handler that would name this request's flow never runs, so the
      // event is named after what failed: the session lookup.
      sendUpstreamUnavailable(
        res,
        new AppError("auth.supabase_unavailable", "session lookup could not reach GoTrue", {
          cause: lookupError,
        }),
        { operation: "auth.session" },
      );
      return;
    }
    const { name } = failure;
    const status = failure.status ?? 0;
    if (name === "AuthApiError" && status >= 400 && status < 500) {
      // GoTrue refused the session (a refresh token revoked or already used,
      // a JWT for a session that no longer exists): the visitor must sign in
      // again, which is a 401 the client already handles. Clear the dead
      // cookies so the next request does not present them again.
      if (!auth.startsWith("Bearer ")) clearRequestAuthCookies(req, res);
      res.status(401).json({ code: "session_expired", detail: "Invalid or expired session" });
      return;
    }
    if (status >= 500) {
      // GoTrue answered, with a failure of its own (a 500 from its database,
      // a malformed token response): our bug to fix, not a sign-out.
      sendInternalError(
        res,
        new AppError("auth.supabase_unavailable", "session lookup failed in GoTrue", {
          cause: lookupError,
        }),
      );
      return;
    }
  }
  // GoTrue answered: an outage reported earlier is over.
  if (user) noteUpstreamReachable();

  if (!user || !token) {
    res.status(401).json({ detail: "Invalid or expired session" });
    return;
  }

  // Decided once, here, and carried in the request context: everything the
  // request runs asks requestsActAsUser() and gets this answer.
  let actsAsUser: boolean;
  try {
    actsAsUser = (await resolveRequestAccessMode(user.id)) === "user";
  } catch (error) {
    sendInternalError(
      res,
      new AppError("auth.access_mode_failed", "the request's database access mode could not be decided", {
        cause: error,
      }),
    );
    return;
  }
  // The handle every query for this request goes through. In user mode it is
  // the user's own client (row-level security applies) and is published for
  // the handlers; in service mode it is the secret-key client and handlers
  // keep obtaining their own.
  let db: Db;
  if (actsAsUser) {
    // The run this request may start acts with this token until it ends.
    if (res.locals.authSource === "cookie" && res.locals.authClient) {
      token = await tokenLastingForRuns(
        res.locals.authClient as RefreshableSession,
        token,
        user.id,
        streamRunDeadlines().maxMs,
      );
    }
    try {
      db = createUserDb(token);
    } catch (error) {
      sendInternalError(
        res,
        new AppError("auth.supabase_unavailable", "User database access is not configured", {
          cause: error,
        }),
      );
      return;
    }
    res.locals.db = db;
    // For a statement the database refuses later because the session ended
    // (lib/sessionOver.ts): a bearer client keeps its own token.
    if (!auth.startsWith("Bearer ")) res.locals[CLEAR_SESSION_COOKIES] = () => clearRequestAuthCookies(req, res);
  } else {
    db = serviceDb as Db;
  }

  // In user mode one database function reports both sign-in rules and
  // copies the address into the profile. It is the only call the database's
  // request gate lets a session make before it has met those rules
  // (authz.check_request), so nothing else may precede it.
  let deletionProfile: { account_deletion_requested_at?: string | null } | null;
  let deletionError: { message: string; code?: string } | null;
  let loginMfaPreference: boolean | undefined;
  if (actsAsUser) {
    const state = await db.rpc("auth_session_state");
    const row = (Array.isArray(state.data) ? state.data[0] : state.data) as {
      account_deletion_requested_at?: string | null;
      mfa_on_login?: boolean;
    } | null;
    deletionProfile = row ?? null;
    deletionError = state.error;
    loginMfaPreference = row?.mfa_on_login === true;
  } else {
    ({ data: deletionProfile, error: deletionError } = await db
      .from("user_profiles")
      .select("account_deletion_requested_at")
      .eq("user_id", user.id)
      .maybeSingle());
  }
  if (deletionError) {
    if (actsAsUser && isGateRefusal(deletionError)) {
      // An install problem, not this request's: one issue for every route.
      sendInternalError(
        res,
        new AppError(
          "auth.gate_secret_rejected",
          "the database refused SUPABASE_GATE_SECRET: register it with `scripts/migrate.sh gate` (docs/deployment.md)",
          { cause: deletionError },
        ),
        503,
        { operation: "auth.gate", fingerprint: ["auth.gate_secret_rejected"], report: gateSecretRefused() },
      );
      return;
    }
    if (actsAsUser && isSessionOver(deletionError)) {
      // On the direct driver the same word is all a database says that
      // cannot verify Supabase Auth's tokens at all.
      if (verifiesSupabaseTokens()) tokenRefusedByDatabase();
      // The session ended between the lookup above and this one (signed out
      // in another tab, expired this second): the same answer as a moment
      // earlier would have had.
      if (!auth.startsWith("Bearer ")) clearRequestAuthCookies(req, res);
      res.status(401).json({ code: "session_expired", detail: "Invalid or expired session" });
      return;
    }
    sendInternalError(
      res,
      new AppError("db.query_failed", "account deletion state lookup failed", {
        cause: deletionError,
      }),
    );
    return;
  }
  if (actsAsUser && verifiesSupabaseTokens()) tokenAcceptedByDatabase();
  if (deletionProfile?.account_deletion_requested_at) {
    res.status(401).json({ code: "account_deletion_pending", detail: "This account is being deleted." });
    return;
  }

  res.locals.userId = user.id;
  // `userEmail` is an AUTHORIZATION input, not a display value: direct grants
  // (projects, chats, reviews, skills) and organization invitations are
  // all matched against it. An address the account has not proved it owns
  // must therefore match nothing — otherwise signing up as someone else's
  // address (before they do) inherits whatever was shared or extended to it.
  // Such a session still authenticates; it only stops matching email-keyed
  // grants until the address is confirmed.
  res.locals.userEmail = confirmedEmail(user) ?? "";
  res.locals.token = token;
  // Id only — enough for "how many users are affected", never the email.
  setCurrentUser(user.id);
  // The address is an authorization input, so a user may not write it: in
  // user mode auth_session_state above already copied it from auth.users.
  const syncError =
    actsAsUser
      ? null
      : await syncProfileEmail(db, user.id, user.email);
  if (syncError) {
    devLog("[auth/profile-email] sync failed", {
      method: req.method,
      path: req.originalUrl.split("?")[0],
      userId: user.id,
      error: syncError.message,
    });
  }
  if (
    !(await enforceLoginMfaIfEnabled(req, res, db, requestAuth, token, loginMfaPreference))
  ) {
    return;
  }
  // The rest of the request runs with the user's token in context, so that
  // storage calls reach the storage broker as this user (lib/requestContext).
  runWithRequestContext({ accessToken: token, actsAsUser }, () => next());
}

export async function requireMfaIfEnrolled(
  req: Request<ParamsFlatDictionary>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const token = typeof res.locals.token === "string" ? res.locals.token : "";
  if (!token) {
    devLog("[auth/mfa] missing auth session", {
      method: req.method,
      path: req.originalUrl.split("?")[0],
    });
    res.status(401).json({ detail: "Missing auth session" });
    return;
  }

  const requestAuth = configured(res, createRequestAuth);
  if (!requestAuth) return;
  const { data, error } = await requestAuth.assuranceLevel(token);

  if (error) {
    devLog("[auth/mfa] assurance lookup failed", {
      method: req.method,
      path: req.originalUrl.split("?")[0],
      userId: res.locals.userId,
      error: error.message,
    });
    console.error(
      "[auth/mfa] assurance lookup failed",
      reportMfaAssuranceFailure(req, error),
    );
    res.status(401).json({
      code: "authentication_failed",
      detail: "Unable to verify authentication. Please sign in again.",
    });
    return;
  }

  devLog("[auth/mfa] assurance level", {
    method: req.method,
    path: req.originalUrl.split("?")[0],
    userId: res.locals.userId,
    currentLevel: data.currentLevel,
    nextLevel: data.nextLevel,
    required: data.nextLevel === "aal2" && data.currentLevel !== "aal2",
  });

  if (isDev) {
    const { user, error: userError } = await requestAuth.verifyToken(token);
    devLog("[auth/mfa] user factors", {
      method: req.method,
      path: req.originalUrl.split("?")[0],
      userId: res.locals.userId,
      factorCount: user?.factors?.length ?? 0,
      factors: summarizeMfaFactors(user?.factors),
      error: userError?.message ?? null,
    });
  }

  if (data.nextLevel === "aal2" && data.currentLevel !== "aal2") {
    devLog("[auth/mfa] verification required", {
      method: req.method,
      path: req.originalUrl.split("?")[0],
      userId: res.locals.userId,
    });
    res.status(403).json({
      code: "mfa_verification_required",
      detail: "MFA verification required",
    });
    return;
  }

  next();
}
