import type { SafeSearchType, search } from "duck-duck-scrape";

import { abortable } from "../abortable";
import { AppError } from "../appError";
import {
    reportSearchBackendFailure,
    type SearchBackendFailureKind,
} from "./failureReport";
import { withTimeout } from "./http";
import { MAX_SEARCH_RESULTS, webResults } from "./results";
import type { SearchService } from "./types";

/** Matches the exact version pinned in backend/package.json. */
export const DUCK_DUCK_SCRAPE_VERSION = "2.2.7";

/** The options every DuckDuckGo search uses, the canary's included. */
export const DUCKDUCKGO_SEARCH_OPTIONS = {
    // SafeSearchType.MODERATE, without loading the library to read it.
    safeSearch: -1 as SafeSearchType.MODERATE,
};

const SEARCH_TIMEOUT_MS = 15_000;

/**
 * DuckDuckGo refused or could not be read. The library's own error is not
 * kept as the cause: its message can quote the query.
 */
export class DuckDuckGoSearchError extends AppError {
    constructor(readonly failure: SearchBackendFailureKind) {
        super(
            `web_search.duckduckgo_${failure}`,
            `DuckDuckGo search failed: ${failure}`,
        );
    }
}

const NETWORK_CODE = /^(?:E[A-Z_]+|ERR_[A-Z_]+)$/;

/** The kind of failure behind an error thrown by duck-duck-scrape. */
export function duckDuckGoFailureKind(error: unknown): SearchBackendFailureKind {
    const message = error instanceof Error ? error.message : "";
    // The bot check, and the error page DuckDuckGo serves when it refuses.
    if (/anomaly|server error occurred/i.test(message)) return "blocked";
    // The library reports a failed first request and a page without the
    // search token alike; a bot check is the usual reason for either.
    if (/failed to get the vqd/i.test(message)) return "blocked";
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === "string" && NETWORK_CODE.test(code)) return "network";
    if (/timed? ?out|socket hang up|network/i.test(message)) return "network";
    // Anything else is the page not matching what the library expects.
    return "parse";
}

const ENTITIES: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
};

const decodeEntities = (value: string) =>
    value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
        if (name[0] === "#") {
            const code =
                name[1] === "x" || name[1] === "X"
                    ? parseInt(name.slice(2), 16)
                    : parseInt(name.slice(1), 10);
            return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
        }
        return ENTITIES[name.toLowerCase()] ?? entity;
    });

/** DuckDuckGo marks matched words with <b>; titles arrive with entities. */
const plain = (value: unknown, decode: boolean) => {
    if (typeof value !== "string") return "";
    const text = value.replace(/<\/?b>/gi, "");
    return (decode ? decodeEntities(text) : text).trim();
};

export const duckduckgo: SearchService<null> = {
    maxQueryChars: 400,
    rejectedStatuses: [],
    // DuckDuckGo answers quick successive requests from one address with its
    // bot check, so a person's searches are spaced well apart. The
    // spacing is a cautious guess, not a limit DuckDuckGo has stated.
    requestSpacingMs: 2_000,

    async search(query, _apiKey, deps) {
        const signal = withTimeout(deps.signal, SEARCH_TIMEOUT_MS);
        const failed = (kind: SearchBackendFailureKind) => {
            reportSearchBackendFailure(kind, {
                backend: "duckduckgo",
                libraryVersion: DUCK_DUCK_SCRAPE_VERSION,
            });
            return new DuckDuckGoSearchError(kind);
        };
        let found: Awaited<ReturnType<typeof search>>;
        try {
            // Loaded on the first search: most backends never run one.
            const library = await import("duck-duck-scrape");
            // The library makes its own requests and takes no signal, so the
            // wait is cut short instead.
            found = await abortable(
                library.search(query, DUCKDUCKGO_SEARCH_OPTIONS),
                signal,
            );
        } catch (error) {
            if (deps.signal?.aborted) throw error;
            throw failed(signal.aborted ? "network" : duckDuckGoFailureKind(error));
        }
        if (found.noResults) return [];
        const results = webResults<{ url?: unknown; title?: unknown; description?: unknown }>(
            found.results,
            (result) => ({
                title: plain(result.title, true),
                snippet: plain(result.description, false),
            }),
        );
        // The page said it had results and none could be read: its format
        // has changed under the library.
        if (!results.length) throw failed("parse");
        return results.slice(0, MAX_SEARCH_RESULTS);
    },
};
