import type { Request, Response } from "express";

/**
 * Who is asking, kept apart from the data handle (`lib/db/`): a deployment's
 * database need not be the thing that verifies its sessions.
 *
 * Every interface here answers a refusal as `error` and rejects only when the
 * provider throws, as GoTrue's client does. `lib/authUpstream.ts` tells an
 * unreachable provider from a refused session by the error's own fields, so
 * drivers pass the provider's error on untouched, or shape their own like it.
 */
export interface AuthFailure {
  message: string;
  /** HTTP status and GoTrue's error code, where the provider gave them. */
  status?: number;
  code?: string;
}

export interface AuthFactor {
  factor_type: string;
  status: string;
}

export interface AuthUser {
  id: string;
  email?: string;
  /** Absent until the account proves it owns `email`. */
  email_confirmed_at?: string | null;
  factors?: AuthFactor[];
}

export interface VerifiedToken {
  user: AuthUser | null;
  error: AuthFailure | null;
}

export interface VerifiedCookieSession extends VerifiedToken {
  /** The access token the user was verified with; empty when there is none. */
  token: string;
  /** This request's session, for the auth routes only ({@link SessionClient}). */
  client: unknown;
}

export type AssuranceAnswer =
  | { data: { currentLevel: string | null; nextLevel: string | null }; error: null }
  | { data: null; error: AuthFailure };

/** What the request middleware needs to authenticate a caller. */
export interface RequestAuth {
  verifyToken(token: string): Promise<VerifiedToken>;
  /**
   * Read the cookie session once and verify that exact token: the cookie is
   * client-written, and a second read may refresh into another account's
   * session. May set refreshed cookies on `res`.
   */
  verifyCookieSession(req: Request, res: Response): Promise<VerifiedCookieSession>;
  /** The MFA level the session has, and the one its enrolled factors call for. */
  assuranceLevel(token: string): Promise<AssuranceAnswer>;
  /** End every session of the account `token` belongs to. */
  endSessions(token: string): Promise<{ error: AuthFailure | null }>;
}

/**
 * Where the login that deletes accounts is one the data handle's cannot act as,
 * a job in the data handle's own table is not enough to have it done: the
 * request is recorded out of that login's reach, and the worker checks it.
 */
export interface DeletionRequests {
  /** Queue the account's deletion (`request_account_deletion`) and record that it was asked for. Answers as `db.rpc` does. */
  record(userId: string): PromiseLike<{ data: unknown; error: { code?: string; message: string } | null }>;
  /**
   * Null unless this job is that account's own request, and else the address it
   * has confirmed: null for none, and once the account is gone, because the
   * address may be another's by then. Rejects when nobody could say.
   */
  verify(request: { userId: string; jobId: string }): Promise<{ email: string | null } | null>;
}

/**
 * Operator rights over accounts. Callers authorize the action first. The
 * built-in driver creates the first account only, and lists no more than one:
 * first-run setup asks for no more (modules/auth).
 */
export interface AdminAuth {
  /** Absent where the data handle's credential could delete an account as well. */
  deletionRequests?: DeletionRequests;
  createUser(account: { email: string; password: string; email_confirm: true }): Promise<{ error: AuthFailure | null }>;
  listUsers(page: { page: number; perPage: number }): Promise<{ data: { users: AuthUser[] }; error: AuthFailure | null }>;
  getUserById(userId: string): Promise<{ data: { user: AuthUser | null }; error: AuthFailure | null }>;
  deleteUser(userId: string): Promise<{ error: AuthFailure | null }>;
}

/** An account as its own owner sees it. */
export interface SessionUser extends AuthUser {
  /** The address waiting for confirmation, where addresses can be changed. */
  new_email?: string | null;
  app_metadata?: { provider?: string };
  /** The built-in driver's alone: whether there is a password to ask for. */
  password_set?: boolean;
  user_metadata?: Record<string, unknown>;
}

export interface SessionTokens {
  access_token: string;
  refresh_token: string;
}

type Refusal = { data: null; error: AuthFailure };
type Provided<T> = { data: T; error: null } | Refusal;
type MaybeUser = { data: { user: SessionUser | null }; error: AuthFailure | null };
type MaybeSession = { data: { user: SessionUser | null; session: SessionTokens | null }; error: AuthFailure | null };
type MaybeRedirect = { data: { url: string | null } | null; error: AuthFailure | null };

/**
 * One request's own session: sign-in, password, authenticators and sign-out.
 * The names and shapes are those of supabase-js's `auth`, which is the first
 * driver, narrowed to what modules/auth uses. A driver that cannot do one of
 * these refuses it with an error; `modules/auth` does not offer it either.
 */
export interface SessionAuth {
  getUser(): Promise<MaybeUser>;
  signInWithPassword(credentials: { email: string; password: string }): Promise<MaybeSession>;
  signOut(options: { scope: "global" | "local" }): Promise<{ error: AuthFailure | null }>;
  updateUser(
    // `currentPassword`: the built-in driver's alone, which changes neither without it.
    changes: { email?: string; password?: string; currentPassword?: string; data?: { password_pending: false } },
    options?: { emailRedirectTo?: string },
  ): Promise<MaybeUser>;

  signUp(account: {
    email: string;
    password: string;
    options: { emailRedirectTo: string; data: { password_pending: true } };
  }): Promise<MaybeSession>;
  signInWithOAuth(request: {
    provider: "google";
    options: { redirectTo: string; skipBrowserRedirect: true };
  }): Promise<{ data: { url: string | null }; error: AuthFailure | null }>;
  signInWithSSO(request: {
    domain: string;
    options: { redirectTo: string; skipBrowserRedirect: true };
  }): Promise<MaybeRedirect>;
  exchangeCodeForSession(code: string): Promise<MaybeSession>;
  setSession(tokens: SessionTokens): Promise<MaybeSession>;
  resetPasswordForEmail(email: string, options: { redirectTo: string }): Promise<{ error: AuthFailure | null }>;
  /**
   * What the links a driver mails itself are for, by the token in them; each
   * works once. Absent where Supabase Auth mails them: those come back as a
   * `code` for exchangeCodeForSession.
   */
  mailed?: {
    completeSignUp(chosen: { token: string; password: string }): Promise<MaybeSession>;
    resetPassword(chosen: { token: string; password: string }): Promise<{ error: AuthFailure | null }>;
    /** Only in a session of the account that asked for the change. */
    confirmEmailChange(token: string): Promise<MaybeUser>;
  };

  mfa: {
    listFactors(): Promise<Provided<{ all: AuthFactor[]; totp: AuthFactor[] }>>;
    getAuthenticatorAssuranceLevel(): Promise<Provided<{ currentLevel: string | null; nextLevel: string | null }>>;
    // `currentPassword`: as in updateUser.
    enroll(factor: { factorType: "totp"; friendlyName: string; currentPassword?: string }): Promise<
      Provided<{ id: string; totp: { qr_code: string; secret: string; uri: string } }>
    >;
    challenge(factor: { factorId: string }): Promise<Provided<{ id: string; expires_at: number }>>;
    verify(attempt: { factorId: string; challengeId: string; code: string }): Promise<Provided<{ user: SessionUser }>>;
    challengeAndVerify(attempt: { factorId: string; code: string }): Promise<Provided<{ user: SessionUser }>>;
    unenroll(factor: { factorId: string }): Promise<Provided<{ id: string }>>;
  };
}

export type SessionClient = { auth: SessionAuth };
