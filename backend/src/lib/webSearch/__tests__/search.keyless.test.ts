import { describe, expect, it, vi } from "vitest";

const ddg = vi.hoisted(() => ({ search: vi.fn() }));

vi.mock("../duckduckgo", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../duckduckgo")>();
    return { ...actual, duckduckgo: { ...actual.duckduckgo, search: ddg.search } };
});

import { DuckDuckGoSearchError } from "../duckduckgo";
import { createWebSearch } from "../search";

const PAGE = { url: "https://law.test/a", title: "Act A", snippet: "About A." };

function harness(responses: Response[] = []) {
    const fetch = vi.fn(async (_url: unknown, _init?: unknown) => responses.shift()!);
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
    const search = createWebSearch({ fetch: fetch as never, now: () => 1_000_000, sleep });
    return { search, fetch, sleep };
}

const duckduckgo = { account: { backend: "duckduckgo", apiKey: null } } as const;

describe("Mike's web search with a keyless service", () => {
    it("searches without a key and spaces out parallel requests", async () => {
        ddg.search.mockReset().mockResolvedValue([PAGE]);
        const { search, fetch, sleep } = harness();

        const results = await Promise.all([search("one", duckduckgo), search("two", duckduckgo)]);

        expect(results).toEqual([[PAGE], [PAGE]]);
        expect(ddg.search).toHaveBeenCalledWith("one", null, expect.anything());
        expect(fetch).not.toHaveBeenCalled();
        expect(sleep).toHaveBeenCalledOnce();
        expect(sleep).toHaveBeenCalledWith(2_000, undefined);
    });

    it("reports a block as unavailable, with the kind on its cause", async () => {
        ddg.search.mockReset().mockRejectedValue(new DuckDuckGoSearchError("blocked"));
        const { search } = harness();

        await expect(search("q", duckduckgo)).rejects.toMatchObject({
            code: "failed",
            kind: "web_search.failed",
            cause: { failure: "blocked" },
        });
    });

    it("falls back to the saved Brave key when DuckDuckGo fails", async () => {
        ddg.search.mockReset().mockRejectedValue(new DuckDuckGoSearchError("parse"));
        const { search, fetch } = harness([
            new Response(
                JSON.stringify({
                    web: { results: [{ url: PAGE.url, title: PAGE.title, description: PAGE.snippet }] },
                }),
                { status: 200 },
            ),
        ]);

        const results = await search("q", {
            account: {
                backend: "duckduckgo",
                apiKey: null,
                fallback: { backend: "brave", apiKey: "brave-key" },
            },
        });

        expect(results).toEqual([PAGE]);
        const [, init] = fetch.mock.calls[0] as [URL, RequestInit];
        expect(init.headers).toMatchObject({ "x-subscription-token": "brave-key" });
    });

    it("does not fall back once the turn is aborted", async () => {
        const controller = new AbortController();
        ddg.search.mockReset().mockImplementation(async () => {
            controller.abort();
            throw new Error("aborted");
        });
        const { search, fetch } = harness();

        await expect(
            search("q", {
                account: {
                    backend: "duckduckgo",
                    apiKey: null,
                    fallback: { backend: "brave", apiKey: "k" },
                },
                signal: controller.signal,
            }),
        ).rejects.toThrow("aborted");
        expect(fetch).not.toHaveBeenCalled();
    });
});
