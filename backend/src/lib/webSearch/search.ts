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

export function createWebSearch(deps: Deps) {
    // Keyed by API key, or by the service for one without a key.
    const nextSlotAt = new Map<string, number>();

    async function waitForSlot(
        slotKey: string,
        spacingMs: number,
        signal?: AbortSignal,
    ) {
        const shared =
            (await deps.reserveShared?.(slotKey, spacingMs, MAX_QUEUE_WAIT_MS)) ?? null;
        const now = deps.now();
        const wait =
            shared ?? Math.max(0, (nextSlotAt.get(slotKey) ?? now) - now);
        if (wait === "full" || wait > MAX_QUEUE_WAIT_MS) {
            throw new WebSearchUnavailableError("failed");
        }
        // Kept for shared turns too, so pacing carries on if Redis goes away.
        nextSlotAt.set(
            slotKey,
            Math.max(nextSlotAt.get(slotKey) ?? 0, now + wait + spacingMs),
        );
        if (wait > 0) await deps.sleep(wait, signal);
    }

    async function searchWith<Key extends string | null>(
        service: SearchService<Key>,
        slotKey: string,
        apiKey: Key,
        query: string,
        signal: AbortSignal | undefined,
    ): Promise<WebSearchResult[]> {
        if (service.requestSpacingMs) {
            await waitForSlot(slotKey, service.requestSpacingMs, signal);
        }
        try {
            return await service.search(
                query.slice(0, service.maxQueryChars),
                apiKey,
                { fetch: deps.fetch, signal },
            );
        } catch (error) {
            if (signal?.aborted) throw error;
            const rejected =
                error instanceof SearchApiError &&
                service.rejectedStatuses.includes(error.status);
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
