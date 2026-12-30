import JSZip from "jszip";
import { expect, it } from "vitest";
import { readUses1904Dates } from "./spreadsheetDateSystem";

async function workbookBytes(xml: string, path = "xl/workbook.xml") {
    const zip = new JSZip();
    zip.file(path, xml);
    return zip.generateAsync({ type: "arraybuffer" });
}
const workbookXml = (properties: string) =>
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${properties}</workbook>`;

it.each([
    ['<workbookPr date1904="1"/>', true],
    ['<workbookPr date1904="true"/>', true],
    ['<workbookPr date1904="0"/>', false],
    ['<workbookPr date1904="false"/>', false],
    ["<workbookPr/>", false],
    ["", false],
])("reads the date system from %j", async (properties, expected) => {
    const bytes = await workbookBytes(workbookXml(properties));
    expect(await readUses1904Dates(bytes)).toBe(expected);
});

it("reads the setting when the workbook uses a namespace prefix", async () => {
    const bytes = await workbookBytes(
        '<x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:workbookPr date1904="1"/></x:workbook>',
    );
    expect(await readUses1904Dates(bytes)).toBe(true);
});

it("returns null when the date system cannot be read", async () => {
    const notZip = new TextEncoder().encode("not a zip").buffer;
    expect(await readUses1904Dates(notZip)).toBeNull();
    expect(
        await readUses1904Dates(await workbookBytes("<a/>", "other.xml")),
    ).toBeNull();
    expect(await readUses1904Dates(await workbookBytes("<workbook>"))).toBeNull();
});
