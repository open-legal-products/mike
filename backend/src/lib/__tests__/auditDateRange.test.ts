import { describe, expect, it } from "vitest";
import { parseQuery, queryEvents } from "../auditExport";
import { startOfZonedDay } from "../userTime";

describe("startOfZonedDay", () => {
    it("is the moment the day begins on that zone's calendar", () => {
        expect(startOfZonedDay("2026-12-28", "UTC")?.toISOString()).toBe("2026-12-28T00:00:00.000Z");
        expect(startOfZonedDay("2026-12-28", "America/Los_Angeles")?.toISOString()).toBe("2026-12-28T08:00:00.000Z");
        expect(startOfZonedDay("2026-12-28", "Asia/Kolkata")?.toISOString()).toBe("2026-12-27T18:30:00.000Z");
        expect(startOfZonedDay("2026-12-28", "Pacific/Kiritimati")?.toISOString()).toBe("2026-12-27T10:00:00.000Z");
    });

    it("counts calendar days, not 24 hours, where the clocks change", () => {
        // Los Angeles: 8 March 2026 has 23 hours, 1 November 2026 has 25.
        expect(startOfZonedDay("2026-03-08", "America/Los_Angeles")?.toISOString()).toBe("2026-03-08T08:00:00.000Z");
        expect(startOfZonedDay("2026-03-08", "America/Los_Angeles", 1)?.toISOString()).toBe("2026-03-09T07:00:00.000Z");
        expect(startOfZonedDay("2026-11-01", "America/Los_Angeles")?.toISOString()).toBe("2026-11-01T07:00:00.000Z");
        expect(startOfZonedDay("2026-11-01", "America/Los_Angeles", 1)?.toISOString()).toBe("2026-11-02T08:00:00.000Z");
        expect(startOfZonedDay("2026-12-31", "Europe/London", 1)?.toISOString()).toBe("2027-01-01T00:00:00.000Z");
    });

    it("starts a day whose midnight is skipped at its first moment", () => {
        // Santiago's clocks went from 24:00 on 5 September 2026 straight to 01:00.
        expect(startOfZonedDay("2026-09-06", "America/Santiago")?.toISOString()).toBe("2026-09-06T04:00:00.000Z");
        expect(startOfZonedDay("2026-09-05", "America/Santiago", 1)?.toISOString()).toBe("2026-09-06T04:00:00.000Z");
        expect(startOfZonedDay("2026-03-29", "Asia/Beirut")?.toISOString()).toBe("2026-03-28T22:00:00.000Z");
    });

    it("refuses what is not a day", () => {
        for (const day of ["2026-02-30", "2026-13-01", "2026-12-28T00:00:00Z", "28/12/2026", ""])
            expect(startOfZonedDay(day, "UTC")).toBeNull();
    });
});

describe("the activity date range", () => {
    const range = (raw: Record<string, unknown>) => {
        const parsed = parseQuery(raw, 50);
        if (!parsed.ok) throw new Error(parsed.error);
        return { from: parsed.query.from, to: parsed.query.to };
    };

    it("covers the chosen days on the caller's calendar, evening included", () => {
        // 22:07 on 28 December in Los Angeles is 06:07 UTC on the 29th.
        const evening = "2026-12-29T06:07:45.000Z";
        const { from, to } = range({ from: "2026-12-28", to: "2026-12-28", time_zone: "America/Los_Angeles" });
        expect(from).toBe("2026-12-28T08:00:00.000Z");
        expect(to).toBe("2026-12-29T07:59:59.999Z");
        expect(from! <= evening && evening <= to!).toBe(true);
    });

    it("covers days ahead of UTC from their own midnight", () => {
        expect(range({ from: "2026-12-28", to: "2026-12-28", time_zone: "Asia/Tokyo" })).toEqual({
            from: "2026-12-27T15:00:00.000Z",
            to: "2026-12-28T14:59:59.999Z",
        });
    });

    it("reads days as UTC when no zone is given", () => {
        expect(range({ from: "2026-12-01", to: "2026-12-28" })).toEqual({
            from: "2026-12-01T00:00:00.000Z",
            to: "2026-12-28T23:59:59.999Z",
        });
        expect(range({ to: "2026-12-28", time_zone: "" }).to).toBe("2026-12-28T23:59:59.999Z");
        expect(range({})).toEqual({ from: undefined, to: undefined });
    });

    it("refuses a zone or a day that does not exist", () => {
        expect(parseQuery({ from: "2026-12-28", time_zone: "Mars/Olympus" }, 50)).toEqual({ ok: false, error: "Invalid time zone" });
        expect(parseQuery({ time_zone: 7 }, 50)).toEqual({ ok: false, error: "Invalid time zone" });
        expect(parseQuery({ from: "2026-02-30" }, 50)).toMatchObject({ ok: false });
        expect(parseQuery({ to: "2026-12-28T12:00:00Z" }, 50)).toMatchObject({ ok: false });
    });

    it("filters the stored times by those moments", async () => {
        const calls: unknown[][] = [];
        const builder: Record<string, unknown> = {};
        for (const method of ["select", "eq", "is", "in", "or", "ilike", "gte", "lte", "order"])
            builder[method] = (...args: unknown[]) => {
                calls.push([method, ...args]);
                return builder;
            };
        builder.range = async () => ({ data: [], error: null, count: 0 });
        const parsed = parseQuery({ from: "2026-12-28", to: "2026-12-28", time_zone: "America/Los_Angeles" }, 50);
        if (!parsed.ok) throw new Error(parsed.error);
        await queryEvents({ from: () => builder } as never, "user-1", undefined, parsed.query);
        expect(calls).toContainEqual(["gte", "created_at", "2026-12-28T08:00:00.000Z"]);
        expect(calls).toContainEqual(["lte", "created_at", "2026-12-29T07:59:59.999Z"]);
    });
});
