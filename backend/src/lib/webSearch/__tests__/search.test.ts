import { describe, expect, it, vi } from "vitest";

import { createWebSearch } from "../search";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers },
    });

/** A 429 as Brave documents it, for a plan of so many requests a second. */
const refused = (code: string, limit = "1, 2000") =>
    json({ type: "ErrorResponse", error: { code, status: 429 } }, 429, {
        "x-ratelimit-limit": limit,
        "x-ratelimit-reset": "1, 1419704",
    });

const BRAVE_RESULTS = {
    web: {
        results: [
            {
                url: "https://www.legislation.gov.uk/ukpga/2006/46/section/172",
                title: "Companies Act 2006, s 172 &amp; s 174",
                description: "Duty to promote the &quot;success&quot; of the company.",
                extra_snippets: ["A director&#x27;s duty..."],
            },
            { url: "javascript:alert(1)", title: "Not a page" },
        ],
    },
};

const brave = { account: { backend: "brave", apiKey: "brave-key" } } as const;

function harness(responses: Response[]) {
    const fetch = vi.fn(async (_url: unknown, _init?: unknown) => responses.shift()!);
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
    const search = createWebSearch({ fetch: fetch as never, now: () => 1_000_000, sleep });
    return { search, fetch, sleep };
}

describe("Mike's web search", () => {
    it("needs a key", async () => {
        const { search, fetch } = harness([]);

        await expect(search("s172", { account: null })).rejects.toMatchObject({
            code: "not_configured",
            // The kind Sentry files it under, carried by the error itself.
            kind: "web_search.not_configured",
        });
        expect(fetch).not.toHaveBeenCalled();
    });

    it("searches Brave with its key, keeps only web pages and decodes entities", async () => {
        const { search, fetch } = harness([json(BRAVE_RESULTS)]);

        const results = await search("directors duties s172", brave);

        expect(results).toEqual([
            {
                url: "https://www.legislation.gov.uk/ukpga/2006/46/section/172",
                title: "Companies Act 2006, s 172 & s 174",
                snippet:
                    "Duty to promote the \"success\" of the company. … A director's duty...",
            },
        ]);
        const [url, init] = fetch.mock.calls[0] as [URL, RequestInit];
        expect(String(url)).toContain("https://api.search.brave.com/res/v1/web/search");
        expect(url.searchParams.get("q")).toBe("directors duties s172");
        expect(init.headers).toMatchObject({ "x-subscription-token": "brave-key" });
        expect(init.redirect).toBe("manual");
    });

    it.each([
        ["tavily", { results: [{ url: "https://law.test/a", title: "Act A", content: "About A." }] }],
        [
            "deepseek",
            {
                results: [
                    { url: "https://law.test/a", title: "Act A", snippet: "A.", summary: "About A." },
                ],
            },
        ],
    ] as const)("searches %s with a bearer key", async (backend, body) => {
        const { search, fetch } = harness([json(body)]);

        const results = await search("act a", { account: { backend, apiKey: "key" } });

        expect(results).toEqual([
            { url: "https://law.test/a", title: "Act A", snippet: "About A." },
        ]);
        const [, init] = fetch.mock.calls[0] as [string, RequestInit];
        expect(init.headers).toMatchObject({ authorization: "Bearer key" });
        expect(JSON.parse(String(init.body))).toMatchObject({ query: "act a" });
    });

    it.each([
        ["brave", 401, "rejected"],
        ["brave", 402, "rejected"],
        ["brave", 422, "rejected"],
        ["brave", 429, "failed"],
        ["tavily", 432, "rejected"],
        ["deepseek", 402, "rejected"],
    ] as const)("reports %s HTTP %s as %s", async (backend, status, code) => {
        const { search } = harness([json({}, status)]);

        await expect(
            search("q", { account: { backend, apiKey: "key" } }),
        ).rejects.toMatchObject({
            code,
            kind: `web_search.${code}`,
            // The API's status rides on the cause as dependency_status.
            cause: { kind: "web_search.api_error", status },
        });
    });

    it("spaces out parallel requests made with the same key", async () => {
        const { search, fetch, sleep } = harness([
            json(BRAVE_RESULTS),
            json(BRAVE_RESULTS),
        ]);
        const signal = new AbortController().signal;

        await Promise.all([
            search("one", brave),
            search("two", { ...brave, signal }),
        ]);

        expect(fetch).toHaveBeenCalledTimes(2);
        expect(sleep).toHaveBeenCalledOnce();
        expect(sleep).toHaveBeenCalledWith(22, signal);
    });

    it.each([
        ["1, 2000", 1_100],
        ["20, 0", 55],
        ["50, 0, 10", 110],
        ["0, 0", 22],
        ["nonsense", 22],
    ])("spaces requests by the limit Brave states: %s", async (limit, spacing) => {
        const { search, sleep } = harness([
            json(BRAVE_RESULTS, 200, { "x-ratelimit-limit": limit }),
            json(BRAVE_RESULTS),
            json(BRAVE_RESULTS),
        ]);
        for (const query of ["one", "two", "three"]) await search(query, brave);
        expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([spacing, 2 * spacing]);
    });

    it("gets a whole answer's searches through on a key of one a second", async () => {
        vi.useFakeTimers();
        try {
            const sent: number[] = [];
            const fetch = vi.fn(async () => {
                const now = Date.now();
                const free = !sent.some((at) => now - at < 1_000);
                if (free) sent.push(now);
                await new Promise((resolve) => setTimeout(resolve, 300));
                return free ? json(BRAVE_RESULTS) : refused("RATE_LIMITED");
            });
            const search = createWebSearch({
                fetch: fetch as never,
                now: Date.now,
                sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
            });
            const all = Promise.allSettled(Array.from({ length: 8 }, () => search("q", brave)));
            await vi.advanceTimersByTimeAsync(20_000);
            expect((await all).map(({ status }) => status)).toEqual(Array(8).fill("fulfilled"));
            expect(fetch).toHaveBeenCalledTimes(15);
        } finally {
            vi.useRealTimers();
        }
    });

    it("tries a request refused for its pace once more, and only once", async () => {
        const { search, fetch, sleep } = harness([refused("RATE_LIMITED"), refused("RATE_LIMITED")]);
        await expect(search("q", brave)).rejects.toMatchObject({
            code: "failed",
            cause: { status: 429 },
        });
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1_100]);
    });

    it("holds the next search back after a second refusal too", async () => {
        const { search, sleep } = harness([
            refused("RATE_LIMITED", "50, 0"), refused("RATE_LIMITED", "50, 0"), json(BRAVE_RESULTS),
        ]);
        await expect(search("q", brave)).rejects.toMatchObject({ code: "failed" });
        sleep.mockClear();
        await search("next", brave);
        expect(sleep.mock.calls[0]![0]).toBeGreaterThanOrEqual(1_000);
    });

    it("keeps a refusal's wait when a turn asked for earlier is given after it", async () => {
        let give = (_wait: number) => {};
        const reserveShared = vi.fn(async (..._args: unknown[]) => 0 as number);
        const sleep = vi.fn(async (_ms: number) => {});
        const responses = [refused("RATE_LIMITED", "50, 0"), json(BRAVE_RESULTS), json(BRAVE_RESULTS)];
        let answer = () => {};
        const fetch = vi.fn(async () => {
            if (fetch.mock.calls.length === 1) await new Promise<void>((resolve) => (answer = resolve));
            return responses.shift()!;
        });
        const search = createWebSearch({
            fetch: fetch as never, now: () => 1_000_000, sleep, reserveShared: reserveShared as never,
        });
        const first = search("first", brave);
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        reserveShared.mockImplementationOnce(() => new Promise((resolve) => (give = resolve)));
        const second = search("second", brave);
        await vi.waitFor(() => expect(reserveShared).toHaveBeenCalledTimes(2));
        answer();
        await new Promise((resolve) => setImmediate(resolve));
        give(22);
        await Promise.all([first, second]);
        // The first's second try: not before the second Brave asked for.
        expect(reserveShared.mock.calls[2]![3]).toBe(1_000);
    });

    it("counts no canceled searches among those that wait", async () => {
        const { search, sleep } = harness([
            json(BRAVE_RESULTS, 200, { "x-ratelimit-limit": "1, 0" }), json(BRAVE_RESULTS), json(BRAVE_RESULTS),
        ]);
        await search("first", brave);
        let wake = () => {};
        sleep.mockImplementationOnce(() => new Promise((resolve) => (wake = resolve)));
        const second = search("second", brave);
        const canceled = new AbortController();
        const batch = Promise.allSettled(Array.from({ length: 9 }, () =>
            search("q", { ...brave, signal: canceled.signal })));
        await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(1));
        canceled.abort();
        await batch;
        const next = search("next", brave);
        wake();
        await expect(Promise.all([second, next])).resolves.toHaveLength(2);
    });

    it("does not try again when the month's requests are used up", async () => {
        const { search, fetch } = harness([refused("QUOTA_LIMITED")]);
        await expect(search("q", brave)).rejects.toMatchObject({ code: "rejected" });
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("leaves no turns behind when an answer is canceled", async () => {
        const { search, fetch, sleep } = harness([json(BRAVE_RESULTS), json(BRAVE_RESULTS)]);
        sleep.mockImplementation((_ms, signal) => new Promise((resolve, reject) => {
            if (!signal) return resolve();
            signal.addEventListener("abort", () => reject(signal.reason));
        }));
        const canceled = new AbortController();
        await search("first", brave);
        const batch = Array.from({ length: 8 }, () =>
            search("q", { ...brave, signal: canceled.signal }));
        const settled = Promise.allSettled(batch);
        await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(1));
        canceled.abort();
        expect((await settled).every(({ status }) => status === "rejected")).toBe(true);
        await search("next", brave);
        expect(fetch).toHaveBeenCalledTimes(2);
        // Only the turn that was being waited for is lost.
        expect(sleep.mock.calls.at(-1)?.[0]).toBe(44);
    });
});
