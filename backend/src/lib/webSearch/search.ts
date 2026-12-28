import { setTimeout as sleep } from "node:timers/promises";

import { AppError } from "../appError";
import { SearchApiError } from "./http";
import { KEYLESS_SEARCH_SERVICES, SEARCH_SERVICES } from "./services";
import { reserveSharedSlot } from "./sharedSlots";
import type { SearchService, WebSearchAccount, WebSearchResult } from "./types";

export class WebSearchUnavailableError extends AppError {
    constructor(
        readonly code: "not_configured" | "rejected" | "failed",
        options?: ErrorOptions,
    ) {
        super(`web_search.${code}`, `Web search unavailable: ${code}`, {
            cause: options?.cause,
        });
    }
}

// A turn's searches run in parallel, and a deployment's key is shared by
// everyone without their own, so the wait for a rate-limited key (or a
// keyless service) is capped.
const MAX_QUEUE_WAIT_MS = 10_000;

type Deps = {
    fetch: typeof fetch;
    now: () => number;
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    /** Turns shared with other processes; without it this one paces itself. */
    reserveShared?: typeof reserveSharedSlot;
};

/** The searches of this process that share a limit: a key's, or a keyless service's. */
type Line = {
    spacingMs: number;
    /** When the next one may go, as far as this process knows. */
    nextAt: number;
    /** Those that have not gone yet, and the last of them. */
    waiting: number;
    last: Promise<void>;
};

const NOBODY = Promise.resolve();

/** Settles as `work` does, or as soon as `signal` aborts. */
async function unlessAborted(work: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (!signal) return work;
    const settled = new AbortController();
    const aborted = new Promise<never>((_, reject) => {
        const stop = () => reject(signal.reason);
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true, signal: settled.signal });
    });
    try {
        await Promise.race([work, aborted]);
    } finally {
        settled.abort();
    }
}

export function createWebSearch(deps: Deps) {
    // Keyed by API key, or by the service for one without a key.
    const lines = new Map<string, Line>();

    /** How long the next search has to wait for its turn, which it then holds. */
    async function takeTurn(line: Line, slotKey: string, deadline: number): Promise<number> {
        const own = () => Math.max(0, line.nextAt - deps.now());
        const { spacingMs } = line;
        const maxWait = deadline - deps.now();
        const wait =
            maxWait < own()
                ? "full"
                : ((await deps.reserveShared?.(slotKey, spacingMs, maxWait, own())) ?? own());
        if (wait === "full" || deps.now() + wait > deadline) {
            throw new WebSearchUnavailableError("failed");
        }
        // Kept for shared turns too, so pacing carries on if Redis goes away.
        // Unless a refusal has put it further off meanwhile.
        line.nextAt = Math.max(line.nextAt, deps.now() + wait + spacingMs);
        return wait;
    }

    /**
     * Searches take their turns one at a time, each after the one before it
     * has gone: a canceled answer then leaves no turns behind that nobody
     * uses, and a limit learned meanwhile holds for all that still wait.
     */
    async function waitForTurn(
        line: Line,
        slotKey: string,
        deadline: number,
        signal: AbortSignal | undefined,
    ): Promise<void> {
        if (deps.now() + line.waiting * line.spacingMs > deadline) {
            throw new WebSearchUnavailableError("failed");
        }
        line.waiting++;
        const turn = line.last.then(async () => {
            signal?.throwIfAborted();
            const wait = await takeTurn(line, slotKey, deadline);
            if (wait > 0) await deps.sleep(wait, signal);
        });
        const last = turn
            .catch(() => {})
            .then(() => {
                // A settled promise would keep the request that made it alive.
                if (line.last === last) line.last = NOBODY;
            });
        line.last = last;
        try {
            await unlessAborted(turn, signal);
        } finally {
            line.waiting--;
        }
    }

    async function searchWith<Key extends string | null>(
        service: SearchService<Key>,
        slotKey: string,
        apiKey: Key,
        query: string,
        signal: AbortSignal | undefined,
    ): Promise<WebSearchResult[]> {
        const { requestSpacingMs } = service;
        let line = lines.get(slotKey);
        if (!line && requestSpacingMs) {
            line = { spacingMs: requestSpacingMs, nextAt: 0, waiting: 0, last: NOBODY };
            lines.set(slotKey, line);
        }
        const deadline = deps.now() + MAX_QUEUE_WAIT_MS;
        if (line) await waitForTurn(line, slotKey, deadline, signal);

        let headers = new Headers();
        let retryAfter: number | null | undefined;
        const send = async () => {
            try {
                return await request();
            } catch (error) {
                retryAfter =
                    error instanceof SearchApiError
                        ? service.retryAfterMs?.(error.apiCode, headers)
                        : null;
                // Holds back every search with this key, in other processes
                // too: they take their turns after the next one here.
                if (line && retryAfter) {
                    line.nextAt = Math.max(line.nextAt, deps.now() + retryAfter);
                }
                throw error;
            }
        };
        const request = () =>
            service.search(query.slice(0, service.maxQueryChars), apiKey, {
                fetch: async (...args) => {
                    const response = await deps.fetch(...args);
                    headers = response.headers;
                    const stated = service.statedSpacingMs?.(headers);
                    if (line && stated) {
                        // The last turn was given out with the old spacing.
                        line.nextAt += Math.max(0, stated - line.spacingMs);
                        line.spacingMs = stated;
                    }
                    return response;
                },
                signal,
            });
        try {
            try {
                return await send();
            } catch (error) {
                if (!line || !retryAfter || signal?.aborted) throw error;
                try {
                    await waitForTurn(line, slotKey, deadline, signal);
                } catch {
                    // No turn left in time: the refusal is what went wrong.
                    throw error;
                }
                return await send();
            }
        } catch (error) {
            if (signal?.aborted) throw error;
            const rejected =
                error instanceof SearchApiError &&
                (service.rejectedStatuses.includes(error.status) ||
                    (error.apiCode !== undefined &&
                        !!service.rejectedCodes?.includes(error.apiCode)));
            throw new WebSearchUnavailableError(rejected ? "rejected" : "failed", {
                cause: error,
            });
        }
    }

    return async function searchWeb(
        query: string,
        options: { account: WebSearchAccount | null; signal?: AbortSignal },
    ): Promise<WebSearchResult[]> {
        const { account, signal } = options;
        if (!account) throw new WebSearchUnavailableError("not_configured");
        if (account.apiKey !== null) {
            return searchWith(
                SEARCH_SERVICES[account.backend],
                account.apiKey,
                account.apiKey,
                query,
                signal,
            );
        }
        try {
            return await searchWith(
                KEYLESS_SEARCH_SERVICES[account.backend],
                `keyless:${account.backend}`,
                null,
                query,
                signal,
            );
        } catch (error) {
            if (signal?.aborted || !account.fallback) throw error;
            return searchWeb(query, { account: account.fallback, signal });
        }
    };
}

export const searchWeb = createWebSearch({
    fetch,
    now: Date.now,
    sleep: (ms, signal) => sleep(ms, undefined, { signal }),
    reserveShared: reserveSharedSlot,
});
