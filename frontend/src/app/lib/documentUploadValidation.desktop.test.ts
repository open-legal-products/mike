import { describe, expect, it, vi } from "vitest";

// The desktop app (frontend/desktopBuild.ts) refuses a file it cannot open
// with a message that names it.
vi.mock("./target", () => ({ DESKTOP: true }));

import {
    formatUnsupportedDocumentWarning,
    partitionSupportedDocumentFiles,
} from "./documentUploadValidation";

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

describe("partitionSupportedDocumentFiles in the desktop app", () => {
    // Word's lock on an open document ends in .docx, and a copy made on a
    // disk that is not a Mac's leaves "._Lease.pdf" beside Lease.pdf. Neither
    // is a document: they are not counted, not added, and nothing is said.
    it("does not take a file nobody chose for a document, whatever its name ends in", () => {
        const lease = file("Lease.docx");
        const lock = file("~$Lease.docx");
        const shadow = file("._Lease.pdf");
        const notes = file("Notes.txt");
        const { supported, unsupported } = partitionSupportedDocumentFiles([lease, lock, shadow, notes]);
        expect(supported).toEqual([lease]);
        expect(unsupported).toEqual([lock, shadow, notes]);
        expect(formatUnsupportedDocumentWarning(unsupported)).toBe(
            "Notes.txt was not added. Mike opens PDF, Word, Excel and PowerPoint files.",
        );
    });
});
