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
        expect(slept(sleep)).toEqual([1_100, 2_200]);
        expect(evalScript).toHaveBeenCalledTimes(1);
    });

    it("keeps its distance from the last shared turn when Redis goes away", async () => {
        evalScript.mockResolvedValueOnce(2_000).mockRejectedValue(new Error("Connection is closed."));
        const { search, sleep } = await harness();
        await search();
        await search();
        expect(slept(sleep)).toEqual([2_000, 3_100]);
    });

    it("asks Redis nothing when it is not in use", async () => {
        redisEnabled.mockReturnValue(false);
        const { search, sleep } = await harness();
        await search();
        await search();
        expect(slept(sleep)).toEqual([1_100]);
        expect(evalScript).not.toHaveBeenCalled();
    });

    it("asks for a turn after those it gave out while Redis was away", async () => {
        redisEnabled.mockReturnValue(false);
        const { search, sleep } = await harness();
        await Promise.all([search(), search(), search()]);
        redisEnabled.mockReturnValue(true);
        evalScript.mockImplementation(async (...args: unknown[]) => args.at(-1));
        clock += 100;
        await search();
        // Three turns, 1.1 s apart, of which the first began 100 ms ago.
        expect(slept(sleep)).toEqual([1_100, 2_200, 3_200]);
    });

    it("paces in this process when no connection is made in time", async () => {
        connected.mockResolvedValue(false);
        const { search, sleep } = await harness();
        await search();
        await search();
        expect(slept(sleep)).toEqual([1_100]);
        expect(evalScript).not.toHaveBeenCalled();
        expect(connected).toHaveBeenCalledTimes(1);
    });

    it("paces in this process once Redis answers late, and takes no second turn from it", async () => {
        evalScript.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(0), 200)));
        const { search, sleep } = await harness();
        await search();
        await search();
        expect(evalScript).toHaveBeenCalledTimes(1);
        expect(slept(sleep)).toEqual([1_100]);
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
        // 2 s were left for the third, whose turn was 2.2 s away: not asked.
        expect(evalScript.mock.calls.map((args) => args.at(-2))).toEqual([10_000, 6_000]);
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
