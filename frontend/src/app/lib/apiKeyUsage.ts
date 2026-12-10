import type {
    ApiKeyUsage as ApiKeyUsageWire,
    ApiKeyUsageRow as ApiKeyUsageRowWire,
} from "@mike/contracts";

// Model usage on API keys, as the Usage pages show it: the server's answer
// (GET /usage) in the app's own shape, and the small formatting helpers the
// page needs.

export type ApiKeyUsageRow = {
    key: string;
    label: string;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    /** Micro-dollars at list price; null when nothing in it has a price. */
    costMicros: number | null;
    /** The amount leaves out usage on models with no known price. */
    costPartial: boolean;
};

export type ApiKeyUsageMemberRow = ApiKeyUsageRow & {
    userId: string;
    email: string | null;
};

export type ApiKeyUsage = {
    orgId: string | null;
    ownOnly: boolean;
    from: string;
    to: string;
    totals: ApiKeyUsageRow;
    byDay: ApiKeyUsageRow[];
    byModel: ApiKeyUsageRow[];
    byProvider: ApiKeyUsageRow[];
    byKeySource: ApiKeyUsageRow[];
    byFeature: ApiKeyUsageRow[];
    byMember: ApiKeyUsageMemberRow[];
};

const count = (value: unknown): number => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
};

function toRow(row: ApiKeyUsageRowWire): ApiKeyUsageRow {
    return {
        key: String(row.key ?? ""),
        label: String(row.label ?? row.key ?? ""),
        requests: count(row.requests),
        inputTokens: count(row.input_tokens),
        outputTokens: count(row.output_tokens),
        cacheReadTokens: count(row.cache_read_tokens),
        cacheWriteTokens: count(row.cache_write_tokens),
        costMicros:
            row.cost_micros === null || row.cost_micros === undefined
                ? null
                : count(row.cost_micros),
        costPartial: row.cost_partial === true,
    };
}

const rows = (value: ApiKeyUsageRowWire[] | undefined) =>
    Array.isArray(value) ? value.map(toRow) : [];

export function toApiKeyUsage(wire: ApiKeyUsageWire): ApiKeyUsage {
    return {
        orgId: wire.org_id ?? null,
        ownOnly: wire.own_only === true,
        from: wire.from,
        to: wire.to,
        totals: toRow(wire.totals),
        byDay: rows(wire.by_day),
        byModel: rows(wire.by_model),
        byProvider: rows(wire.by_provider),
        byKeySource: rows(wire.by_key_source),
        byFeature: rows(wire.by_feature),
        byMember: Array.isArray(wire.by_member)
            ? wire.by_member.map((row) => ({
                  ...toRow(row),
                  userId: String(row.user_id ?? row.key ?? ""),
                  email: row.email ?? null,
              }))
            : [],
    };
}

export function totalTokens(
    row: Pick<
        ApiKeyUsageRow,
        "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens"
    >,
): number {
    return (
        row.inputTokens +
        row.outputTokens +
        row.cacheReadTokens +
        row.cacheWriteTokens
    );
}

/** "4.8K", "1.2M", "950". */
export function formatTokens(tokens: number): string {
    const trim = (value: number) =>
        value >= 100
            ? String(Math.round(value))
            : value.toFixed(1).replace(/\.0$/, "");
    if (tokens >= 1_000_000) return `${trim(tokens / 1_000_000)}M`;
    if (tokens >= 1_000) return `${trim(tokens / 1_000)}K`;
    return String(Math.round(tokens));
}

/** Less than one cent: an amount that is written as nothing, or as a bound. */
const ONE_CENT_MICROS = 10_000;

/** "$2.50", or "< $0.01" for an amount that would round to nothing. */
export function formatMicros(micros: number): string {
    const dollars = micros / 1_000_000;
    if (micros > 0 && micros < ONE_CENT_MICROS) return "< $0.01";
    return dollars.toLocaleString("en-US", {
        style: "currency",
        currency: "USD",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    });
}

/** "1 request, 4.8K tokens". */
export function activityText(row: ApiKeyUsageRow): string {
    const requests = row.requests === 1 ? "1 request" : `${row.requests} requests`;
    return `${requests}, ${formatTokens(totalTokens(row))} tokens`;
}

/**
 * "$2.50 at list price", or null for usage with no known price. Usage that
 * is only partly on priced models counts the priced part alone, so its
 * amount is a floor: "at least $2.50 at list price". Under a cent there is
 * no floor worth writing ("at least < $0.01" says nothing), so that amount
 * names what it covers instead: "< $0.01 at list price for priced models
 * only".
 */
export function listPriceText(row: ApiKeyUsageRow): string | null {
    if (row.costMicros === null) return null;
    const amount = `${formatMicros(row.costMicros)} at list price`;
    if (!row.costPartial) return amount;
    return row.costMicros < ONE_CENT_MICROS
        ? `${amount} for priced models only`
        : `at least ${amount}`;
}

/** A UTC day as the chart's axis writes it: "9 Dec". */
export function formatUsageDay(day: string): string {
    const date = new Date(day.length === 10 ? `${day}T00:00:00Z` : day);
    if (Number.isNaN(date.getTime())) return day;
    return date.toLocaleDateString(undefined, {
        day: "numeric",
        month: "short",
        timeZone: "UTC",
    });
}

/** A whole percentage from 0 to 100; 0 when there is nothing to divide by. */
export function percentOf(part: number, whole: number): number {
    if (!(whole > 0)) return 0;
    return Math.max(0, Math.min(100, Math.round((part / whole) * 100)));
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** The most days drawn as one column each. */
const MAX_COLUMNS = 92;

/**
 * Every UTC day of the usage's range, days without usage (and days still to
 * come) included, so the chart keeps its gaps. A range too long to draw a
 * column per day keeps only the days with usage.
 */
export function everyDay(usage: ApiKeyUsage): ApiKeyUsageRow[] {
    const from = Date.parse(usage.from);
    const to = Date.parse(usage.to);
    if (Number.isNaN(from) || Number.isNaN(to)) return usage.byDay;
    const first = Date.parse(`${new Date(from).toISOString().slice(0, 10)}T00:00:00Z`);
    const columns = Math.floor((to - 1 - first) / DAY_MS) + 1;
    if (columns < 1 || columns > MAX_COLUMNS) return usage.byDay;
    const known = new Map(usage.byDay.map((row) => [row.key.slice(0, 10), row]));
    return Array.from({ length: columns }, (_, index) => {
        const key = new Date(first + index * DAY_MS).toISOString().slice(0, 10);
        return (
            known.get(key) ?? {
                key,
                label: key,
                requests: 0,
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                costMicros: null,
                costPartial: false,
            }
        );
    });
}

/** What the page shows: this calendar month, or recent days. */
export type UsagePeriod = "month" | "7" | "30" | "90";

export const USAGE_PERIODS: { value: UsagePeriod; label: string }[] = [
    { value: "month", label: "This period" },
    { value: "7", label: "Last 7 days" },
    { value: "30", label: "Last 30 days" },
    { value: "90", label: "Last 90 days" },
];

/**
 * The range to ask for: none for this period (the server's calendar month),
 * otherwise the last `days` UTC days, today included, the end exclusive.
 */
export function usagePeriodRange(
    period: UsagePeriod,
    now: Date = new Date(),
): { from?: string; to?: string } {
    if (period === "month") return {};
    const to = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00Z`) + DAY_MS;
    return {
        from: new Date(to - Number(period) * DAY_MS).toISOString(),
        to: new Date(to).toISOString(),
    };
}
