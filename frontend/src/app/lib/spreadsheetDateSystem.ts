import JSZip from "jszip";

/** Whether the workbook counts dates from 1904, or null if that can't be read. */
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
