import JSZip from "jszip";
import type { LuckyExcelSheet } from "luckyexcel";

type NumberFormatter = {
    update: (format: string, value: number) => unknown;
    is_date: (format: string, value: number) => boolean;
};
export type ParsedCell = {
    v?: unknown;
    m?: unknown;
    ct?: { fa?: string; t?: string };
    /** LuckyExcel sets this to 1 on text cells. */
    qp?: number;
};

/** Days between Excel's 1900 and 1904 date systems. */
const DAYS_FROM_1900_TO_1904 = 1462;

/**
 * Whether the workbook counts dates from 1904, as early Excel for Mac did,
 * instead of 1900. Null if that can't be read.
 */
export async function readUses1904Dates(bytes: ArrayBuffer): Promise<boolean | null> {
    try {
        const zip = await JSZip.loadAsync(bytes);
        const xml = await zip.file("xl/workbook.xml")?.async("string");
        if (!xml) return null;
        const doc = new DOMParser().parseFromString(xml, "application/xml");
        if (doc.getElementsByTagName("parsererror").length) return null;
        const value = doc
            .getElementsByTagNameNS("*", "workbookPr")[0]
            ?.getAttribute("date1904");
        return value === "1" || value === "true";
    } catch {
        return null;
    }
}

/**
 * Find the cells that need to be formatted: those with an Excel format, such as
 * a date or currency, and those with a very long decimal.
 */
export function findFormattedNumbers(sheets: LuckyExcelSheet[]): ParsedCell[] {
    return sheets
        .flatMap(({ celldata }) => (Array.isArray(celldata) ? celldata : []))
        .map((entry) => (entry as { v?: ParsedCell | null } | null)?.v)
        .filter((cell): cell is ParsedCell => {
            const { fa = "General", t = "n" } = cell?.ct ?? {};
            if (!cell || cell.m != null || !fa || fa === "@") return false;
            const value = String(cell.v ?? "").trim();
            // LuckyExcel does not mark text returned by a formula, such as "1.10", as
            // text, so only long decimals such as 0.30000000000000004 are shortened.
            const isLongDecimal = /\.\d{10,}(E-\d+)?$/.test(value);
            if (fa === "General" && (cell.qp === 1 || !isLongDecimal)) return false;
            return t === "n" && value !== "" && Number.isFinite(Number(value));
        });
}

/** Fortune-sheet rejects a plain dot in a date format unless it starts a fraction, as in "ss.0". */
function escapeDateDots(format: string): string {
    return format.replace(/"[^"]*"|\[[^\]]*\]|\\.|_.|\*.|\.(?!0)/g, (part) =>
        part === "." ? "\\." : part,
    );
}

/**
 * Determine the text to show for a numeric value, based on its Excel format.
 * For example, 45306 with the format "d-mmm-yy" becomes "15-Jan-24".
 */
function displayText(
    format: string,
    value: number,
    formatter: NumberFormatter,
    uses1904: boolean | null,
): unknown {
    const isUnderOneDay = value >= 0 && value < 1;
    // Under 24 hours, elapsed hours and the hour of the day are the same.
    if (isUnderOneDay) {
        format = format.replace(
            /"[^"]*"|\\.|\[(h+)\]/gi,
            (part, hours?: string) => hours ?? part,
        );
    }
    const isElapsed = /\[(h+|m+|s+)\]/i.test(format.replace(/"[^"]*"|\\./g, ""));
    if (isElapsed || !formatter.is_date(format, value)) {
        return formatter.update(format, value);
    }
    const dateFormat = escapeDateDots(format);
    const tokens = format.replace(/"[^"]*"|\[[^\]]*\]|\\.|_.|\*./g, "");
    // Three or more m's are always a month; fewer can be minutes.
    if (/[hs]/i.test(tokens) && !/[yd]|mmm/i.test(tokens)) {
        // Fortune-sheet cannot format a serial below 1. A whole day does not
        // change a time of day.
        return formatter.update(dateFormat, isUnderOneDay ? value + 1 : value);
    }
    if (uses1904 === null) return null;
    return formatter.update(dateFormat, uses1904 ? value + DAYS_FROM_1900_TO_1904 : value);
}

/** Set the formatted display text (`m`) on each number cell. */
export function applyNumberFormats(
    cells: ParsedCell[],
    formatter: NumberFormatter,
    uses1904: boolean | null,
): void {
    for (const cell of cells) {
        try {
            const fa = cell.ct?.fa ?? "General";
            const text = displayText(fa, Number(cell.v), formatter, uses1904);
            // The formatter returns blank or "#####" for values it cannot format.
            const isUnformattable = typeof text !== "string" || /^#*$/.test(text.trim());
            if (isUnformattable) continue;
            cell.m = text;
            // LuckyExcel omits the type on number cells, and Fortune-sheet needs
            // it to draw [Red] negatives, which may have no minus sign.
            cell.ct = { ...cell.ct, fa, t: "n" };
        } catch {
            // The cell keeps showing its stored number.
        }
    }
}
