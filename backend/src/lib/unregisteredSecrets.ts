// The gate secret (through Supabase) and Supabase Auth's signing secret (on
// the direct driver) cannot be checked at startup: that takes a signed-in
// user's token. Unregistered, every request fails the same way, so each is
// said at the first refusal and then once per window with a count, not once
// per request.

import { AppError } from "./appError";
import { reportError } from "./observability/sentry";

const REPEAT_WINDOW_MS = 15 * 60_000;
/** Refusals in a row that are news once the database has accepted a token: one session ending is not. */
const REFUSALS_IN_A_ROW = 5;

const JWT_SECRET_NOT_REGISTERED =
  'The database refused, as ended, sessions that Supabase Auth had just accepted. If nobody stays signed in, it cannot verify Supabase Auth\'s tokens: register the secret they are signed with (GoTrue\'s GOTRUE_JWT_SECRET) as the database\'s owner, with DATABASE_URL=... SUPABASE_JWT_SECRET=... backend/scripts/migrate.sh jwt-secret (docs/deployment.md, "On plain Postgres"). Tokens signed with an asymmetric key cannot be verified there.';

function createLimiter(now: () => number) {
  let lastAt = Number.NEGATIVE_INFINITY;
  let quiet = 0;
  return {
    /** Whether to say it now, and how many times it went unsaid since the last time. */
    next(): { report: boolean; since: number } {
      if (now() - lastAt < REPEAT_WINDOW_MS) {
        quiet += 1;
        return { report: false, since: quiet };
      }
      const since = quiet;
      lastAt = now();
      quiet = 0;
      return { report: true, since };
    },
  };
}

function createState(now: () => number) {
  return { gate: createLimiter(now), jwt: createLimiter(now), acceptedEver: false, refusedInARow: 0 };
}
let state = createState(Date.now);

/** Whether this refusal of SUPABASE_GATE_SECRET is one to report. */
export function gateSecretRefused(): boolean {
  const { report, since } = state.gate.next();
  if (report && since > 0) {
    console.warn(`[auth/gate] ${since} more signed-in requests were refused since this was last reported: SUPABASE_GATE_SECRET is not registered with the database`);
  }
  return report;
}

export function tokenAcceptedByDatabase(): void {
  state.acceptedEver = true;
  state.refusedInARow = 0;
}

/**
 * The database refused a token Supabase Auth had just accepted. One is a
 * session that ended in between; every one since startup, or several in a
 * row, is a database that cannot verify the tokens at all.
 */
export function tokenRefusedByDatabase(): void {
  state.refusedInARow += 1;
  if (state.acceptedEver && state.refusedInARow < REFUSALS_IN_A_ROW) return;
  if (!state.jwt.next().report) return;
  const error = new AppError("auth.jwt_secret_not_registered", JWT_SECRET_NOT_REGISTERED);
  reportError(error, { tags: { component: "auth", operation: "auth.jwt_secret" }, fingerprint: ["auth.jwt_secret_not_registered"] });
  console.error(
    `[auth/jwt-secret] ${JWT_SECRET_NOT_REGISTERED} (${state.refusedInARow} refused in a row${state.acceptedEver ? "" : ", none accepted since this process started"})`,
  );
}

/** Test seam: forget what was seen and optionally replace the clock. */
export function resetUnregisteredSecretsForTests(clock: () => number = Date.now): void {
  state = createState(clock);
}
