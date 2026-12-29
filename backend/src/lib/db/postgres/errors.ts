/**
 * Every way a statement can fail, in the shape callers already branch on:
 * `error` with PostgREST's fields and codes, and the HTTP status PostgREST
 * would have answered with.
 */

/** The `error` of a response. A plain object, as supabase-js returns it. */
export type Failure = {
  message: string;
  code: string;
  details: string | null;
  hint: string | null;
};

/** A failed statement. `throwOnError()` rejects with it; otherwise its fields become `error`. */
export class StatementError extends Error {
  readonly code: string;
  readonly details: string | null;
  readonly hint: string | null;
  constructor(
    failure: Pick<Failure, "message" | "code"> & Partial<Failure>,
    /** HTTP status PostgREST answers this failure with. */
    readonly status: number,
    options?: ErrorOptions,
  ) {
    super(failure.message, options);
    // The class supabase-js throws; reports group on the name.
    this.name = "PostgrestError";
    this.code = failure.code;
    this.details = failure.details ?? null;
    this.hint = failure.hint ?? null;
  }

  get failure(): Failure {
    return { message: this.message, code: this.code, details: this.details, hint: this.hint };
  }
}

/**
 * The statement names a table, column, function or relationship the catalog
 * does not have. The catalog may simply be older than the last migration, so
 * the caller reloads it once before believing this.
 */
export class CatalogMiss extends StatementError {}

/** Input this driver does not compile: malformed, or outside the `Db` surface. */
export function unsupported(message: string): StatementError {
  return new StatementError({ code: "PGRST100", message }, 400);
}

const STATUS_BY_SQLSTATE: Readonly<Record<string, number>> = {
  "21000": 500,
  "22023": 400,
  "23503": 409,
  "23505": 409,
  "25006": 405,
  "42501": 403,
  "42883": 404,
  "42P01": 404,
  "42P17": 500,
  "53400": 500,
  "57P01": 503,
  P0001: 400,
};
const STATUS_BY_CLASS: Readonly<Record<string, number>> = {
  "08": 503,
  "09": 500,
  "0L": 403,
  "0P": 403,
  "25": 500,
  "28": 403,
  "2D": 500,
  "38": 500,
  "39": 500,
  "3B": 500,
  "40": 500,
  "53": 503,
  "54": 500,
  "55": 500,
  "57": 500,
  "58": 500,
  F0: 500,
  HV: 500,
  P0: 500,
  XX: 500,
};

/** PostgREST's HTTP status for an error Postgres raised. */
export function sqlStateStatus(code: string, message = ""): number {
  // RAISE ... USING errcode = 'PT404' picks the status itself.
  const chosen = /^PT(\d{3})$/.exec(code);
  if (chosen) return Number(chosen[1]);
  if (code.startsWith("PT")) return 500;
  if (code === "21000" && message.endsWith("requires a WHERE clause")) return 400;
  return STATUS_BY_SQLSTATE[code] ?? STATUS_BY_CLASS[code.slice(0, 2)] ?? 400;
}

type DriverError = { code?: unknown; severity?: unknown; message?: unknown; detail?: unknown; hint?: unknown };

const SQLSTATE = /^[0-9A-Z]{5}$/;
const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** Whether Postgres itself answered with this error, rather than the socket or the pool. */
function raisedByPostgres(error: DriverError): boolean {
  return typeof error.severity === "string" && typeof error.code === "string" && SQLSTATE.test(error.code);
}

/** The session is gone or was never opened: Postgres did not refuse the statement. */
export class Unreachable extends StatementError {}

/**
 * A failure to reach Postgres. The message is fixed: node-postgres puts host,
 * port, user and database names in its own, and some callers show `message`
 * to the person using the app. The original stays on `cause`.
 */
function unreachable(code: string, cause: unknown): StatementError {
  return new Unreachable({ code, message: `Could not connect to the database (${code})` }, 503, { cause });
}

/** node-postgres reports these as bare messages, without a code. */
const CODES_BY_MESSAGE: readonly [RegExp, string][] = [
  [/timeout/i, "ETIMEDOUT"],
  [/terminated|not queryable|closed|ended/i, "ECONNRESET"],
];

function socketCode(error: DriverError): string {
  if (typeof error.code === "string" && /^E[A-Z_]+$/.test(error.code)) return error.code;
  const message = text(error.message) ?? "";
  return CODES_BY_MESSAGE.find(([pattern]) => pattern.test(message))?.[1] ?? "08006";
}

/** No connection could be had: every client is busy, or Postgres refused or did not answer. */
export function connectFailure(error: unknown): StatementError {
  const raised = (error ?? {}) as DriverError;
  // pg-pool's words when the wait for a free client ran out, as opposed to
  // the wait for a new connection to open.
  if (raised.message === "timeout exceeded when trying to connect") {
    return new StatementError(
      { code: "PGRST003", message: "Timed out acquiring connection from connection pool." },
      504,
      { cause: error },
    );
  }
  return unreachable(raisedByPostgres(raised) ? (raised.code as string) : socketCode(raised), error);
}

/** An error from a statement that was sent. */
export function statementFailure(error: unknown): StatementError {
  if (error instanceof StatementError) return error;
  const raised = (error ?? {}) as DriverError;
  if (!raisedByPostgres(raised)) return unreachable(socketCode(raised), error);
  const code = raised.code as string;
  const message = text(raised.message) ?? "";
  const failure = { code, message, details: text(raised.detail), hint: text(raised.hint) };
  // Class 08 and an administrator's shutdown end the session with the statement.
  const ended = code.startsWith("08") || /^57P0[1-3]$/.test(code);
  return new (ended ? Unreachable : StatementError)(failure, sqlStateStatus(code, message), { cause: error });
}
