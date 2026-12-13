import { describe, expect, it, vi } from "vitest";
import {
    MAX_ALLOWED_WEB_SEARCH_DOMAINS,
    normalizeAllowedDomain,
    parseAllowedDomains,
    scopeQueryToDomains,
    urlMatchesAllowedDomains,
} from "../domains";
import { createWebSearch } from "../search";
import {
    DEFAULT_WEB_SEARCH_SETTINGS,
    activeAllowedDomains,
    parseWebSearchUpdate,
    webSearchSettingsFromStored,
    webSearchSettingsToStored,
} from "../settings";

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

describe("web search settings with allowedDomains", () => {
    it("parses, stores, and activates allowedDomains only when restricted", () => {
        const parsed = parseWebSearchUpdate({
            restrictToAllowedDomains: true,
            allowedDomains: ["https://laws.boe.gov.sa", "moj.gov.sa"],
        });
        expect(parsed).toEqual({
            ok: true,
            update: {
                restrictToAllowedDomains: true,
                allowedDomains: ["laws.boe.gov.sa", "moj.gov.sa"],
            },
        });

        const full = webSearchSettingsFromStored({
            enabled: true,
            restrictToAllowedDomains: true,
            allowedDomains: ["laws.boe.gov.sa", "moj.gov.sa"],
        });
        expect(activeAllowedDomains(full)).toEqual(["laws.boe.gov.sa", "moj.gov.sa"]);
        expect(
            activeAllowedDomains({ ...full, restrictToAllowedDomains: false }),
        ).toEqual([]);
        expect(webSearchSettingsToStored(DEFAULT_WEB_SEARCH_SETTINGS)).toEqual({});
    });
});

describe("searchWeb domain enforcement", () => {
    it("sends include_domains to Tavily and filters out off-domain results", async () => {
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            expect(body.include_domains).toEqual(["laws.boe.gov.sa"]);
            return new Response(
                JSON.stringify({
                    results: [
                        {
                            url: "https://laws.boe.gov.sa/BoeLaws/1",
                            title: "Saudi Labor Law",
                            content: "Article 77",
                        },
                        {
                            url: "https://random-blog.example/post",
                            title: "Unverified blog",
                            content: "Noise",
                        },
                    ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
            );
        });

        const searchWeb = createWebSearch({
            fetch: fetchMock as unknown as typeof fetch,
            now: () => 0,
            sleep: async () => {},
        });

        const results = await searchWeb("Saudi labor law", {
            account: { backend: "tavily", apiKey: "tvly-test" },
            allowedDomains: ["laws.boe.gov.sa"],
        });
        expect(results).toEqual([
            {
                url: "https://laws.boe.gov.sa/BoeLaws/1",
                title: "Saudi Labor Law",
                snippet: "Article 77",
            },
        ]);
    });

    it("scopes Brave queries with site: and filters out off-domain results", async () => {
        const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
            const url = new URL(String(input));
            expect(url.searchParams.get("q")).toBe(
                "commercial court (site:laws.boe.gov.sa OR site:moj.gov.sa)",
            );
            return new Response(
                JSON.stringify({
                    web: {
                        results: [
                            {
                                url: "https://www.moj.gov.sa/ar/law",
                                title: "MOJ",
                                description: "Official text",
                            },
                            {
                                url: "https://other.example/article",
                                title: "Other",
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

        const results = await searchWeb("commercial court", {
            account: { backend: "brave", apiKey: "brave-test" },
            allowedDomains: ["laws.boe.gov.sa", "moj.gov.sa"],
        });
        expect(results).toEqual([
            {
                url: "https://www.moj.gov.sa/ar/law",
                title: "MOJ",
                snippet: "Official text",
            },
        ]);
    });
});
