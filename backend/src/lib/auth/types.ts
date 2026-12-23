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

/** Operator rights over accounts. Callers authorize the action first. */
export interface AdminAuth {
  createUser(account: { email: string; password: string; email_confirm: true }): Promise<{ error: AuthFailure | null }>;
  listUsers(page: { page: number; perPage: number }): Promise<{ data: { users: AuthUser[] }; error: AuthFailure | null }>;
  getUserById(userId: string): Promise<{ data: { user: AuthUser | null }; error: AuthFailure | null }>;
  deleteUser(userId: string): Promise<{ error: AuthFailure | null }>;
}

/** An account as its own owner sees it. */
export interface SessionUser extends AuthUser {
  /** The address waiting for confirmation. */
  new_email?: string;
  app_metadata?: { provider?: string };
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
 * The names and shapes are those of supabase-js's `auth`, narrowed to what
 * modules/auth uses.
 */
export interface SessionAuth {
  getUser(): Promise<MaybeUser>;
  signInWithPassword(credentials: { email: string; password: string }): Promise<MaybeSession>;
  signOut(options: { scope: "global" | "local" }): Promise<{ error: AuthFailure | null }>;
  updateUser(
    changes: { email?: string; password?: string; data?: { password_pending: false } },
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

  mfa: {
    listFactors(): Promise<Provided<{ all: AuthFactor[]; totp: AuthFactor[] }>>;
    getAuthenticatorAssuranceLevel(): Promise<Provided<{ currentLevel: string | null; nextLevel: string | null }>>;
    enroll(factor: { factorType: "totp"; friendlyName: string }): Promise<
      Provided<{ id: string; totp: { qr_code: string; secret: string; uri: string } }>
    >;
    challenge(factor: { factorId: string }): Promise<Provided<{ id: string; expires_at: number }>>;
    verify(attempt: { factorId: string; challengeId: string; code: string }): Promise<Provided<{ user: SessionUser }>>;
    challengeAndVerify(attempt: { factorId: string; code: string }): Promise<Provided<{ user: SessionUser }>>;
    unenroll(factor: { factorId: string }): Promise<Provided<{ id: string }>>;
  };
}

export type SessionClient = { auth: SessionAuth };
