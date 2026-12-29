import { fetchJson } from "./http";
import { MAX_SEARCH_RESULTS, text, webResults } from "./results";
import type { SearchService } from "./types";

const BRAVE_SEARCH_URL = "https://api.search.brave.com/res/v1/web/search";

type BraveResult = {
    url?: unknown;
    title?: unknown;
    description?: unknown;
    extra_snippets?: unknown;
};

const ENTITIES: Record<string, string> = {
    "&amp;": "&",
    "&lt;": "<",
    "&gt;": ">",
    "&quot;": '"',
    "&#x27;": "'",
    "&#39;": "'",
};

const decoded = (value: unknown) =>
    text(value).replace(/&(?:amp|lt|gt|quot|#x27|#39);/g, (entity) => ENTITIES[entity]!);

const snippetOf = (result: BraveResult) =>
    [
        decoded(result.description),
        ...(Array.isArray(result.extra_snippets)
            ? result.extra_snippets.map(decoded)
            : []),
    ]
        .filter(Boolean)
        .join(" … ");

// Requests a second on Brave's Search plan (its pricing page, December 2026).
// Keys differ: older free ones were held to one a second. Every answer states
// the key's own limit, so this is only for the first requests with a key.
const PLAN_REQUESTS_PER_SECOND = 50;

/** A tenth wider than the limit, as requests do not all take equally long to arrive. */
const spacingFor = (requestsPerSecond: number) => Math.ceil(1_100 / requestsPerSecond);

/**
 * The per-second values of a rate limit header: the plan's comes first, then
 * the month's, then the organization's if it has set one. 0 means no limit.
 */
const perSecond = (headers: Headers, name: string) => {
    const [plan, , organization] = (headers.get(name) ?? "").split(",").map(Number);
    return [plan, organization].filter((value): value is number => !!value && value > 0);
};

export const brave: SearchService = {
    maxQueryChars: 400,
    // Brave answers 422 for an invalid subscription token and 402 for one out
    // of credit. A 429 is the per-second limit or the month's.
    rejectedStatuses: [401, 402, 403, 422],
    rejectedCodes: ["QUOTA_LIMITED"],
    requestSpacingMs: spacingFor(PLAN_REQUESTS_PER_SECOND),
    statedSpacingMs(headers) {
        const limits = perSecond(headers, "x-ratelimit-limit");
        return limits.length ? spacingFor(Math.min(...limits)) : null;
    },
    retryAfterMs(apiCode, headers) {
        if (apiCode !== "RATE_LIMITED") return null;
        // Whole seconds, and the window is one second long.
        return Math.max(1, ...perSecond(headers, "x-ratelimit-reset")) * 1_000;
    },

    async search(query, apiKey, deps) {
        const url = new URL(BRAVE_SEARCH_URL);
        url.searchParams.set("q", query);
        url.searchParams.set("count", String(MAX_SEARCH_RESULTS));
        url.searchParams.set("extra_snippets", "true");
        url.searchParams.set("text_decorations", "false");
        const body = await fetchJson(
            url,
            { headers: { accept: "application/json", "x-subscription-token": apiKey } },
            deps,
        );
        const web = body.web as { results?: unknown } | undefined;
        return webResults<BraveResult>(web?.results, (r) => ({
            title: decoded(r.title),
            snippet: snippetOf(r),
        }));
    },
};
