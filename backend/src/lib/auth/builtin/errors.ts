import { statementFailure, Unreachable } from "../../db/postgres/errors";

/**
 * Refusals in the shape auth-js gives GoTrue's, which the middleware
 * (`lib/authUpstream.ts`) and the auth routes (`auth.messages.ts`) read by
 * field: `__isAuthError`, `name`, `status` and `code`. The codes are GoTrue's.
 * As there, an outage (503) goes by another name than an answer.
 */
export class BuiltinAuthError extends Error {
  readonly __isAuthError = true;
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    if (status === 503) this.name = "AuthRetryableFetchError";
    else this.name = "AuthApiError";
  }
}

/** The request is refused; the caller can do something about it. */
export function refused(status: 400 | 401 | 403 | 404 | 409 | 422 | 429, code: string, message: string): BuiltinAuthError {
  return new BuiltinAuthError(message, status, code);
}

export const sessionOver = () => refused(403, "session_not_found", "The session does not exist or has ended");
export const secondFactorRequired = () => refused(403, "insufficient_aal", "This needs a session verified with an authenticator");

/**
 * The database did not answer, or answered with a fault. Nobody could say
 * whether the session is good, so this must not read as a refusal: a 503 is
 * an outage to wait out, a 500 is ours to fix.
 */
export function storeFailure(error: unknown, status: number): BuiltinAuthError {
  return status === 503 || status === 504
    ? new BuiltinAuthError("The auth database could not be reached", 503, undefined, { cause: error })
    : new BuiltinAuthError("The auth database refused a statement", 500, undefined, { cause: error });
}

/** Resolve with what a database function returned, or fail as an outage or a fault. */
export async function result<T>(call: PromiseLike<{ data: T; error: null } | { data: null; error: unknown; status: number }>): Promise<T> {
  const response = await call;
  if (response.error) throw storeFailure(response.error, (response as { status: number }).status);
  return response.data as T;
}

/** Better Auth's refusals, as GoTrue says them. */
const REFUSALS: Record<string, () => BuiltinAuthError> = {
  INVALID_EMAIL_OR_PASSWORD: () => refused(400, "invalid_credentials", "Invalid login credentials"),
  INVALID_PASSWORD: () => refused(400, "invalid_credentials", "Invalid login credentials"),
  INVALID_EMAIL: () => refused(400, "email_address_invalid", "The email address is not valid"),
  // Only whoever knows the password is told. No link is mailed: an account with
  // a password is somebody's, who may not be who reads that mailbox.
  EMAIL_NOT_VERIFIED: () => refused(403, "account_not_confirmed", "The operator has not confirmed the email address"),
  INVALID_CODE: () => refused(422, "mfa_verification_failed", "Invalid TOTP code"),
  TOTP_NOT_ENABLED: () => refused(404, "mfa_factor_not_found", "No such authenticator"),
  TOTP_ALREADY_ENABLED: () => refused(422, "too_many_enrolled_mfa_factors", "The account has an authenticator"),
  INVALID_TOKEN: () => refused(403, "otp_expired", "The link is invalid or has expired"),
  PASSWORD_TOO_SHORT: () => refused(422, "password_too_short", "The password is too short"),
  PASSWORD_TOO_LONG: () => refused(422, "password_too_long", "The password is too long"),
  UNAUTHORIZED: sessionOver,
};

/** What the database says when a change is not to be made (the triggers and constraints of builtin-auth.sql). */
const DATABASE_REFUSALS: Record<string, () => BuiltinAuthError> = {
  "23505": () => refused(422, "email_exists", "Another account has this address"),
  // It asked to be deleted, or was meanwhile.
  "55006": sessionOver,
  "23503": sessionOver,
};

/**
 * What went wrong in Better Auth: a refusal of its own, which it gives a code, or
 * the database's failure, which it passes on or wraps in an error of its own.
 */
export function libraryFailure(error: unknown): BuiltinAuthError {
  if (error instanceof BuiltinAuthError) return error;
  let status = 500;
  for (let cause: unknown = error, depth = 0; cause && depth < 5; cause = (cause as { cause?: unknown }).cause, depth += 1) {
    const { code } = cause as { code?: unknown };
    const { code: said } = (cause as { body?: { code?: unknown } }).body ?? {};
    if (typeof said === "string" && Object.hasOwn(REFUSALS, said)) return REFUSALS[said]();
    if (typeof code === "string" && Object.hasOwn(DATABASE_REFUSALS, code)) return DATABASE_REFUSALS[code]();
    if (statementFailure(cause) instanceof Unreachable || cause instanceof Unreachable) status = 503;
  }
  return storeFailure(error, status);
}

export type Answer<T> = { data: T; error: null } | { data: null; error: BuiltinAuthError };

/** Run a step and return its refusal, as auth-js does; anything else is a bug and is thrown. */
export async function answer<T>(work: () => Promise<T>): Promise<Answer<T>> {
  try {
    return { data: await work(), error: null };
  } catch (error) {
    if (error instanceof BuiltinAuthError) return { data: null, error };
    throw error;
  }
}
