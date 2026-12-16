/**
 * Domain allowlist helpers for Reference Websites web search.
 *
 * Accepts plain domains (`laws.boe.gov.sa`), `www.`-prefixed domains, or full
 * URLs (`https://laws.boe.gov.sa/BoeLaws/...`) and normalizes them into bare,
 * lowercase hostnames. Subdomains of an allowed domain are also permitted
 * (`laws.moj.gov.sa` matches `moj.gov.sa`).
 */

export const MAX_ALLOWED_WEB_SEARCH_DOMAINS = 25;

// RFC 1035 / 1123 hostname with at least one dot and a valid TLD (letters or punycode).
const VALID_DOMAIN_RE =
    /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9]{2,59})$/;

/**
 * Normalize a single user-entered website or domain into a lowercase hostname,
 * or return null when the input is not a valid public domain.
 */
export function normalizeAllowedDomain(raw: unknown): string | null {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;

    let candidate = trimmed;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
        try {
            candidate = new URL(candidate).hostname;
        } catch {
            return null;
        }
    } else {
        // Strip accidental paths, query strings, ports, or fragments (`moj.gov.sa/ar`).
        candidate = candidate.split(/[/?#]/, 1)[0] ?? "";
        candidate = candidate.replace(/:\d+$/, "");
    }

    const host = candidate.toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");
    if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
        return null;
    }
    if (!VALID_DOMAIN_RE.test(host)) return null;
    return host;
}

/**
 * Validate and deduplicate an array of allowed domains from an API request.
 * Returns `{ ok: false, detail }` on any invalid entry or oversized list.
 */
export function parseAllowedDomains(
    raw: unknown,
): { ok: true; domains: string[] } | { ok: false; detail: string } {
    if (!Array.isArray(raw)) {
        return { ok: false, detail: "allowedDomains must be an array of website domains" };
    }
    if (raw.length > MAX_ALLOWED_WEB_SEARCH_DOMAINS) {
        return {
            ok: false,
            detail: `You can add at most ${MAX_ALLOWED_WEB_SEARCH_DOMAINS} trusted websites.`,
        };
    }
    const seen = new Set<string>();
    const domains: string[] = [];
    for (const item of raw) {
        const normalized = normalizeAllowedDomain(item);
        if (!normalized) {
            return {
                ok: false,
                detail: `Invalid website domain: ${typeof item === "string" ? item.slice(0, 80) : String(item)}`,
            };
        }
        if (!seen.has(normalized)) {
            seen.add(normalized);
            domains.push(normalized);
        }
    }
    return { ok: true, domains };
}

/** Read stored domains leniently, dropping anything malformed. */
export function allowedDomainsFromStored(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const domains: string[] = [];
    for (const item of raw) {
        const normalized = normalizeAllowedDomain(item);
        if (normalized && !seen.has(normalized)) {
            seen.add(normalized);
            domains.push(normalized);
            if (domains.length >= MAX_ALLOWED_WEB_SEARCH_DOMAINS) break;
        }
    }
    return domains;
}

/** True when `url` belongs to one of `allowedDomains` (or any of its subdomains). */
export function urlMatchesAllowedDomains(
    url: string,
    allowedDomains: readonly string[] | null | undefined,
): boolean {
    if (!allowedDomains?.length) return true;
    let host: string;
    try {
        host = new URL(url).hostname.toLowerCase().replace(/\.+$/, "");
    } catch {
        return false;
    }
    return allowedDomains.some(
        (domain) => host === domain || host.endsWith(`.${domain}`),
    );
}

/**
 * Append `site:` filters to a web search query for search engines without a
 * native `include_domains` parameter (Brave, DuckDuckGo, DeepSeek), while
 * staying within `maxQueryChars`.
 */
export function scopeQueryToDomains(
    query: string,
    allowedDomains: readonly string[] | null | undefined,
    maxQueryChars: number,
): string {
    const cleanQuery = query.trim();
    if (!allowedDomains?.length) return cleanQuery.slice(0, maxQueryChars);

    const clauses = allowedDomains.map((domain) => `site:${domain}`);
    const buildFilter = (items: string[]) =>
        items.length === 1 ? items[0] : `(${items.join(" OR ")})`;

    // Fit as many domain clauses as possible while reserving room for the query.
    const minQueryRoom = Math.min(cleanQuery.length, Math.max(24, Math.floor(maxQueryChars / 3)));
    let kept = clauses;
    while (kept.length > 1 && buildFilter(kept).length + 1 + minQueryRoom > maxQueryChars) {
        kept = kept.slice(0, -1);
    }

    const filter = buildFilter(kept);
    const availableForQuery = maxQueryChars - filter.length - 1;
    if (availableForQuery <= 0) return cleanQuery.slice(0, maxQueryChars);
    return `${cleanQuery.slice(0, availableForQuery).trimEnd()} ${filter}`;
}
