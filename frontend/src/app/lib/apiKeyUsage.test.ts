import { describe, expect, it } from "vitest";
import type { ApiKeyUsage as ApiKeyUsageWire } from "@mike/contracts";
import {
    activityText,
    everyDay,
    formatMicros,
    formatTokens,
    formatUsageDay,
    listPriceText,
    percentOf,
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
    cost_partial: false,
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
        expect(usage.totals.costPartial).toBe(false);
        expect(
            toApiKeyUsage({ ...wire, totals: row("total", { cost_partial: true }) }).totals
                .costPartial,
        ).toBe(true);
    });

    it("names a group by its key when the answer gives it no label", () => {
        const usage = toApiKeyUsage({
            ...wire,
            by_model: [{ ...row("claude-sonnet-5-5"), label: undefined }],
            by_provider: [{ ...row("anthropic"), key: undefined, label: undefined }],
        } as unknown as ApiKeyUsageWire);
        expect(usage.byModel[0]).toMatchObject({
            key: "claude-sonnet-5-5",
            label: "claude-sonnet-5-5",
        });
        expect(usage.byProvider[0]).toMatchObject({ key: "", label: "" });
    });

    it("identifies a member by the row's key when the answer gives no user id or email", () => {
        const usage = toApiKeyUsage({
            ...wire,
            by_member: [
                { ...row("user-2") },
                { ...row("user-3"), key: undefined },
            ],
        } as unknown as ApiKeyUsageWire);
        expect(usage.byMember[0]).toMatchObject({ userId: "user-2", email: null });
        expect(usage.byMember[1]).toMatchObject({ userId: "", email: null });
    });

    it("reads an answer without its lists as having no groups", () => {
        const usage = toApiKeyUsage({
            org_id: "org-1",
            own_only: true,
            from: wire.from,
            to: wire.to,
            totals: row("total"),
        } as unknown as ApiKeyUsageWire);
        expect(usage).toMatchObject({
            orgId: "org-1",
            ownOnly: true,
            byDay: [],
            byModel: [],
            byProvider: [],
            byKeySource: [],
            byFeature: [],
            byMember: [],
        });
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

    it.each([
        ["cannot be read", { from: "not a date" }],
        ["is empty", { to: wire.from }],
        ["is too long to draw a column a day", { to: "2027-12-01T00:00:00.000Z" }],
    ])("keeps only the days with usage when the range %s", (_case, range) => {
        const usage = { ...toApiKeyUsage(wire), ...range };
        expect(everyDay(usage)).toBe(usage.byDay);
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

    it("counts one request in the singular", () => {
        const usage = toApiKeyUsage(wire);
        expect(activityText(usage.byDay[0])).toBe("1 request, 120 tokens");
        expect(activityText(usage.totals)).toBe("2 requests, 120 tokens");
    });

    it("writes a list price only for usage that has one", () => {
        const [priced, unpriced] = toApiKeyUsage(wire).byModel;
        expect(listPriceText({ ...priced, costMicros: 2_500_000 })).toBe(
            "$2.50 at list price",
        );
        expect(listPriceText(unpriced)).toBeNull();
    });

    it("writes an amount that leaves unpriced models out as a floor", () => {
        const [priced, unpriced] = toApiKeyUsage(wire).byModel;
        expect(
            listPriceText({ ...priced, costMicros: 2_500_000, costPartial: true }),
        ).toBe("at least $2.50 at list price");
        // Nothing priced at all is still no amount, whatever it is marked.
        expect(listPriceText({ ...unpriced, costPartial: true })).toBeNull();
    });

    it("says what an amount under a cent covers, where a floor would say nothing", () => {
        const [priced] = toApiKeyUsage(wire).byModel;
        const partial = (costMicros: number) =>
            listPriceText({ ...priced, costMicros, costPartial: true });
        // "At least < $0.01" would put a floor on a ceiling.
        expect(partial(6_000)).toBe("< $0.01 at list price for priced models only");
        expect(partial(9_999)).toBe("< $0.01 at list price for priced models only");
        expect(partial(0)).toBe("$0.00 at list price for priced models only");
        // From a cent up the amount is a floor again.
        expect(partial(10_000)).toBe("at least $0.01 at list price");
        // Wholly priced usage under a cent keeps its plain amount.
        expect(listPriceText({ ...priced, costMicros: 6_000 })).toBe(
            "< $0.01 at list price",
        );
    });

    it("writes a day in UTC, from a date or a timestamp", () => {
        const label = formatUsageDay("2026-12-09");
        // The reader's own locale writes it ("9 Dec", "Dec 9", "9. Dez.",
        // "٩ ديسمبر"), so the expected label is formatted here the same way:
        // neither the month's name nor the day's digits are spelled.
        expect(label).toBe(
            new Date(Date.UTC(2026, 11, 9)).toLocaleDateString(undefined, {
                day: "numeric",
                month: "short",
                timeZone: "UTC",
            }),
        );
        // Late in the UTC day is still that day, wherever the reader is.
        expect(formatUsageDay("2026-12-09T23:30:00Z")).toBe(label);
    });

    it("leaves a day it cannot read as it was given", () => {
        expect(formatUsageDay("someday")).toBe("someday");
    });

    it.each([
        [1, 4, 25],
        [5, 4, 100],
        [-1, 4, 0],
        [3, 0, 0],
    ])("writes %i of %i as %i percent", (part, whole, percent) => {
        expect(percentOf(part, whole)).toBe(percent);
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
