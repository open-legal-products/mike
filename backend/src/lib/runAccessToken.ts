import { log } from "./log";
import { AppError } from "./appError";

/**
 * A token that lasts as long as any run the request may start.
 *
 * In user mode a server-owned run (lib/streamRuns.ts) acts with the token of
 * the request that started it, for up to STREAM_MAX_LIFETIME_MS, and nothing
 * renews that token: minting one needs the project's JWT secret, which can
 * sign a token for anyone. Instead the deployment sets the Supabase Auth JWT
 * expiry above the run lifetime, and a cookie session whose token has less
 * left than that is refreshed here, while the request can still set the
 * new cookies. The request gate (authz.check_request) refuses a token whose
 * session has ended, so a long token still stops working at sign-out.
 *
 * A token is refreshed when it has less left than the run lifetime, or than
 * half its own lifetime when that is shorter, so a JWT expiry below the run
 * lifetime costs one refresh per half lifetime, not one per request.
 */

/** A request's Supabase Auth session, as far as refreshing it goes. */
export type RefreshableSession = {
  auth: {
    refreshSession(): Promise<{
      data: { session: { access_token?: string; user?: { id?: string } | null } | null };
      error: unknown;
    }>;
  };
};

type Claims = { exp?: unknown; iat?: unknown; sub?: unknown };

function claims(token: string): Claims | null {
  try {
    return JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    ) as Claims;
  } catch {
    return null;
  }
}

/** How long before `token` should be refreshed, in ms from `now`, or null when it cannot be read. */
export function refreshDueInMs(token: string, runMaxMs: number, now = Date.now()): number | null {
  const c = claims(token);
  if (!c || typeof c.exp !== "number" || typeof c.iat !== "number") return null;
  const expiresAt = c.exp * 1000;
  const lifetime = expiresAt - c.iat * 1000;
  const keep = Math.min(runMaxMs, lifetime / 2);
  return expiresAt - keep - now;
}

let warnedShortExpiry = false;

/**
 * `token`, or a fresh one for the same user when it has too little left for
 * a run. Any failure keeps `token`: the request works, only a run that
 * outlives the token loses access part-way.
 */
export async function tokenLastingForRuns(
  client: RefreshableSession,
  token: string,
  userId: string,
  runMaxMs: number,
  now = Date.now(),
): Promise<string> {
  const due = refreshDueInMs(token, runMaxMs, now);
  if (due === null || due > 0) return token;
  try {
    const { data, error } = await client.auth.refreshSession();
    const next = data.session;
    if (error || !next?.access_token || next.user?.id !== userId) return token;
    const c = claims(next.access_token);
    if (
      !warnedShortExpiry &&
      typeof c?.exp === "number" &&
      c.exp * 1000 - now < runMaxMs
    ) {
      warnedShortExpiry = true;
      log.warn(
        "auth",
        "the Supabase Auth JWT expiry is shorter than STREAM_MAX_LIFETIME_MS: a user-mode run can lose database access before it ends",
        { runMaxMs },
      );
    }
    return next.access_token;
  } catch (error) {
    log.warn(
      "auth",
      "a session could not be refreshed ahead of a run",
      {},
      new AppError("auth.refresh_ahead_failed", "session refresh ahead of a run failed", { cause: error }),
    );
    return token;
  }
}
