import type { Response } from "express";
import { isSessionNotFound } from "./databaseRefusals";

export const SESSION_EXPIRED_BODY = { code: "session_expired", detail: "Invalid or expired session" } as const;

/** The database's word that the session is not there, however long the token itself has left. */
export const isSessionOver = isSessionNotFound;

/** The same, anywhere in what an error was caused by. */
export function causedBySessionOver(error: unknown): boolean {
  for (let depth = 0, at = error; depth < 6 && at && typeof at === "object"; depth += 1) {
    if (isSessionOver(at)) return true;
    at = (at as { cause?: unknown }).cause;
  }
  return false;
}

/** requireAuth sets the handle only where the request acts as its user. */
export function databaseJudgesSession(res: Response): boolean {
  return res.locals?.db !== undefined;
}

/** Left in res.locals, not imported: the worker loads this file's callers and must not load session code. */
export const CLEAR_SESSION_COOKIES = "clearSessionCookies";

export function sendSessionExpired(res: Response): Response {
  const clear = res.locals?.[CLEAR_SESSION_COOKIES];
  if (typeof clear === "function") clear();
  return res.status(401).json(SESSION_EXPIRED_BODY);
}
