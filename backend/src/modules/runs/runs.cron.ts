// Five-field cron expressions ("minute hour day-of-month month day-of-week")
// read in an IANA time zone, for scheduled runs.
//
// Supported in each field: `*`, a number, a range `a-b`, a step `*/n` or
// `a-b/n`, and comma lists of those. Day of week is 0-7 (0 and 7 are
// Sunday). As in classic cron, when both day fields are restricted a day
// matching either one is due.
//
// Daylight saving: a local time that does not exist that day (skipped by the
// clock change) is not due; one that happens twice is due twice, unless that
// would bring two runs closer than MIN_SCHEDULE_GAP_MINUTES (checkSchedule's
// `previous`).

import { normalizeTimeZone } from "../../lib/userTime";

const FIELDS = [
    { name: "minute", min: 0, max: 59 },
    { name: "hour", min: 0, max: 23 },
    { name: "day of month", min: 1, max: 31 },
    { name: "month", min: 1, max: 12 },
    { name: "day of week", min: 0, max: 7 },
] as const;

/** Runs at least this far apart: a schedule is not a polling loop. */
export const MIN_SCHEDULE_GAP_MINUTES = 15;

export type CronSchedule = {
    minutes: Set<number>;
    hours: Set<number>;
    daysOfMonth: Set<number>;
    months: Set<number>;
    daysOfWeek: Set<number>;
    /** Whether the day fields were restricted (not `*`). */
    domRestricted: boolean;
    dowRestricted: boolean;
};

export type CronParse = { ok: true; schedule: CronSchedule } | { ok: false; detail: string };

function parseField(raw: string, field: (typeof FIELDS)[number]): Set<number> | string {
    const values = new Set<number>();
    for (const part of raw.split(",")) {
        const match = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(part);
        if (!match) return `The ${field.name} field is not valid.`;
        const [, range, stepText] = match;
        const step = stepText ? Number(stepText) : 1;
        let from: number = field.min;
        let to: number = field.max;
        if (range !== "*") {
            const [a, b] = range.split("-").map(Number);
            from = a;
            to = b ?? (stepText ? field.max : a);
        }
        if (step < 1 || from < field.min || to > field.max || from > to)
            return `The ${field.name} field is out of range.`;
        for (let value = from; value <= to; value += step) values.add(value);
    }
    return values;
}

export function parseCron(expression: string): CronParse {
    const parts = expression.trim().split(/\s+/);
    if (parts.length !== 5)
        return { ok: false, detail: "A schedule needs five fields: minute, hour, day of month, month and day of week." };
    const sets: Set<number>[] = [];
    for (let i = 0; i < 5; i++) {
        const parsed = parseField(parts[i], FIELDS[i]);
        if (typeof parsed === "string") return { ok: false, detail: parsed };
        sets.push(parsed);
    }
    const daysOfWeek = new Set([...sets[4]].map((day) => day % 7));
    return {
        ok: true,
        schedule: {
            minutes: sets[0],
            hours: sets[1],
            daysOfMonth: sets[2],
            months: sets[3],
            daysOfWeek,
            // As in classic cron, a field starting with `*` (also `*/n`) is
            // not a restriction for the either-day rule.
            domRestricted: !parts[2].startsWith("*"),
            dowRestricted: !parts[4].startsWith("*"),
        },
    };
}

/**
 * The shortest time between two runs, in minutes: between two due minutes
 * of one hour, or from an hour's last due minute to the next hour's first
 * when two consecutive hours are due (23 and 0 count, as consecutive days
 * may be). Days only ever lengthen it. A local hour repeated by a daylight
 * saving change can bring two due times closer: checkSchedule's `previous`
 * keeps those apart.
 */
export function minimumGapMinutes(schedule: CronSchedule): number {
    const minutes = [...schedule.minutes].sort((a, b) => a - b);
    const consecutiveHours = [...schedule.hours].some((hour) => schedule.hours.has((hour + 1) % 24));
    let gap = consecutiveHours ? 60 - minutes[minutes.length - 1] + minutes[0] : Infinity;
    for (let i = 1; i < minutes.length; i++) gap = Math.min(gap, minutes[i] - minutes[i - 1]);
    return gap;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function localPartsReader(timeZone: string) {
    const format = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        weekday: "short",
    });
    return (date: Date) => {
        const parts: Record<string, string> = {};
        for (const part of format.formatToParts(date)) parts[part.type] = part.value;
        return {
            month: Number(parts.month),
            day: Number(parts.day),
            hour: Number(parts.hour),
            minute: Number(parts.minute),
            weekday: WEEKDAYS[parts.weekday] ?? -1,
        };
    };
}

function dayMatches(schedule: CronSchedule, day: number, weekday: number): boolean {
    const dom = schedule.daysOfMonth.has(day);
    const dow = schedule.daysOfWeek.has(weekday);
    if (schedule.domRestricted && schedule.dowRestricted) return dom || dow;
    return dom && dow;
}

const QUARTER_MS = 15 * 60_000;
/** How far ahead to look: a schedule due less than once a year never runs. */
const HORIZON_MS = 366 * 24 * 60 * 60_000;

/**
 * The first time after `after` (exclusive, to the minute) the schedule is
 * due in `timeZone`, or null when it is not due within a year (such as the
 * 30th of February).
 *
 * Every zone's UTC offset is a whole number of quarter hours, so within a
 * quarter hour of UTC the local minutes run on without a break: one read of
 * the local time per quarter hour is enough.
 */
export function nextCronRun(schedule: CronSchedule, timeZone: string, after: Date): Date | null {
    const read = localPartsReader(timeZone);
    const start = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
    let block = Math.floor(start / QUARTER_MS) * QUARTER_MS;
    const end = start + HORIZON_MS;
    for (; block < end; block += QUARTER_MS) {
        const local = read(new Date(block));
        if (!schedule.months.has(local.month) || !schedule.hours.has(local.hour)) continue;
        if (!dayMatches(schedule, local.day, local.weekday)) continue;
        for (let i = 0; i < 15; i++) {
            const at = block + i * 60_000;
            if (at < start) continue;
            if (schedule.minutes.has(local.minute + i)) return new Date(at);
        }
    }
    return null;
}

export type ScheduleCheck =
    | { ok: true; next: Date }
    | { ok: false; detail: string };

/**
 * Validate a cron expression and zone as a schedule, and say when it runs
 * next. `previous` is the run just due: the next one is at least
 * MIN_SCHEDULE_GAP_MINUTES after it, also when a clock change repeats an
 * hour.
 */
export function checkSchedule(
    cron: string,
    timeZone: string,
    now: Date = new Date(),
    previous: Date | null = null,
): ScheduleCheck {
    if (!normalizeTimeZone(timeZone)) return { ok: false, detail: "The time zone is not recognised." };
    const parsed = parseCron(cron);
    if (!parsed.ok) return parsed;
    if (minimumGapMinutes(parsed.schedule) < MIN_SCHEDULE_GAP_MINUTES)
        return {
            ok: false,
            detail: `Runs must be at least ${MIN_SCHEDULE_GAP_MINUTES} minutes apart.`,
        };
    // nextCronRun's `after` is exclusive to the minute.
    const earliest = previous ? previous.getTime() + (MIN_SCHEDULE_GAP_MINUTES - 1) * 60_000 : 0;
    const next = nextCronRun(parsed.schedule, timeZone, new Date(Math.max(now.getTime(), earliest)));
    if (!next) return { ok: false, detail: "This schedule never runs." };
    return { ok: true, next };
}
