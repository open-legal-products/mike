import { setTimeout as sleep } from "node:timers/promises";

import { AppError } from "../appError";
import { SearchApiError } from "./http";
import { KEYLESS_SEARCH_SERVICES, SEARCH_SERVICES } from "./services";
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
};

/** The pace of the searches that share a limit: a key's, or a keyless service's. */
type Pace = {
    spacingMs: number;
    /** When the next search may go. */
    nextAt: number;
};

export function createWebSearch(deps: Deps) {
    // Keyed by API key, or by the service for one without a key.
    const paces = new Map<string, Pace>();

    async function waitForTurn(pace: Pace, deadline: number, signal?: AbortSignal) {
        const now = deps.now();
        const turn = Math.max(now, pace.nextAt);
        if (turn > deadline) throw new WebSearchUnavailableError("failed");
        pace.nextAt = turn + pace.spacingMs;
        if (turn > now) await deps.sleep(turn - now, signal);
    }

    async function searchWith<Key extends string | null>(
        service: SearchService<Key>,
        slotKey: string,
        apiKey: Key,
        query: string,
        signal: AbortSignal | undefined,
    ): Promise<WebSearchResult[]> {
        const { requestSpacingMs } = service;
        let pace = paces.get(slotKey);
        if (!pace && requestSpacingMs) {
            pace = { spacingMs: requestSpacingMs, nextAt: 0 };
            paces.set(slotKey, pace);
        }
        const deadline = deps.now() + MAX_QUEUE_WAIT_MS;
        if (pace) await waitForTurn(pace, deadline, signal);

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
                // Holds back every later search with this key.
                if (pace && retryAfter) {
                    pace.nextAt = Math.max(pace.nextAt, deps.now() + retryAfter);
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
                    if (pace && stated) {
                        // The last turn was given out with the old spacing.
                        pace.nextAt += Math.max(0, stated - pace.spacingMs);
                        pace.spacingMs = stated;
                    }
                    return response;
                },
                signal,
            });
        try {
            try {
                return await send();
            } catch (error) {
                if (!pace || !retryAfter || signal?.aborted) throw error;
                try {
                    await waitForTurn(pace, deadline, signal);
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
});
