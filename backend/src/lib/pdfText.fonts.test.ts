import path from "path";
import { describe, expect, it } from "vitest";
import { STANDARD_FONT_DATA_URL, standardFontFolder } from "./pdfText";

describe("where pdf.js finds its standard fonts", () => {
  it("ends in a forward slash on this computer", () => {
    expect(STANDARD_FONT_DATA_URL).toMatch(/standard_fonts\/$/);
  });

  // pdf.js refuses an address that ends in a backslash ("must include
  // trailing slash"), which made every such PDF unreadable on Windows.
  it("ends in a forward slash on Windows too", () => {
    expect(
      standardFontFolder("D:\\a\\backend\\node_modules\\pdfjs-dist\\package.json", path.win32),
    ).toBe("D:\\a\\backend\\node_modules\\pdfjs-dist\\standard_fonts/");
  });

  it("is the same folder as before on macOS and Linux", () => {
    expect(standardFontFolder("/app/node_modules/pdfjs-dist/package.json", path.posix)).toBe(
      "/app/node_modules/pdfjs-dist/standard_fonts/",
    );
  });
});
