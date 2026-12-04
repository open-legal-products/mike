import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const library = vi.hoisted(() => ({ search: vi.fn(), loaded: 0 }));
const report = vi.hoisted(() => ({ reportSearchBackendFailure: vi.fn() }));

vi.mock("duck-duck-scrape", () => {
    library.loaded += 1;
    return {
        SafeSearchType: { STRICT: 0, MODERATE: -1, OFF: -2 },
        search: library.search,
    };
});
vi.mock("../failureReport", () => report);

import {
    DUCK_DUCK_SCRAPE_VERSION,
    DUCKDUCKGO_SEARCH_OPTIONS,
    DuckDuckGoSearchError,
    duckduckgo,
} from "../duckduckgo";
import { MAX_SEARCH_RESULTS } from "../results";

const deps = (signal?: AbortSignal) => ({ fetch: vi.fn() as never, signal });

const result = (n: number) => ({
    title: `Act &amp; Section ${n}`,
    description: `About <b>section</b> ${n} & more`,
    rawDescription: "",
    hostname: "law.test",
    icon: "",
    url: `https://law.test/${n}`,
});

describe("DuckDuckGo search", () => {
    it("loads the scraping library only once a search runs", async () => {
        expect(library.loaded).toBe(0);
        library.search.mockResolvedValue({ noResults: true, vqd: "1", results: [] });

        await duckduckgo.search("q", null, deps());

        expect(library.loaded).toBe(1);
        expect(DUCKDUCKGO_SEARCH_OPTIONS.safeSearch).toBe(
            (await import("duck-duck-scrape")).SafeSearchType.MODERATE,
        );
    });

    beforeEach(() => {
        library.search.mockReset();
        report.reportSearchBackendFailure.mockReset();
    });
    afterEach(() => vi.useRealTimers());

    it("returns web pages in Mike's shape, at most the usual number", async () => {
        library.search.mockResolvedValue({
            noResults: false,
            vqd: "1-2-3",
            results: [
                { ...result(0), url: "javascript:alert(1)" },
                ...Array.from({ length: 12 }, (_, i) => result(i + 1)),
            ],
        });

        const results = await duckduckgo.search("s172 duties", null, deps());

        expect(library.search).toHaveBeenCalledWith("s172 duties", DUCKDUCKGO_SEARCH_OPTIONS);
        expect(results).toHaveLength(MAX_SEARCH_RESULTS);
        expect(results[0]).toEqual({
            url: "https://law.test/1",
            title: "Act & Section 1",
            snippet: "About section 1 & more",
        });
    });

    it("returns nothing when DuckDuckGo found nothing", async () => {
        library.search.mockResolvedValue({ noResults: true, vqd: "1", results: [] });

        await expect(duckduckgo.search("zzz", null, deps())).resolves.toEqual([]);
        expect(report.reportSearchBackendFailure).not.toHaveBeenCalled();
    });

    it.each([
        ["no results at all", []],
        ["none it can read", [{ title: "Untitled", description: "no address" }]],
    ])("reports a changed page format when the page has results and %s are parsed", async (_name, results) => {
        library.search.mockResolvedValue({ noResults: false, vqd: "1", results });

        const failure = await duckduckgo.search("secret matter", null, deps()).catch((caught: unknown) => caught);

        expect(failure).toBeInstanceOf(DuckDuckGoSearchError);
        expect(failure).toMatchObject({ failure: "parse" });
        expect(report.reportSearchBackendFailure).toHaveBeenCalledWith("parse", {
            backend: "duckduckgo",
            libraryVersion: DUCK_DUCK_SCRAPE_VERSION,
        });
    });

    it.each([
        [
            new Error("DDG detected an anomaly in the request, you are likely making requests too quickly."),
            "blocked",
        ],
        [new Error("A server error occurred!"), "blocked"],
        [new Error('Failed to get the VQD for query "secret matter".'), "blocked"],
        [Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }), "network"],
        [Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" }), "network"],
        [new TypeError("Cannot read properties of null (reading '1')"), "parse"],
        [new SyntaxError("Unexpected token < in JSON"), "parse"],
    ] as const)("classifies %s as %s", async (error, kind) => {
        library.search.mockRejectedValue(error);

        const failure = await duckduckgo
            .search("secret matter", null, deps())
            .catch((caught: unknown) => caught);

        expect(failure).toBeInstanceOf(DuckDuckGoSearchError);
        expect(failure).toMatchObject({ failure: kind, kind: `web_search.duckduckgo_${kind}` });
        // The library's message can quote the query, so it is not kept.
        expect((failure as Error).cause).toBeUndefined();
        expect(JSON.stringify(failure)).not.toContain("secret");
        expect((failure as Error).message).not.toContain("secret");
        expect(report.reportSearchBackendFailure).toHaveBeenCalledWith(kind, {
            backend: "duckduckgo",
            libraryVersion: DUCK_DUCK_SCRAPE_VERSION,
        });
    });

    it("gives up on a search that does not answer, as a network failure", async () => {
        vi.useFakeTimers();
        library.search.mockReturnValue(new Promise(() => {}));

        const pending = duckduckgo.search("q", null, deps()).catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(15_000);

        await expect(pending).resolves.toMatchObject({ failure: "network" });
    });

    it("stops waiting when the turn is aborted, without reporting a failure", async () => {
        library.search.mockReturnValue(new Promise(() => {}));
        const controller = new AbortController();

        const pending = duckduckgo.search("q", null, deps(controller.signal));
        controller.abort(new Error("stopped"));

        await expect(pending).rejects.toThrow("stopped");
        expect(report.reportSearchBackendFailure).not.toHaveBeenCalled();
    });

    it("spaces requests out and accepts no key", () => {
        expect(duckduckgo.requestSpacingMs).toBe(2_000);
        expect(duckduckgo.read).toBeUndefined();
    });

    it("names the exact library version pinned in package.json", () => {
        const pkg = JSON.parse(
            readFileSync(join(__dirname, "../../../../package.json"), "utf8"),
        ) as { dependencies: Record<string, string> };
        expect(pkg.dependencies["duck-duck-scrape"]).toBe(DUCK_DUCK_SCRAPE_VERSION);
    });
});
