// The database's refusals that the backend answers by their text. Both are
// raised as 42501, which every permission failure shares, so the message is
// all that tells them apart; databaseRefusals.test.ts checks schema.sql still
// raises each. Import-free: the storage broker loads this.

export const REFUSED_SQLSTATE = "42501";

/** authz.begin_request, authz.check_request: no live session behind the credential. */
export const SESSION_NOT_FOUND = "session_not_found";

/** authz.check_request: a Data API request without a registered gate secret. */
export const GATE_REFUSAL = "direct access to the database API is not allowed";

type DatabaseError = { code?: unknown; message?: unknown };

function refusedWith(error: unknown, message: string): boolean {
  if (!error || typeof error !== "object") return false;
  const { code, message: said } = error as DatabaseError;
  return code === REFUSED_SQLSTATE && said === message;
}

export const isSessionNotFound = (error: unknown) => refusedWith(error, SESSION_NOT_FOUND);
export const isGateRefusal = (error: unknown) => refusedWith(error, GATE_REFUSAL);
