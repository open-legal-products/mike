import * as formatter from "@fortune-sheet/core";
import ExcelJS from "exceljs";
import LuckyExcel, { type LuckyExcelSheet } from "luckyexcel";
import { expect, it } from "vitest";
import { readUses1904Dates } from "./spreadsheetDateSystem";
import {
    applyNumberFormats,
    hasFormattedNumbers,
} from "./spreadsheetNumberFormats";

type TestCell = {
    v?: unknown;
    m?: unknown;
    ct?: { fa?: unknown; t?: unknown };
};

const sheetOf = (...cells: unknown[]): LuckyExcelSheet[] => [
    { name: "Sheet1", celldata: cells.map((v, r) => ({ r, c: 0, v })) },
];
const numberCell = (fa: string, v: unknown): TestCell => ({
    ct: { fa, t: "n" },
    v,
});

it.each<[string, number, boolean | null, string | undefined]>([
    ["mmmm d, yyyy", 45717, false, "March 1, 2025"],
    ["[$-409]mmmm d, yyyy;@", 45717, false, "March 1, 2025"],
    ["m/d/yy h:mm", 45717.60416666666, false, "3/1/25 14:30"],
    ["mmmm d, yyyy", 44255, true, "March 1, 2025"],
    ["yyyy-mm-dd", 45717, null, undefined],
    ["yyyy-mm-dd", -5, false, undefined],
    ["yyyy-mm-dd", 0.5, false, undefined],
    ["0%", 0.25, null, "25%"],
    ["h:mm", 0.5, false, "12:00"],
    ["h:mm", 0.5, true, "12:00"],
    ["h:mm AM/PM", 0.25, false, "6:00 AM"],
    ["[h]:mm", 1.5, true, "36:00"],
    ["[h]:mm", 0.5, false, undefined],
    ["$#,##0", 1200000, false, "$1,200,000"],
    ["$#,##0;[Red]($#,##0)", -1200, false, "($1,200)"],
    ['0 "days"', 30, true, "30 days"],
])("formats %s of %s (1904: %s) as %s", (format, value, uses1904, expected) => {
    const cell = numberCell(format, String(value));
    applyNumberFormats(sheetOf(cell), formatter, uses1904);
    expect(cell.m).toBe(expected);
    expect(cell.v).toBe(String(value));
});

it("formats a number cell that has no type", () => {
    const cell: TestCell = { ct: { fa: "0.00" }, v: "2" };
    applyNumberFormats(sheetOf(cell), formatter, false);
    expect(cell.m).toBe("2.00");
});

it.each<[string, TestCell]>([
    ["General", numberCell("General", "1")],
    ["text format", numberCell("@", "1")],
    ["empty string", numberCell("0.00", "")],
    ["missing value", numberCell("0.00", undefined)],
    ["non-numeric value", numberCell("0.00", "n/a")],
    ["no cell type", { v: "1" }],
    ["shared text", { ct: { fa: "mmmm d, yyyy", t: "s" }, v: "2025" }],
    ["inline text", { ct: { fa: "0.00", t: "inlineStr" }, v: "00123" }],
    ["boolean", { ct: { fa: "0.00", t: "b" }, v: "1" }],
])("leaves a cell alone: %s", (_name, cell) => {
    const before = structuredClone(cell);
    const sheets = sheetOf(cell);
    expect(hasFormattedNumbers(sheets)).toBe(false);
    applyNumberFormats(sheets, formatter, false);
    expect(cell).toEqual(before);
});

it("ignores sheets without cells and malformed entries", () => {
    expect(hasFormattedNumbers([{ name: "Empty" }])).toBe(false);
    expect(
        hasFormattedNumbers([{ name: "Odd", celldata: [null, { v: "1" }] }]),
    ).toBe(false);
});

it("keeps display text that is already there", () => {
    const cell = { ...numberCell("0.00", "1"), m: "one" };
    applyNumberFormats(sheetOf(cell), formatter, false);
    expect(cell.m).toBe("one");
});

it("keeps going when one cell cannot be formatted", () => {
    const bad = numberCell("0.0", "1");
    const good = numberCell("0.00", "2");
    applyNumberFormats(
        sheetOf(bad, good),
        {
            is_date: () => false,
            update: (format, value) => {
                if (format === "0.0") throw new Error("synthetic");
                return value.toFixed(2);
            },
        },
        false,
    );
    expect(bad.m).toBeUndefined();
    expect(good.m).toBe("2.00");
});

it.each([false, true])(
    "formats a real workbook parsed by LuckyExcel (1904: %s)",
    async (date1904) => {
        const workbook = new ExcelJS.Workbook();
        workbook.properties.date1904 = date1904;
        const sheet = workbook.addWorksheet("Contracts");
        const rows: [ExcelJS.CellValue, string][] = [
            [new Date(Date.UTC(2025, 2, 1)), "mmmm d, yyyy"],
            [1200000, "$#,##0"],
            [0.25, "0%"],
            [0.5, "h:mm"],
            [0.5, "[h]:mm"],
            ["2025", "mmmm d, yyyy"],
            ["00123", "0.00"],
            [true, "0.00"],
            [42, "General"],
        ];
        rows.forEach(([value, numFmt], index) => {
            const cell = sheet.getCell(index + 1, 1);
            cell.value = value;
            cell.numFmt = numFmt;
        });
        const bytes = new Uint8Array(await workbook.xlsx.writeBuffer())
            .buffer as ArrayBuffer;
        expect(await readUses1904Dates(bytes)).toBe(date1904);

        const sheets = await new Promise<LuckyExcelSheet[]>((resolve) =>
            LuckyExcel.transformExcelToLucky(
                new File([bytes], "contracts.xlsx"),
                (json) => resolve(json.sheets),
            ),
        );
        const cells = (sheets[0].celldata as { r: number; v: TestCell }[])
            .sort((a, b) => a.r - b.r)
            .map((entry) => entry.v);
        const stored = cells.map((cell) => cell.v);
        expect(stored[0]).toBe(date1904 ? "44255" : "45717");

        applyNumberFormats(sheets, formatter, date1904);
        expect(cells.map((cell) => cell.m)).toEqual([
            "March 1, 2025",
            "$1,200,000",
            "25%",
            "12:00",
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
        ]);
        expect(cells.map((cell) => cell.v)).toEqual(stored);
    },
);
