import type { Request, Response } from "express";
import {
  createServerClient,
  parseCookieHeader,
  serializeCookieHeader,
  type CookieOptions,
} from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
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
        if (res.headersSent) {
          log.warn("auth", "session cookies changed after the response was sent",
            { route: requestRoutePattern(req) },
            new AppError("auth.cookie_write_after_response", "session cookie write skipped: response already sent"),
          );
          return;
        }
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
}

export function publicAuthUser(user: SessionUser): PublicAuthUser {
  return {
    id: user.id,
    email: user.email ?? "",
    pendingEmail: user.new_email ?? null,
    createdWithGoogle: user.app_metadata?.provider === "google",
    // Only steers the user's own screens; nothing is authorized by it.
    passwordPending: user.user_metadata?.password_pending === true,
  };
}
