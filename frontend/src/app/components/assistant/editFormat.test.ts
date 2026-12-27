import { describe, expect, it } from "vitest";
import { describeEditFont, editFontPreviewClass } from "./editFormat";

describe("describeEditFont", () => {
    it("names only the properties the change sets, on or off", () => {
        expect(describeEditFont({ family: "Times New Roman", size: 14, bold: true, italic: false }))
            .toBe("Times New Roman, 14 pt, Bold, Not italic");
        expect(describeEditFont({ underline: true })).toBe("Underlined");
        expect(describeEditFont({ underline: false, bold: false })).toBe("Not bold, Not underlined");
    });

    it("is empty without a change", () => {
        expect(describeEditFont(undefined)).toBe("");
        expect(describeEditFont({})).toBe("");
    });
});

describe("editFontPreviewClass", () => {
    it("previews what the change turns on", () => {
        expect(editFontPreviewClass({ bold: true, italic: true, underline: true })).toBe("font-bold italic underline");
        expect(editFontPreviewClass({ bold: false, size: 12 })).toBe("");
        expect(editFontPreviewClass(undefined)).toBe("");
    });
});
