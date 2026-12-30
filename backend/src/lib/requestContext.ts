import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Who the code running now acts for, carried across awaits without being
 * passed down. requireAuth enters it for the rest of a signed-in request, so
 * a storage call deep inside a service function still knows whose token to
 * present to the storage broker (lib/storage/broker.ts).
 *
 * Only the access token is kept: the broker and the database decide what it
 * may do, never a user id held here.
 */
export type RequestContext = {
  /** The signed-in user's access token for this request. */
  readonly accessToken: string;
  /**
   * What the storage broker is sent in the token's place, where the database
   * it asks knows the user by something else (lib/auth/credential.ts). Worked
   * out when storage is first reached through the broker; left out, the
   * access token is sent.
   */
  readonly storageCredential?: () => string;
  /**
   * Whether this request reaches the database as its user. requireAuth
   * decides it once per request (lib/requestAccessMode.ts); left out, the
   * process's own DB_ACCESS_MODE applies.
   */
  readonly actsAsUser?: boolean;
};

const storage = new AsyncLocalStorage<RequestContext>();

/** Run `fn`, and everything it starts, as the request `context` describes. */
export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

/**
 * Run `fn` as the deployment itself, not as the request that happens to be
 * on the stack: for work a request triggers but does not own, such as a
 * timer that flushes totals gathered from many requests.
 */
export function runOutsideRequestContext<T>(fn: () => T): T {
  return storage.exit(fn);
}

/** The current request's context, or undefined outside a signed-in request. */
export function currentRequestContext(): RequestContext | undefined {
  return storage.getStore();
}
