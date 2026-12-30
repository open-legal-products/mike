import { isGateRefusal, isSessionNotFound } from "./databaseRefusals";
import { failure, internalFailure, type ServiceFailure } from "./serviceResult";
import { causedBySessionOver } from "./sessionOver";

/**
 * What a database function's refusal means. Functions raise with these
 * SQLSTATEs on purpose (backend/schema.sql); anything else is a fault.
 */
export type DbRefusalKind = "validation" | "forbidden" | "not_found" | "invalid_id" | "conflict";

const KIND_BY_SQLSTATE: Record<string, DbRefusalKind> = {
    "22023": "validation", // invalid_parameter_value
    "42501": "forbidden", // insufficient_privilege
    P0002: "not_found", // no_data_found
    "22P02": "invalid_id", // invalid_text_representation: a malformed uuid
    "23514": "conflict", // check_violation: the current state refuses it
};

type DbError = { code?: unknown; message?: unknown };

/**
 * The refusal `error` is, or null for no error and for a fault. An ended
 * session and the gate's refusal share 42501 and are neither: they go on as
 * the error itself, which sendInternalError answers 401 or 503.
 */
export function dbRefusalKind(error: unknown): DbRefusalKind | null {
    if (isSessionNotFound(error) || isGateRefusal(error)) return null;
    const code = (error as DbError | null | undefined)?.code;
    return typeof code === "string" ? (KIND_BY_SQLSTATE[code] ?? null) : null;
}

/** The sentence the function raised with. Written for the user: see schema.sql. */
export function dbRefusalMessage(error: unknown): string {
    const message = (error as DbError | null | undefined)?.message;
    return typeof message === "string" ? message : "";
}

/**
 * An ended session is no result of the service's. A service that answers a
 * failed query with a result of its own calls this first: the error is
 * thrown, and the request answers 401 like any other the session ends under.
 */
export function rethrowSessionOver(error: unknown): void {
    if (causedBySessionOver(error)) throw error;
}

/** A failed query's message for a result's `detail`, unless the session is over. */
export function dbFailureDetail(error: unknown, fallback = ""): string {
    rethrowSessionOver(error);
    return dbRefusalMessage(error) || fallback;
}

/**
 * Refusals that share a SQLSTATE with others and are told apart by their
 * text. Each appears in backend/schema.sql (dbRefusal.test.ts checks).
 */
export const DB_REFUSAL_TEXT = {
    secondFactorOwed: "mfa_verification_required",
    lastOwner: "at least one owner",
    documentNotFound: "document_not_found",
} as const;

/** Whether `error` is the named refusal: its kind, and its text. */
export function dbRefusalIs(
    error: unknown,
    kind: DbRefusalKind,
    text: keyof typeof DB_REFUSAL_TEXT,
): boolean {
    return dbRefusalKind(error) === kind && dbRefusalMessage(error).includes(DB_REFUSAL_TEXT[text]);
}

/**
 * A database function's error as a service failure. A refusal carries the
 * function's own sentence unless `details` names another for its kind; a
 * malformed id reads as not found. Everything else is an internal failure.
 */
export function rpcFailure(
    error: unknown,
    details: Partial<Record<DbRefusalKind, string>> = {},
): ServiceFailure {
    const kind = dbRefusalKind(error);
    if (!kind) return internalFailure(error);
    const detail = details[kind] ?? dbRefusalMessage(error);
    return failure(kind === "invalid_id" ? "not_found" : kind, detail);
}
