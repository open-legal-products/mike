import { beforeEach, describe, expect, it, vi } from "vitest";

const { evalScript, redisEnabled, connected } = vi.hoisted(() => ({
    evalScript: vi.fn(),
    connected: vi.fn(async () => true),
    redisEnabled: vi.fn(() => true),
}));
vi.mock("../../dbq/driver", () => ({ redisEnabled }));
vi.mock("../../queue/connection", async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getRedisProducerConnection: () => ({ eval: evalScript }),
    waitForRedisProducer: connected,
}));

import { createWebSearch } from "../search";

const account = { backend: "brave", apiKey: "brave-key" } as const;

let clock = 0;

async function harness() {
    vi.resetModules();
    clock = 1_000_000;
    const { reserveSharedSlot } = await import("../sharedSlots.js");
    const sleep = vi.fn(async (_ms: number, _signal?: AbortSignal) => {});
    const fetch = vi.fn(async () => new Response(JSON.stringify({ web: { results: [] } })));
    const search = createWebSearch({
        fetch: fetch as never,
        now: () => clock,
        sleep,
        reserveShared: reserveSharedSlot,
    });
    return { search: (signal?: AbortSignal) => search("s172", { account, signal }), sleep, fetch };
}
const slept = (sleep: { mock: { calls: unknown[][] } }) => sleep.mock.calls.map(([ms]) => ms);

beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    evalScript.mockReset();
    redisEnabled.mockReturnValue(true);
    connected.mockResolvedValue(true);
});

describe("search pacing shared through Redis", () => {
    it("holds the other processes back too after a refusal, by the limit it stated", async () => {
        evalScript.mockImplementation(async (...args: unknown[]) => args.at(-1));
        const { search, fetch } = await harness();
        fetch.mockResolvedValueOnce(
            new Response(JSON.stringify({ error: { code: "RATE_LIMITED" } }), {
                status: 429,
                headers: { "x-ratelimit-limit": "1, 0", "x-ratelimit-reset": "2, 0" },
            }),
        );
        await search();
        // Spacing, longest wait, not before.
        expect(evalScript.mock.calls.map((args) => args.slice(-3))).toEqual([
            [22, 10_000, 0], [1_100, 10_000, 2_000],
        ]);
    });

    it("waits for the turn Redis gives, though this process has not searched", async () => {
        evalScript.mockResolvedValue(3_300);
        const { search, sleep, fetch } = await harness();
        await search();
        expect(slept(sleep)).toEqual([3_300]);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(evalScript.mock.calls)).not.toContain("brave-key");
    });

    it("gives up without searching when every turn within reach is taken", async () => {
        evalScript.mockResolvedValue(-1);
        const { search, fetch } = await harness();
        await expect(search()).rejects.toMatchObject({ code: "failed" });
        expect(fetch).not.toHaveBeenCalled();
    });

    it("paces in this process while Redis is unreachable, asking it only once", async () => {
        evalScript.mockRejectedValue(new Error("Stream isn't writeable"));
        const { search, sleep } = await harness();
        for (let i = 0; i < 3; i++) await search();
        expect(slept(sleep)).toEqual([22, 44]);
        expect(evalScript).toHaveBeenCalledTimes(1);
    });

    it("keeps its distance from the last shared turn when Redis goes away", async () => {
        evalScript.mockResolvedValueOnce(2_000).mockRejectedValue(new Error("Connection is closed."));
        const { search, sleep } = await harness();
        await search();
        await search();
        expect(slept(sleep)).toEqual([2_000, 2_022]);
    });

    it("asks Redis nothing when it is not in use", async () => {
        redisEnabled.mockReturnValue(false);
        const { search, sleep } = await harness();
        await search();
        await search();
        expect(slept(sleep)).toEqual([22]);
        expect(evalScript).not.toHaveBeenCalled();
    });

    it("asks for a turn after those it gave out while Redis was away", async () => {
        redisEnabled.mockReturnValue(false);
        const { search, sleep } = await harness();
        await Promise.all([search(), search(), search()]);
        redisEnabled.mockReturnValue(true);
        evalScript.mockImplementation(async (...args: unknown[]) => args.at(-1));
        clock += 10;
        await search();
        // Three turns, 22 ms apart, of which the first began 10 ms ago.
        expect(slept(sleep)).toEqual([22, 44, 56]);
    });

    it("paces in this process when no connection is made in time", async () => {
        connected.mockResolvedValue(false);
        const { search, sleep } = await harness();
        await search();
        await search();
        expect(slept(sleep)).toEqual([22]);
        expect(evalScript).not.toHaveBeenCalled();
        expect(connected).toHaveBeenCalledTimes(1);
    });

    it("paces in this process once Redis answers late, and takes no second turn from it", async () => {
        evalScript.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(0), 200)));
        const { search, sleep } = await harness();
        await search();
        await search();
        expect(evalScript).toHaveBeenCalledTimes(1);
        expect(slept(sleep)).toEqual([22]);
    });

    it("counts the wait for the searches ahead towards the limit", async () => {
        const { search } = await harness();
        evalScript.mockImplementation(async (...args: unknown[]) => {
            clock += 4_000;
            return args.at(-1);
        });
        const settled = await Promise.allSettled([search(), search(), search(), search()]);
        expect(settled.map(({ status }) => status)).toEqual([
            "fulfilled", "fulfilled", "rejected", "rejected",
        ]);
        // The third's answer came after its ten seconds; the fourth never asked.
        expect(evalScript.mock.calls.map((args) => args.at(-2))).toEqual([10_000, 6_000, 2_000]);
    });

    it("takes no turn for a search canceled while it queued", async () => {
        evalScript.mockResolvedValue(0);
        const { search, fetch } = await harness();
        const canceled = new AbortController();
        const [first, second, third] = [search(), search(canceled.signal), search()];
        canceled.abort();
        await expect(second).rejects.toThrow();
        await Promise.all([first, third]);
        expect(evalScript).toHaveBeenCalledTimes(2);
        expect(fetch).toHaveBeenCalledTimes(2);
    });
});
