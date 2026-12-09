import { describe, expect, it } from "vitest";
import {
    everyDay,
    formatMicros,
    formatTokens,
    toApiKeyUsage,
    usagePeriodRange,
} from "./apiKeyUsage";

const row = (key: string, over: Record<string, unknown> = {}) => ({
    key,
    label: key,
    requests: 1,
    input_tokens: 100,
    output_tokens: 20,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_micros: 400,
    ...over,
});

const wire = {
    org_id: null,
    own_only: false,
    from: "2026-12-01T00:00:00.000Z",
    to: "2026-12-08T00:00:00.000Z",
    totals: row("total", { requests: 2 }),
    by_day: [row("2026-12-02"), row("2026-12-05")],
    by_model: [row("claude-sonnet-5-5"), row("ollama/qwen3.6", { cost_micros: null })],
    by_provider: [],
    by_key_source: [],
    by_feature: [],
    by_member: [{ ...row("user-1"), user_id: "user-1", email: "ada@example.com" }],
};

describe("toApiKeyUsage", () => {
    it("reads the server's answer into the page's shape", () => {
        const usage = toApiKeyUsage(wire);
        expect(usage.totals).toMatchObject({ requests: 2, inputTokens: 100, costMicros: 400 });
        expect(usage.byModel[1].costMicros).toBeNull();
        expect(usage.byMember[0]).toMatchObject({ userId: "user-1", email: "ada@example.com" });
    });
});

describe("everyDay", () => {
    it("gives every day of the range a column, empty where nothing happened", () => {
        const days = everyDay(toApiKeyUsage(wire));
        expect(days.map((day) => day.key)).toEqual([
            "2026-12-01",
            "2026-12-02",
            "2026-12-03",
            "2026-12-04",
            "2026-12-05",
            "2026-12-06",
            "2026-12-07",
        ]);
        expect(days[0].requests).toBe(0);
        expect(days[1].requests).toBe(1);
    });
});

describe("formatting", () => {
    it.each([
        [950, "950"],
        [4_800, "4.8K"],
        [1_250_000, "1.3M"],
        [250_000, "250K"],
    ])("writes %i tokens as %s", (tokens, text) => {
        expect(formatTokens(tokens)).toBe(text);
    });

    it("writes micro-dollars as dollars", () => {
        expect(formatMicros(2_500_000)).toBe("$2.50");
        expect(formatMicros(4)).toBe("< $0.01");
        expect(formatMicros(0)).toBe("$0.00");
    });
});

describe("usagePeriodRange", () => {
    const now = new Date("2026-12-09T15:00:00Z");

    it("asks for nothing for this period, the server's calendar month", () => {
        expect(usagePeriodRange("month", now)).toEqual({});
    });

    it("asks for the last days, today included", () => {
        expect(usagePeriodRange("7", now)).toEqual({
            from: "2026-12-03T00:00:00.000Z",
            to: "2026-12-10T00:00:00.000Z",
        });
    });
});
