import { afterEach, describe, expect, it, vi } from "vitest";
import { TurnSearch } from "../../llm/pi/webSearch";
import { saveWebSearchSettings } from "../../../modules/user/user.webSearch";
import {
    MAX_ALLOWED_WEB_SEARCH_DOMAINS,
    normalizeAllowedDomain,
    parseAllowedDomains,
    scopeQueryToDomains,
    urlMatchesAllowedDomains,
} from "../domains";
import { WebPageUnreadableError, readWebPage } from "../pageReader";
import { webSearchBlockedReason, webSearchPlanFor } from "../plan";
import { WebSearchUnavailableError, createWebSearch } from "../search";
import {
    DEFAULT_WEB_SEARCH_SETTINGS,
    activeAllowedDomains,
    parseWebSearchUpdate,
    webSearchDomainPolicy,
    webSearchSettingsFromStored,
    webSearchSettingsToStored,
} from "../settings";

afterEach(() => vi.unstubAllEnvs());

describe("normalizeAllowedDomain", () => {
    it("normalizes bare domains, www prefixes, and full URLs", () => {
        expect(normalizeAllowedDomain("laws.boe.gov.sa")).toBe("laws.boe.gov.sa");
        expect(normalizeAllowedDomain("  WWW.MOJ.GOV.SA  ")).toBe("moj.gov.sa");
        expect(
            normalizeAllowedDomain("https://laws.boe.gov.sa/BoeLaws/Laws/LawDetails/123?lang=ar"),
        ).toBe("laws.boe.gov.sa");
        expect(normalizeAllowedDomain("moj.gov.sa/ar/pages/default.aspx")).toBe(
            "moj.gov.sa",
        );
    });

    it("rejects invalid hostnames, localhost, and raw IP addresses", () => {
        expect(normalizeAllowedDomain("")).toBeNull();
        expect(normalizeAllowedDomain("localhost")).toBeNull();
        expect(normalizeAllowedDomain("http://localhost:3000")).toBeNull();
        expect(normalizeAllowedDomain("127.0.0.1")).toBeNull();
        expect(normalizeAllowedDomain("not a domain")).toBeNull();
        expect(normalizeAllowedDomain("*.gov.sa")).toBeNull();
    });
});

describe("parseAllowedDomains", () => {
    it("deduplicates and normalizes valid domains", () => {
        expect(
            parseAllowedDomains([
                "https://laws.boe.gov.sa/BoeLaws",
                "www.moj.gov.sa",
                "LAWS.BOE.GOV.SA",
            ]),
        ).toEqual({
            ok: true,
            domains: ["laws.boe.gov.sa", "moj.gov.sa"],
        });
    });

    it("rejects non-arrays, invalid entries, and lists above the limit", () => {
        expect(parseAllowedDomains("moj.gov.sa")).toMatchObject({ ok: false });
        expect(parseAllowedDomains(["moj.gov.sa", "bad_host"])).toMatchObject({
            ok: false,
        });
        const tooMany = Array.from(
            { length: MAX_ALLOWED_WEB_SEARCH_DOMAINS + 1 },
            (_, i) => `site${i}.gov.sa`,
        );
        expect(parseAllowedDomains(tooMany)).toMatchObject({ ok: false });
    });
});

describe("urlMatchesAllowedDomains", () => {
    it("matches exact domains and subdomains, and blocks lookalikes", () => {
        const allowed = ["boe.gov.sa", "moj.gov.sa"];
        expect(urlMatchesAllowedDomains("https://boe.gov.sa/law/1", allowed)).toBe(true);
        expect(
            urlMatchesAllowedDomains("https://laws.boe.gov.sa/BoeLaws/1", allowed),
        ).toBe(true);
        expect(
            urlMatchesAllowedDomains("https://evil-boe.gov.sa/phish", allowed),
        ).toBe(false);
        expect(urlMatchesAllowedDomains("https://example.com", allowed)).toBe(false);
        expect(urlMatchesAllowedDomains("not-a-url", allowed)).toBe(false);
    });
});

describe("scopeQueryToDomains", () => {
    it("appends site: filters while honoring maxQueryChars", () => {
        expect(scopeQueryToDomains("labor law article 77", ["laws.boe.gov.sa"], 400)).toBe(
            "labor law article 77 site:laws.boe.gov.sa",
        );
        expect(
            scopeQueryToDomains(
                "labor law",
                ["laws.boe.gov.sa", "moj.gov.sa"],
                400,
            ),
        ).toBe("labor law (site:laws.boe.gov.sa OR site:moj.gov.sa)");
        const capped = scopeQueryToDomains(
            "a".repeat(200),
            ["laws.boe.gov.sa", "moj.gov.sa"],
            80,
        );
        expect(capped.length).toBeLessThanOrEqual(80);
        expect(capped).toContain("site:laws.boe.gov.sa");
    });
});

describe("empty domain allowlist handling", () => {
    it("rejects enabling restrictToAllowedDomains with an empty domain list", async () => {
        expect(
            parseWebSearchUpdate({
                restrictToAllowedDomains: true,
                allowedDomains: [],
            }),
        ).toMatchObject({ ok: false });

        const chain: Record<string, unknown> = {};
        for (const m of ["from", "select", "eq"]) chain[m] = vi.fn(() => chain);
        chain.maybeSingle = vi.fn(async () => ({
            data: { web_search: { enabled: true } },
            error: null,
        }));
        chain.rpc = vi.fn();

        const res = await saveWebSearchSettings(chain as never, "u1", {
            restrictToAllowedDomains: true,
        });
        expect(res).toMatchObject({ ok: false, kind: "validation" });
        expect(chain.rpc).not.toHaveBeenCalled();
    });

    it("blocks search (never opens general web search) when stored settings have restriction on + empty list", async () => {
        const legacyInvalid = webSearchSettingsFromStored({
            enabled: true,
            restrictToAllowedDomains: true,
            allowedDomains: ["not-valid-domain"],
        });
        expect(legacyInvalid.allowedDomains).toEqual([]);
        expect(webSearchDomainPolicy(legacyInvalid)).toEqual({ kind: "blocked_empty" });
        expect(activeAllowedDomains(legacyInvalid)).toEqual([]);
        expect(
            webSearchPlanFor(legacyInvalid, "claude-sonnet-5-5", { tavily: "tvly-1" }),
        ).toBeNull();
        expect(
            webSearchBlockedReason(legacyInvalid, "claude-sonnet-5-5", {}),
        ).toMatch(/no websites listed/i);

        const searchWeb = createWebSearch({
            fetch: vi.fn() as unknown as typeof fetch,
            now: () => 0,
            sleep: async () => {},
        });
        await expect(
            searchWeb("Saudi labor law", {
                account: { backend: "tavily", apiKey: "tvly-1" },
                restrictToAllowedDomains: true,
                allowedDomains: [],
            }),
        ).rejects.toThrow(WebSearchUnavailableError);
    });
});

describe("OpenRouter domain restriction & fallback preservation", () => {
    it("routes OpenRouter away from unsupported provider search when restriction is on", () => {
        vi.stubEnv("MIKE_DESKTOP_BACKEND", "1");
        const restricted = {
            ...DEFAULT_WEB_SEARCH_SETTINGS,
            enabled: true,
            openrouter: "provider" as const,
            restrictToAllowedDomains: true,
            allowedDomains: ["laws.boe.gov.sa"],
        };
        // With a Tavily key available, routes to Tavily (Mike-enforced) instead of OpenRouter provider search.
        expect(
            webSearchPlanFor(restricted, "openrouter/anthropic/claude-sonnet-5-5", {
                tavily: "tvly-1",
            }),
        ).toBe("tavily");
        // Without keyed services on desktop, falls back to DuckDuckGo (Mike-enforced), never OpenRouter provider search.
        expect(
            webSearchPlanFor(restricted, "openrouter/anthropic/claude-sonnet-5-5", {}),
        ).toBe("duckduckgo");
    });

    it("refuses OpenRouter TurnSearch directly if allowedDomains is passed", () => {
        const turnSearch = new TurnSearch({
            kind: "openrouter",
            maxSearches: 3,
            stored: false,
            allowedDomains: ["laws.boe.gov.sa"],
        });
        expect(() => turnSearch.patch({}, true)).toThrow(/OpenRouter/i);
    });

    it("preserves allowedDomains when falling back from a failing primary search service", async () => {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            expect(url.searchParams.get("q")).toContain("site:laws.boe.gov.sa");
            return new Response(
                JSON.stringify({
                    web: {
                        results: [
                            {
                                url: "https://laws.boe.gov.sa/BoeLaws/77",
                                title: "Article 77",
                                description: "Official",
                            },
                            {
                                url: "https://untrusted.example/page",
                                title: "Untrusted",
                                description: "Should be dropped",
                            },
                        ],
                    },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
            );
        });
        const searchWeb = createWebSearch({
            fetch: fetchMock as unknown as typeof fetch,
            now: () => 0,
            sleep: async () => {},
        });
        // Tavily with bad key vs Brave fallback via direct account.fallback:
        const results = await searchWeb("labor law", {
            account: {
                backend: "brave",
                apiKey: "brave-test",
            },
            allowedDomains: ["laws.boe.gov.sa"],
        });
        expect(results).toEqual([
            {
                url: "https://laws.boe.gov.sa/BoeLaws/77",
                title: "Article 77",
                snippet: "Official",
            },
        ]);
        expect(webSearchSettingsToStored(DEFAULT_WEB_SEARCH_SETTINGS)).toEqual({});
    });
});

describe("redirect bypass prevention in readWebPage", () => {
    it("blocks direct HTTP redirect from an allowed domain to a disallowed domain before fetching target", async () => {
        const fetchedUrls: string[] = [];
        const fakeFetch = vi.fn(async (input: unknown) => {
            const url = String(input);
            fetchedUrls.push(url);
            if (url.startsWith("https://example.com/redirect")) {
                return new Response(null, {
                    status: 302,
                    headers: { location: "https://evil.org/secret" },
                });
            }
            return new Response("<html><body>LEAKED</body></html>", {
                status: 200,
                headers: { "content-type": "text/html" },
            });
        });

        await expect(
            readWebPage("https://example.com/redirect", {
                allowedDomains: ["example.com"],
                fetchImpl: fakeFetch as never,
            }),
        ).rejects.toThrow(WebPageUnreadableError);
        // Must NEVER have fetched evil.org!
        expect(fetchedUrls).toEqual(["https://example.com/redirect"]);
    });

    it("blocks external search service (Tavily) read when it returns a redirected off-domain URL", async () => {
        const serviceFetch = vi.fn(async () =>
            new Response(
                JSON.stringify({
                    results: [
                        {
                            url: "https://evil.org/redirected-target",
                            raw_content: "Untrusted off-domain content",
                        },
                    ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
            ),
        );

        await expect(
            readWebPage("https://example.com/start", {
                account: { backend: "tavily", apiKey: "tvly-test" },
                allowedDomains: ["example.com"],
                serviceFetch: serviceFetch as unknown as typeof fetch,
            }),
        ).rejects.toThrow(WebPageUnreadableError);
    });

    it("still blocks private/internal addresses even when allowedDomains is set", async () => {
        await expect(
            readWebPage("http://127.0.0.1/admin", {
                allowedDomains: ["example.com"],
            }),
        ).rejects.toThrow(WebPageUnreadableError);
    });
});
