import * as formatter from "@fortune-sheet/core";
import JSZip from "jszip";
import { expect, it } from "vitest";
import {
    applyNumberFormats,
    findFormattedNumbers,
    readUses1904Dates,
} from "./spreadsheetNumberFormats";

it.each([
    ["$#,##0", "n", "1200000", "$1,200,000"],
    ["0%", "n", "0.25", "25%"],
    ["h:mm", "n", "0.5", "12:00"],
    ["[h]:mm", "n", "0", "0:00"],
    ["[h]:mm", "n", "0.3125", "7:30"],
    ["[hh]:mm:ss", "n", "0.3125", "07:30:00"],
    ["[h]:mm;@", "n", "0.3125", "7:30"],
    ["[h]:mm", "n", "1.3125", "31:30"],
    ["[mm]:ss", "n", "0.0625", undefined],
    ['0.0 "[h]"', "n", "0.5", "0.5 [h]"],
    ["0.00", "s", "00123", undefined],
    ["yyyy-mm-dd", "n", "45717", undefined],
])("formats %s (type %s) of %s as %s", (fa, t, v, expected) => {
    const cell: { ct: object; v: string; m?: string } = { ct: { fa, t }, v };
    const sheets = [{ name: "Sheet1", celldata: [{ r: 0, c: 0, v: cell }] }];
    // null: the date system is unknown, so dates keep their stored number.
    applyNumberFormats(findFormattedNumbers(sheets), formatter, null);
    expect(cell).toEqual({ ct: { fa, t }, v, m: expected });
});

it.each([
    ["dd.mm.yyyy", "45717", "01.03.2025"],
    ["d. mmmm yyyy", "45717", "1. March 2025"],
    ["dd\\.mm\\.yyyy", "45717", "01.03.2025"],
    ["hh.mm", "0.5", "12.00"],
    ["mm:ss.0", "0.01", "14:24.0"],
])("formats dots in the date format %s", (fa, v, expected) => {
    const cell: { ct: object; v: string; m?: string } = { ct: { fa }, v };
    applyNumberFormats([cell], formatter, false);
    expect(cell.m).toBe(expected);
});

it.each([
    ["mmmm h:mm", "44255", "March 0:00"],
    ['yyyy "[h]"', "44255", "2025 [h]"],
    ["h:mm", "0.5", "12:00"],
    ["mm:ss", "0.01", "14:24"],
])("formats %s in a 1904 workbook", (fa, v, expected) => {
    const cell: { ct: object; v: string; m?: string } = { ct: { fa }, v };
    applyNumberFormats([cell], formatter, true);
    expect(cell.m).toBe(expected);
});

it("shortens unformatted long decimals but leaves short values alone", () => {
    const total: { v: string; m?: string } = { v: "0.30000000000000004" };
    const rate: { v: string; m?: string } = { v: "2.5000000000000001E-2" };
    const section = { v: "1.10" };
    const celldata = [{ v: total }, { v: rate }, { v: section }];
    const sheets = [{ name: "Sheet1", celldata }];
    applyNumberFormats(findFormattedNumbers(sheets), formatter, false);
    expect(total.m).toBe("0.3");
    expect(rate.m).toBe("0.025");
    expect(section).toEqual({ v: "1.10" });
});

it("marks a red negative as a number so that it is drawn in red", () => {
    const cell = { ct: { fa: "#,##0;[Red]#,##0" }, v: "-1234" };
    applyNumberFormats([cell], formatter, false);
    expect(cell).toEqual({
        ct: { fa: "#,##0;[Red]#,##0", t: "n" },
        v: "-1234",
        m: "1,234",
    });
});

it("keeps going when one cell cannot be formatted", () => {
    const bad = { ct: { fa: "bad" }, v: "1" };
    const good: { ct: object; v: string; m?: string } = { ct: { fa: "0.00" }, v: "2" };
    const update = (format: string, value: number) => {
        if (format === "bad") throw new Error("synthetic");
        return value.toFixed(2);
    };
    applyNumberFormats([bad, good], { is_date: () => false, update }, false);
    expect(bad).toEqual({ ct: { fa: "bad" }, v: "1" });
    expect(good.m).toBe("2.00");
});

it("returns null when the date system cannot be read", async () => {
    const zipped = (path: string, xml: string) =>
        new JSZip().file(path, xml).generateAsync({ type: "arraybuffer" });
    const notZip = new TextEncoder().encode("not a zip").buffer;
    expect(await readUses1904Dates(notZip)).toBeNull();
    expect(await readUses1904Dates(await zipped("other.xml", "<a/>"))).toBeNull();
    expect(
        await readUses1904Dates(await zipped("xl/workbook.xml", "<workbook>")),
    ).toBeNull();
});
