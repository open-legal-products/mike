import type { Request, Response } from "express";
import {
  createServerClient,
  DEFAULT_COOKIE_OPTIONS,
  parseCookieHeader,
  serializeCookieHeader,
  type CookieOptions,
} from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import { authDriver, sendsAuthMail } from "./auth/driver";
import type { SessionUser } from "./auth/types";
import { requestOriginIsWordAddin } from "./origins";
import { supabaseSessionConfiguration } from "./runtimeConfig";
import { refreshKey, singleFlightRefreshFetch } from "./authRefresh";
import { AppError } from "./appError";
import { requestRoutePattern } from "./observability/sentry";
import { log } from "./log";

/**
 * One request's GoTrue session: sign-in, MFA and account settings. It is not
 * a data handle, although the client behind it is a full supabase-js one.
 */
export type GoTrueSessionClient = Pick<SupabaseClient, "auth">;

const AUTH_COOKIE_BASE_NAME = "mike-session";
const refreshFetch = singleFlightRefreshFetch();

function authConfiguration() {
  const { url, key } = supabaseSessionConfiguration();

  if (!url || !key) {
    throw new Error(
      "SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY (or SUPABASE_ANON_KEY) must be set",
    );
  }
  return { url, key };
}

export function authCookiesAreSecure(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.NODE_ENV === "production";
}

export function authCookieName(env: NodeJS.ProcessEnv = process.env): string {
  return `${authCookiesAreSecure(env) ? "__Host-" : ""}${AUTH_COOKIE_BASE_NAME}`;
}

function appendCookie(
  res: Response,
  name: string,
  value: string,
  options: CookieOptions,
) {
  res.append("Set-Cookie", serializeCookieHeader(name, value, options));
}

/** The cookies this response sets so far. */
const writtenCookies = (res: Response) =>
  [res.getHeader("Set-Cookie") ?? []].flat().map((line) => ({ line: String(line), name: String(line).split("=", 1)[0] }));

function requestCookieOptions(
  req: Request,
): Pick<
  CookieOptions,
  "httpOnly" | "secure" | "sameSite" | "path" | "partitioned"
> {
  const wordAddin = requestOriginIsWordAddin(req.get("origin"));
  return {
    httpOnly: true,
    secure: wordAddin || authCookiesAreSecure(),
    sameSite: wordAddin ? "none" : "lax",
    path: "/",
    partitioned: wordAddin || undefined,
  };
}

function belongsToAuthStorage(name: string, baseName: string): boolean {
  return (
    name === baseName ||
    name.startsWith(`${baseName}.`) ||
    name.startsWith(`${baseName}-`)
  );
}

export function clearRequestAuthCookies(req: Request, res: Response): void {
  // A session cookie this response was about to set goes too. The built-in
  // driver's has another name than the one that came with the request, once the
  // request has changed the password.
  const written = writtenCookies(res);
  const kept = written.filter(({ name }) => sessionCookieNamed(name) === null);
  if (kept.length < written.length) res.setHeader("Set-Cookie", kept.map(({ line }) => line));
  const baseName = authCookieName();
  const cookies = parseCookieHeader(req.headers.cookie ?? "");
  const cookieOptions = requestCookieOptions(req);
  for (const { name } of cookies) {
    if (!belongsToAuthStorage(name, baseName)) continue;
    appendCookie(res, name, "", {
      ...cookieOptions,
      maxAge: 0,
      expires: new Date(0),
    });
  }
  res.setHeader(
    "Cache-Control",
    "private, no-cache, no-store, must-revalidate, max-age=0",
  );
}

/**
 * The built-in driver's session cookie, whose name says which login it is from:
 * answers can arrive in another order than the requests were sent in, and under
 * one name whichever arrived last would stay. A sign-in, a new password and a
 * code each begin a login, later than any the browser had (nextLogin). So the
 * answer to a request sent before it can neither take the browser back to the
 * session it had then nor, by clearing that, sign it out of the new one.
 */
const sessionCookieName = (login: number) => `${authCookieName()}-${login}`;
/** The login such a name says; null for any other cookie's. */
function sessionCookieNamed(name: string): number | null {
  const base = `${authCookieName()}-`;
  const login = name.startsWith(base) && /^[1-9]\d{0,14}$/.exec(name.slice(base.length))?.[0];
  return login ? Number(login) : null;
}

/** The built-in driver's session cookie, of the latest login the client sent. */
export function readSessionCookie(req: Request): { login: number; value: string } | null {
  return parseCookieHeader(req.headers.cookie ?? "")
    .flatMap(({ name, value }) => {
      const login = sessionCookieNamed(name);
      return login ? [{ login, value: value ?? "" }] : [];
    })
    .sort((a, b) => b.login - a.login)[0] ?? null;
}
/** The number of a login that is happening now. Clocks differ between instances, so not by the clock alone. */
export function nextLogin(req: Request): number {
  return Math.max(Date.now(), (readSessionCookie(req)?.login ?? 0) + 1);
}

/**
 * What the built-in driver leaves in a browser it sends to Google or a company
 * login, so that only that browser can finish (lib/auth/builtin/providers.ts).
 */
const proofCookieName = () => `${authCookieName()}-sign-in-proof`;
export const readProofCookie = (req: Request): string | null =>
  parseCookieHeader(req.headers.cookie ?? "").find(({ name }) => name === proofCookieName())?.value || null;
export const writeProofCookie = (req: Request, res: Response, proof: string, seconds: number): void =>
  appendCookie(res, proofCookieName(), proof, { ...requestCookieOptions(req), maxAge: seconds });
export const clearProofCookie = (req: Request, res: Response): void =>
  appendCookie(res, proofCookieName(), "", { ...requestCookieOptions(req), maxAge: 0, expires: new Date(0) });

/** Nothing can still reach a response that has started, so its cookies stay as they are. */
function warnCookieNotWritten(req: Request): void {
  log.warn("auth", "session cookies changed after the response was sent",
    { route: requestRoutePattern(req) },
    new AppError("auth.cookie_write_after_response", "session cookie write skipped: response already sent"),
  );
}

/**
 * Keep a session of the built-in driver's in the browser, with the attributes and
 * the caching rule `@supabase/ssr` gives GoTrue's. It replaces every other the
 * request came with, or this response was about to set.
 */
export function writeSessionCookie(req: Request, res: Response, login: number, value: string): void {
  if (res.headersSent) return warnCookieNotWritten(req);
  const options = requestCookieOptions(req);
  const name = sessionCookieName(login);
  const others = writtenCookies(res).filter((written) => sessionCookieNamed(written.name) === null).map(({ line }) => line);
  const over = parseCookieHeader(req.headers.cookie ?? "").filter((sent) => sent.name !== name && sessionCookieNamed(sent.name) !== null);
  res.setHeader("Set-Cookie", [
    ...others,
    ...over.map((sent) => serializeCookieHeader(sent.name, "", { ...options, maxAge: 0, expires: new Date(0) })),
    serializeCookieHeader(name, value, { maxAge: DEFAULT_COOKIE_OPTIONS.maxAge, ...options }),
  ]);
  res.setHeader("Cache-Control", "private, no-cache, no-store, must-revalidate, max-age=0");
}

/**
 * Once requireAuth has verified this request's user (res.locals.userId), a
 * refresh the handler's own calls trigger may only rotate that user's
 * session. The cookie is client-written and can carry another account's
 * refresh token; GoTrue's answer names whose session it issued, and any
 * other account's is refused before auth-js can act with it, as is one that
 * names no user. The cookie that carried it is cleared, and nothing this
 * request does afterwards may write it back. An answer that cannot be read at
 * all is left to auth-js, which treats it as a failed refresh.
 */
function refreshFetchForVerifiedUser(res: Response, onRejected: () => void): typeof fetch {
  return async (input, init) => {
    if (!refreshKey(input, init)) return refreshFetch(input, init);
    const response = await refreshFetch(input, init);
    const verifiedUserId: unknown = res.locals.userId;
    if (typeof verifiedUserId !== "string" || !response.ok) return response;
    const issued: unknown = await response.clone().json().catch(() => undefined);
    // Unreadable: auth-js treats it as a failed refresh and retries.
    if (issued === undefined) return response;
    const issuedUserId = (issued as { user?: { id?: unknown } } | null)?.user?.id;
    if (issuedUserId === verifiedUserId) return response;
    onRejected();
    return new Response(
      JSON.stringify({ code: 401, error_code: "session_not_found", msg: "Refreshed session belongs to a different user" }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  };
}

/**
 * Creates an isolated GoTrue session client for one HTTP request. Session and PKCE
 * state are stored only in server-set HttpOnly cookies; no browser Supabase
 * client is involved.
 */
export function createRequestSupabase(
  req: Request,
  res: Response,
): GoTrueSessionClient {
  const { url, key } = authConfiguration();
  const cookieOptions = requestCookieOptions(req);
  let sessionRejected = false;
  const rejectSession = () => {
    sessionRejected = true;
    if (!res.headersSent) clearRequestAuthCookies(req, res);
  };
  return createServerClient(url, key, {
    cookieOptions: {
      name: authCookieName(),
      ...cookieOptions,
    },
    cookies: {
      getAll() {
        return parseCookieHeader(req.headers.cookie ?? "");
      },
      setAll(cookiesToSet, responseHeaders) {
        // GoTrue can announce a session change after this request's
        // response has started. Writing then throws ERR_HTTP_HEADERS_SENT
        // inside GoTrue's subscriber loop, which rethrows it out of
        // getUser() as a 500. Nothing can still reach this response, so
        // skip the write. The browser keeps the refresh token that was just
        // rotated: its next request works only if GoTrue still accepts that
        // token (inside its reuse interval) or joins a refresh in flight;
        // after that GoTrue refuses it and the user signs in again. Still
        // better than the 500 it replaces. The route is logged so operators
        // can see how often a session is lost this way.
        if (res.headersSent) return warnCookieNotWritten(req);
        if (sessionRejected) return;
        for (const { name, value, options } of cookiesToSet) {
          appendCookie(res, name, value, {
            ...options,
            ...cookieOptions,
          });
        }
        for (const [name, value] of Object.entries(responseHeaders)) {
          res.setHeader(name, value);
        }
      },
    },
    // Parallel requests holding one expired session share a single refresh.
    global: { fetch: refreshFetchForVerifiedUser(res, rejectSession) },
    auth: {
      persistSession: true,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      flowType: "pkce",
    },
  });
}

export interface PublicAuthUser {
  id: string;
  email: string;
  pendingEmail: string | null;
  createdWithGoogle: boolean;
  /** Signed up by email and has not chosen a password yet. */
  passwordPending: boolean;
  /** Present, and false, where no mail is sent: an address is changed by an operator. */
  emailLinks?: false;
  /** Present where the current password is asked for again before a new password, address or authenticator. */
  currentPasswordRequired?: true;
}

export function publicAuthUser(user: SessionUser): PublicAuthUser {
  return {
    id: user.id,
    email: user.email ?? "",
    pendingEmail: user.new_email ?? null,
    createdWithGoogle: user.app_metadata?.provider === "google",
    // Only steers the user's own screens; nothing is authorized by it.
    passwordPending: user.user_metadata?.password_pending === true,
    ...(authDriver() === "builtin" && user.password_set !== false ? { currentPasswordRequired: true as const } : {}),
    ...(authDriver() === "builtin" && !sendsAuthMail() ? { emailLinks: false as const } : {}),
  };
}
