import type { LuckyExcelSheet } from "luckyexcel";

export type NumberFormatter = {
    update: (format: string, value: number) => unknown;
    is_date: (format: string, value: number) => boolean;
};

type FormatKind = "number" | "date" | "time" | "elapsed";
type NumericCell = { cell: Record<string, unknown>; format: string; value: number };

function numericCells(sheets: LuckyExcelSheet[]): NumericCell[] {
    return sheets.flatMap((sheet) =>
        (Array.isArray(sheet.celldata) ? sheet.celldata : []).flatMap((entry) => {
            const cell = (entry as { v?: Record<string, unknown> } | null)?.v;
            if (!cell || typeof cell !== "object" || cell.m != null) return [];
            const type = cell.ct as { fa?: unknown; t?: unknown } | undefined;
            const format = type?.fa;
            if (typeof format !== "string" || !format) return [];
            if (format === "General" || format === "@") return [];
            // Excel omits the type on number cells; any other type is not a number.
            if (type?.t !== undefined && type.t !== "n") return [];
            if (cell.v == null || String(cell.v).trim() === "") return [];
            const value = Number(cell.v);
            return Number.isFinite(value) ? [{ cell, format, value }] : [];
        }),
    );
}

function formatKind(formatter: NumberFormatter, format: string, value: number): FormatKind {
    if (/\[(h+|m+|s+)\]/i.test(format)) return "elapsed";
    if (!formatter.is_date(format, value)) return "number";
    const tokens = format.replace(/"[^"]*"|\[[^\]]*\]|\\.|_.|\*./g, "");
    return /[hs]/i.test(tokens) && !/[yd]/i.test(tokens) ? "time" : "date";
}

export function hasFormattedNumbers(sheets: LuckyExcelSheet[]): boolean {
    return numericCells(sheets).length > 0;
}

/**
 * Fill in the display text (`m`) that LuckyExcel leaves out, so that
 * Fortune-sheet draws numbers and dates the way Excel does. The stored value
 * is unchanged, and a cell that cannot be formatted keeps showing it.
 * `uses1904` is null when the workbook's date system could not be read.
 */
export function applyNumberFormats(
    sheets: LuckyExcelSheet[],
    formatter: NumberFormatter,
    uses1904: boolean | null,
): void {
    for (const { cell, format, value } of numericCells(sheets)) {
        try {
            const kind = formatKind(formatter, format, value);
            if (kind === "date" && uses1904 === null) continue;
            let serial = value;
            if (kind === "date" && uses1904) serial += 1462;
            // Fortune-sheet cannot format a date serial below 1. A whole day
            // does not change a time of day.
            if (kind === "time" && value >= 0 && value < 1) serial += 1;
            const text = formatter.update(format, serial);
            if (typeof text !== "string" || !text.trim()) continue;
            if (/^#+$/.test(text.trim())) continue;
            cell.m = text;
        } catch {
            continue;
        }
    }
}
