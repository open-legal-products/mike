/**
 * The storage broker's HTTP protocol, shared by the broker
 * (lib/storageBroker/server.ts) and the API's adapter (./broker.ts).
 *
 * Every user operation carries the signed-in user's access token as a bearer
 * token. The broker asks the database, as that user, what the token may do
 * with the object key (public.storage_object_access) before it touches the
 * store; it never accepts a user id or a verdict from the caller.
 *
 * Control requests and answers are JSON; object bytes travel as the raw
 * request or response body. Errors are JSON `{ code }`, where `code` is one of
 * BROKER_ERROR_CODES or, for a failure of the store itself, the store's own
 * fixed error code (never its message).
 *
 * This module reads no environment and holds no secret.
 */

export const BROKER_ROUTES = {
  /** GET (stream bytes), HEAD (metadata), PUT (write bytes), DELETE. `?key=` */
  object: "/v1/object",
  /** GET `?prefix=`: the keys under the prefix the caller may read. */
  list: "/v1/list",
  /** POST { source, target }. */
  copy: "/v1/copy",
  /** POST { key, expiresIn, downloadFilename? } -> { url }. */
  signedUrl: "/v1/signed-url",
  /** POST { key, contentType, sizeBytes, expiresIn } -> { url }. */
  signedUploadUrl: "/v1/signed-upload-url",
  /** POST { key, filename } -> { token }: a download link for chat history. */
  signLink: "/v1/links/sign",
  /** POST { token } -> { key, filename }: verify a link for the caller. */
  redeemLink: "/v1/links/redeem",
  /**
   * GET / HEAD / PUT `/v1/blobs/:token`: redeem a filesystem-driver blob
   * capability. No user token: the HMAC capability is the authorisation, and
   * the broker minted it only after authorising the user who asked for it.
   */
  blobs: "/v1/blobs",
  health: "/healthz",
} as const;

/** Object metadata on a HEAD answer (and on GET, beside Content-Length). */
export const BROKER_HEADERS = {
  size: "x-object-size",
  etag: "x-object-etag",
  contentType: "x-object-content-type",
  /** Content type of an object being written (PUT). */
  writeContentType: "x-object-write-content-type",
  /** Filename a blob token carries, for the API's Content-Disposition. */
  filename: "x-object-filename",
} as const;

export const BROKER_ERROR_CODES = {
  /** No bearer token, or the database refused it. */
  unauthenticated: "Unauthenticated",
  /** The caller may not do this with this object. Mapped to access_denied. */
  denied: "AccessDenied",
  /** The object does not exist. Mapped to not_found. */
  missing: "NoSuchKey",
  /** The key or request body is malformed. */
  invalid: "InvalidRequest",
  /** The body is larger than the broker accepts or than the link allows. */
  tooLarge: "EntityTooLarge",
  /** The authorisation lookup itself failed; nothing was done. */
  authorizationUnavailable: "AuthorizationUnavailable",
  /** A link or blob token whose signature or expiry does not hold. */
  invalidLink: "InvalidLink",
  /** The broker has no store configured. */
  unconfigured: "StorageUnconfigured",
  /** The store failed with no fixed code of its own. */
  storeFailed: "StoreFailed",
} as const;

export type ObjectAccess = "write" | "read";

/**
 * Longest key the broker considers. Keys embed a user id, an object id and a
 * sanitised filename; nothing the backend builds comes near this.
 */
export const MAX_STORAGE_KEY_LENGTH = 1024;

// Control characters, backslash (a separator on Windows), and nothing else is
// refused by character: catalog asset and export keys carry real filenames.
const FORBIDDEN_KEY_CHARACTER = /[\u0000-\u001f\u007f\\]/;

/**
 * Whether `key` is a plain relative object key: not empty, no leading or
 * trailing slash, no empty, "." or ".." segment, no control character or
 * backslash. The database function applies the same test; this copy lets the
 * broker refuse a malformed key without a database round trip.
 */
export function isWellFormedStorageKey(key: unknown): key is string {
  if (typeof key !== "string") return false;
  if (key.length === 0 || key.length > MAX_STORAGE_KEY_LENGTH) return false;
  if (FORBIDDEN_KEY_CHARACTER.test(key)) return false;
  return key
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/**
 * Whether `prefix` may be listed: well formed up to a trailing slash. The
 * answer is still filtered key by key; this only refuses nonsense early.
 */
export function isWellFormedStoragePrefix(prefix: unknown): prefix is string {
  if (typeof prefix !== "string" || !prefix.endsWith("/")) return false;
  return isWellFormedStorageKey(prefix.slice(0, -1));
}

/** A fixed error code is safe to pass on; a message never is. */
const FIXED_CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export function isFixedErrorCode(value: unknown): value is string {
  return typeof value === "string" && FIXED_CODE.test(value);
}
