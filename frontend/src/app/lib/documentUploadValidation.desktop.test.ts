import { describe, expect, it, vi } from "vitest";

// The desktop app (frontend/desktopBuild.ts) refuses a file it cannot open
// with a message that names it.
vi.mock("./target", () => ({ DESKTOP: true }));

import { formatUnsupportedDocumentWarning } from "./documentUploadValidation";

const file = (name: string) => new File(["x"], name);

describe("formatUnsupportedDocumentWarning in the desktop app", () => {
    it("names the refused file", () => {
        expect(formatUnsupportedDocumentWarning([file("Notes.txt")])).toBe(
            "Notes.txt was not added. Mike opens PDF, Word, Excel and PowerPoint files.",
        );
    });

    it("says nothing about the files a dropped folder carries that nobody chose", () => {
        expect(
            formatUnsupportedDocumentWarning([
                file(".DS_Store"),
                file("Thumbs.db"),
                file("desktop.ini"),
                file("~$Lease.docx"),
            ]),
        ).toBeNull();
        expect(formatUnsupportedDocumentWarning([file(".DS_Store"), file("Notes.txt")])).toBe(
            "Notes.txt was not added. Mike opens PDF, Word, Excel and PowerPoint files.",
        );
    });

    it("has nothing to say when every file was taken", () => {
        expect(formatUnsupportedDocumentWarning([])).toBeNull();
    });
});
