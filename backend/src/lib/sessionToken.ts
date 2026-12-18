/**
 * The access token a signed-in request acts with, for as long as its work
 * lasts.
 *
 * An ordinary request finishes long before its token expires, and this is
 * then just the token. A server-owned run (lib/streamRuns.ts) can outlive
 * it: the run calls keepFresh(), and from then on the token is exchanged for
 * a new short-lived one shortly before each expiry, until the run is over.
 * Everything that acts for the request (the user's database client, the
 * storage broker client) reads current(), so it always presents the newest.
 *
 * Without a renewer the token is never replaced and keepFresh() does
 * nothing: the run loses access when its token expires, as before.
 */
export type TokenRenewer = (current: string) => Promise<string | null>;

/** How long before expiry a kept-fresh token is exchanged. */
export const RENEW_BEFORE_EXPIRY_MS = 5 * 60_000;
/** How soon a failed exchange is tried again, while the token still works. */
export const RENEW_RETRY_MS = 30_000;

/** The `exp` of a JWT in milliseconds, or null when it cannot be read. */
export function tokenExpiry(token: string): number | null {
    try {
        const payload = JSON.parse(
            Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
        ) as { exp?: unknown };
        return typeof payload.exp === "number" ? payload.exp * 1000 : null;
    } catch {
        return null;
    }
}

export class SessionToken {
    #token: string;
    readonly #renew: TokenRenewer | null;
    readonly #onFailure: (error: unknown) => void;
    #keeping = false;

    constructor(
        token: string,
        renew: TokenRenewer | null = null,
        onFailure: (error: unknown) => void = () => {},
    ) {
        this.#token = token;
        this.#renew = renew;
        this.#onFailure = onFailure;
    }

    current(): string {
        return this.#token;
    }

    /**
     * Keep the token usable until `done()` answers true. Safe to call more
     * than once: one renewal loop serves every run of the request.
     */
    keepFresh(done: () => boolean): void {
        if (!this.#renew || this.#keeping) return;
        if (tokenExpiry(this.#token) === null) return;
        this.#keeping = true;
        this.#schedule(done);
    }

    #schedule(done: () => boolean, retry = false): void {
        const expiry = tokenExpiry(this.#token);
        if (expiry === null) {
            this.#keeping = false;
            return;
        }
        const delay = retry
            ? RENEW_RETRY_MS
            : Math.max(0, expiry - Date.now() - RENEW_BEFORE_EXPIRY_MS);
        const timer = setTimeout(() => void this.#exchange(done), delay);
        // A pending renewal never keeps the process alive.
        timer.unref();
    }

    async #exchange(done: () => boolean): Promise<void> {
        if (done()) {
            this.#keeping = false;
            return;
        }
        let failure: unknown = null;
        try {
            const next = await this.#renew!(this.#token);
            if (next) {
                this.#token = next;
                this.#schedule(done);
                return;
            }
            // Refused: the session ended or the account may no longer act.
            // Final, so not retried.
            this.#keeping = false;
            return;
        } catch (error) {
            failure = error;
        }
        const expiry = tokenExpiry(this.#token);
        if (expiry !== null && Date.now() + RENEW_RETRY_MS < expiry) {
            this.#schedule(done, true);
            return;
        }
        this.#keeping = false;
        this.#onFailure(failure);
    }
}
