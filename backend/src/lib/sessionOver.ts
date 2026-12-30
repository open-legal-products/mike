import type { Response } from "express";

/** What a client is told when its session is over: it signs in again. */
export const SESSION_EXPIRED_BODY = { code: "session_expired", detail: "Invalid or expired session" } as const;

/**
 * The database's own word that the session a request came with is not there
 * (authz.begin_request, authz.owed_sign_in_rule): ended, signed out, or past
 * its end, however long the token itself has left.
 */
export function isSessionOver(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return code === "42501" && message === "session_not_found";
}

/** The same, anywhere in what an error was caused by. */
export function causedBySessionOver(error: unknown): boolean {
  for (let depth = 0, at = error; depth < 6 && at && typeof at === "object"; depth += 1) {
    if (isSessionOver(at)) return true;
    at = (at as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Whether this request acts as its user, so that the database, and not only
 * the sign-in, decides whether its session still stands. requireAuth sets the
 * handle only then.
 */
export function databaseJudgesSession(res: Response): boolean {
  return res.locals?.db !== undefined;
}

/**
 * res.locals key under which requireAuth leaves the way to drop a cookie
 * session's cookies. Left there, not imported: the worker loads this file's
 * callers and must not load session code (roleSecrets.contract.test.ts).
 */
export const CLEAR_SESSION_COOKIES = "clearSessionCookies";

/** 401 `session_expired`, and the dead cookies go, as requireAuth answers a session that had ended before it looked. */
export function sendSessionExpired(res: Response): Response {
  const clear = res.locals?.[CLEAR_SESSION_COOKIES];
  if (typeof clear === "function") clear();
  return res.status(401).json(SESSION_EXPIRED_BODY);
}
