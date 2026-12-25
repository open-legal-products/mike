import { describe, expect, it } from "vitest";
import { checkSchedule, minimumGapMinutes, nextCronRun, parseCron } from "../runs.cron";

function next(cron: string, timeZone: string, after: string): string | null {
    const parsed = parseCron(cron);
    if (!parsed.ok) throw new Error(parsed.detail);
    return nextCronRun(parsed.schedule, timeZone, new Date(after))?.toISOString() ?? null;
}

describe("parseCron", () => {
    it("reads lists, ranges and steps", () => {
        const parsed = parseCron("0,30 9-17/2 * * 1-5");
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect([...parsed.schedule.minutes]).toEqual([0, 30]);
        expect([...parsed.schedule.hours]).toEqual([9, 11, 13, 15, 17]);
        expect([...parsed.schedule.daysOfWeek]).toEqual([1, 2, 3, 4, 5]);
    });

    it("treats 7 as Sunday", () => {
        const parsed = parseCron("0 8 * * 7");
        expect(parsed.ok && [...parsed.schedule.daysOfWeek]).toEqual([0]);
    });

    it.each(["* * * *", "60 * * * *", "0 24 * * *", "0 0 0 * *", "0 0 * 13 *", "a * * * *", "5-1 * * * *", "*/0 * * * *"])(
        "refuses %s",
        (cron) => expect(parseCron(cron).ok).toBe(false),
    );
});

describe("minimumGapMinutes", () => {
    it.each([
        ["0 * * * *", 60],
        ["*/15 * * * *", 15],
        ["0,5 * * * *", 5],
        ["50,10 * * * *", 20],
        ["* * * * *", 1],
        // Only consecutive hours bring an hour's last run close to the next hour's first.
        ["0,50 9 * * *", 50],
        ["0,50 9,11 * * *", 50],
        ["0,50 9,10 * * *", 10],
        ["0,50 23,0 * * *", 10],
        ["0 9 * * *", Infinity],
    ])("%s is at least %i minutes apart", (cron, gap) => {
        const parsed = parseCron(cron);
        expect(parsed.ok && minimumGapMinutes(parsed.schedule)).toBe(gap);
    });
});

describe("nextCronRun", () => {
    it("finds the next weekday morning in a zone", () => {
        // Friday 2026-12-18 10:00 in Berlin (UTC+1): next is Monday 08:00.
        expect(next("0 8 * * 1-5", "Europe/Berlin", "2026-12-18T09:00:00Z")).toBe("2026-12-21T07:00:00.000Z");
    });

    it("is strictly after the given time", () => {
        expect(next("30 * * * *", "UTC", "2026-12-22T10:30:00Z")).toBe("2026-12-22T11:30:00.000Z");
        expect(next("30 * * * *", "UTC", "2026-12-22T10:29:59Z")).toBe("2026-12-22T10:30:00.000Z");
    });

    it("handles zones offset by a quarter hour", () => {
        // Kathmandu is UTC+5:45.
        expect(next("0 9 * * *", "Asia/Kathmandu", "2026-12-22T00:00:00Z")).toBe("2026-12-22T03:15:00.000Z");
    });

    it("skips a local time the clock change removes", () => {
        // 2027-03-28 02:30 does not exist in Berlin; the next one is the 29th.
        expect(next("30 2 * * *", "Europe/Berlin", "2027-03-27T12:00:00Z")).toBe("2027-03-29T00:30:00.000Z");
    });

    it("matches either day field when both are restricted", () => {
        // The 1st, or any Monday: Monday 2026-12-28 comes before 2027-01-01.
        expect(next("0 12 1 * 1", "UTC", "2026-12-22T13:00:00Z")).toBe("2026-12-28T12:00:00.000Z");
    });

    it("treats a stepped wildcard day field like a wildcard", () => {
        // Tuesday 2026-12-22: the next Monday is the 28th, whether day of month is `*` or `*/1`.
        expect(next("0 9 * * 1", "UTC", "2026-12-22T00:00:00Z")).toBe("2026-12-28T09:00:00.000Z");
        expect(next("0 9 */1 * 1", "UTC", "2026-12-22T00:00:00Z")).toBe("2026-12-28T09:00:00.000Z");
    });

    it("returns null for a date that never comes", () => {
        expect(next("0 0 30 2 *", "UTC", "2026-12-22T00:00:00Z")).toBeNull();
    });
});

describe("checkSchedule", () => {
    const now = new Date("2026-12-22T00:00:00Z");

    it("accepts a valid schedule and says when it runs", () => {
        const check = checkSchedule("0 8 * * *", "Europe/Berlin", now);
        expect(check).toEqual({ ok: true, next: new Date("2026-12-22T07:00:00Z") });
    });

    it("refuses schedules closer than 15 minutes", () => {
        expect(checkSchedule("*/5 * * * *", "UTC", now)).toMatchObject({ ok: false });
    });

    it("accepts runs close within an hour only when they are far enough apart", () => {
        expect(checkSchedule("0,50 9 * * *", "UTC", now)).toMatchObject({ ok: true });
        expect(checkSchedule("0,5 * * * *", "UTC", now)).toMatchObject({ ok: false });
    });

    it("keeps runs apart when a clock change repeats an hour", () => {
        // 01:50 EDT is 05:50Z; the repeated 01:00 (EST) is 06:00Z, ten minutes later.
        const due = new Date("2027-11-07T05:50:00Z");
        expect(next("0,50 1 * * *", "America/New_York", due.toISOString())).toBe("2027-11-07T06:00:00.000Z");
        const check = checkSchedule("0,50 1 * * *", "America/New_York", due, due);
        expect(check).toEqual({ ok: true, next: new Date("2027-11-07T06:50:00Z") });
    });

    it("refuses an unknown zone", () => {
        expect(checkSchedule("0 8 * * *", "Mars/Olympus", now)).toEqual({
            ok: false,
            detail: "The time zone is not recognised.",
        });
    });

    it("refuses a schedule that never runs", () => {
        expect(checkSchedule("0 0 31 2 *", "UTC", now)).toEqual({ ok: false, detail: "This schedule never runs." });
    });
});
