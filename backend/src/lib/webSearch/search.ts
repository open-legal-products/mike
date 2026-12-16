import { setTimeout as sleep } from "node:timers/promises";

import { AppError } from "../appError";
import { scopeQueryToDomains, urlMatchesAllowedDomains } from "./domains";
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

export function createWebSearch(deps: Deps) {
    // Keyed by API key, or by the service for one without a key.
    const nextSlotAt = new Map<string, number>();

    async function waitForSlot(
        slotKey: string,
        spacingMs: number,
        signal?: AbortSignal,
    ) {
        const now = deps.now();
        const slot = Math.max(now, nextSlotAt.get(slotKey) ?? now);
        if (slot - now > MAX_QUEUE_WAIT_MS) {
            throw new WebSearchUnavailableError("failed");
        }
        nextSlotAt.set(slotKey, slot + spacingMs);
        if (slot > now) await deps.sleep(slot - now, signal);
    }

    async function searchWith<Key extends string | null>(
        service: SearchService<Key>,
        slotKey: string,
        apiKey: Key,
        query: string,
        signal: AbortSignal | undefined,
        allowedDomains?: readonly string[],
    ): Promise<WebSearchResult[]> {
        if (service.requestSpacingMs) {
            await waitForSlot(slotKey, service.requestSpacingMs, signal);
        }
        const scopedQuery =
            allowedDomains?.length && !service.supportsDomainFilter
                ? scopeQueryToDomains(query, allowedDomains, service.maxQueryChars)
                : query.slice(0, service.maxQueryChars);
        try {
            const results = await service.search(
                scopedQuery,
                apiKey,
                { fetch: deps.fetch, signal, allowedDomains },
            );
            return allowedDomains?.length
                ? results.filter((result) =>
                      urlMatchesAllowedDomains(result.url, allowedDomains),
                  )
                : results;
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
        options: {
            account: WebSearchAccount | null;
            signal?: AbortSignal;
            allowedDomains?: readonly string[];
            restrictToAllowedDomains?: boolean;
        },
    ): Promise<WebSearchResult[]> {
        const { account, signal, allowedDomains, restrictToAllowedDomains } = options;
        if (restrictToAllowedDomains && !allowedDomains?.length) {
            throw new WebSearchUnavailableError("not_configured");
        }
        if (!account) throw new WebSearchUnavailableError("not_configured");
        if (account.apiKey !== null) {
            return searchWith(
                SEARCH_SERVICES[account.backend],
                account.apiKey,
                account.apiKey,
                query,
                signal,
                allowedDomains,
            );
        }
        try {
            return await searchWith(
                KEYLESS_SEARCH_SERVICES[account.backend],
                `keyless:${account.backend}`,
                null,
                query,
                signal,
                allowedDomains,
            );
        } catch (error) {
            if (signal?.aborted || !account.fallback) throw error;
            return searchWeb(query, {
                account: account.fallback,
                signal,
                allowedDomains,
            });
        }
    };
}

export const searchWeb = createWebSearch({
    fetch,
    now: Date.now,
    sleep: (ms, signal) => sleep(ms, undefined, { signal }),
});
