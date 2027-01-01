import { afterEach, describe, expect, it, vi } from "vitest";

// The desktop app (frontend/desktopBuild.ts): documents are files in the
// person's folders, so it says Add where the web app says Upload, and Delete
// moves a file to the Trash.
vi.mock("./target", () => ({ DESKTOP: true }));

import {
    ADD_WORD,
    ADD_WORD_LOWER,
    ADDED_WORD,
    ADDED_WORD_LOWER,
    ADDING_WORD,
    addWording,
    filesNotAddedMessage,
    mayHaveEarlierVersions,
    moveDocumentsToTrashQuestion,
    moveFolderToTrashQuestion,
    moveItemsToTrashQuestion,
    moveToTrashLabels,
} from "./documentWording";

const bridge = (platform: string) => {
    window.mikeDesktop = { platform } as unknown as Window["mikeDesktop"];
};

afterEach(() => {
    delete window.mikeDesktop;
});

describe("the desktop app's word for adding documents", () => {
    it("is Add in every form", () => {
        expect([ADD_WORD, ADD_WORD_LOWER, ADDING_WORD, ADDED_WORD, ADDED_WORD_LOWER]).toEqual([
            "Add",
            "add",
            "Adding",
            "Added",
            "added",
        ]);
    });

    it("puts the shared upload client's sentences in that word", () => {
        expect(addWording("Lease.pdf could not be uploaded. Please try again.")).toBe(
            "Lease.pdf could not be added. Please try again.",
        );
        expect(addWording("You can upload at most 50 files at a time.")).toBe(
            "You can add at most 50 files at a time.",
        );
        expect(addWording("Each uploaded file must be 100 MB or smaller.")).toBe(
            "Each file must be 100 MB or smaller.",
        );
        expect(addWording("An upload batch must be 2 GB or smaller.")).toBe(
            "Files added together must be 2 GB or smaller.",
        );
        // A file keeps its name, whatever it is called.
        expect(addWording("Upload.pdf could not be uploaded. Please try again.")).toBe(
            "Upload.pdf could not be added. Please try again.",
        );
        expect(
            addWording("Each uploaded file.pdf, You can upload.docx could not be uploaded. Please try again."),
        ).toBe("Each uploaded file.pdf, You can upload.docx could not be added. Please try again.");
        expect(addWording("Some documents could not be uploaded.")).toBe(
            "Some documents could not be added.",
        );
        expect(
            addWording("An upload is already in progress. Wait for it to finish, then add the files again."),
        ).toBe("Adding files is already in progress. Wait for it to finish, then add the files again.");
        expect(addWording("Version upload failed.")).toBe("The version could not be added.");
    });

    // A sentence about a file's contents begins with the file's name, and
    // the name may begin like one of the sentences that name no file.
    it.each([
        "Each uploaded file.pdf is not a valid PDF file.",
        "You can upload.docx is not a valid DOCX file.",
        "An upload is.pdf, Version upload failed.pdf are not valid PDF files.",
        "An upload batch must be.pdf is too large or complex to process.",
    ])("leaves a file's name alone in a sentence about its contents: %s", (sentence) => {
        expect(addWording(sentence)).toBe(sentence);
    });

    it("names each refused file and says what Mike opens", () => {
        expect(filesNotAddedMessage(["Notes.txt"])).toBe(
            "Notes.txt was not added. Mike opens PDF, Word, Excel and PowerPoint files.",
        );
        expect(filesNotAddedMessage(["Notes.txt", "Photo.png"])).toBe(
            "Notes.txt and Photo.png were not added. Mike opens PDF, Word, Excel and PowerPoint files.",
        );
        expect(filesNotAddedMessage(["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"])).toBe(
            "a.txt, b.txt, c.txt and 2 more were not added. Mike opens PDF, Word, Excel and PowerPoint files.",
        );
    });
});

describe("whether a delete may lose earlier versions", () => {
    it("goes by the higher of the version in use and the newest one held", () => {
        expect(mayHaveEarlierVersions({})).toBe(false);
        expect(mayHaveEarlierVersions({ active_version_number: 1, latest_version_number: null })).toBe(false);
        expect(mayHaveEarlierVersions({ active_version_number: 3 })).toBe(true);
        // An edit that was not finished: version 1 is in use, version 2 is held.
        expect(mayHaveEarlierVersions({ active_version_number: 1, latest_version_number: 2 })).toBe(true);
        expect(mayHaveEarlierVersions({ active_version_number: null, latest_version_number: 2 })).toBe(true);
    });

    it("takes a document nothing is known of to have some", () => {
        expect(mayHaveEarlierVersions(undefined)).toBe(true);
        expect(mayHaveEarlierVersions(null)).toBe(true);
    });
});

describe("asking before a delete on the desktop app", () => {
    it("names the document, or counts several, and says Trash on a Mac", () => {
        bridge("darwin");
        expect(moveDocumentsToTrashQuestion(["Lease.pdf"])).toBe("Move Lease.pdf to the Trash?");
        expect(moveDocumentsToTrashQuestion(["a.pdf", "b.pdf", "c.pdf"])).toBe(
            "Move 3 documents to the Trash?",
        );
        expect(moveFolderToTrashQuestion("Diligence")).toBe(
            "Move Diligence and the documents in it to the Trash?",
        );
        expect(moveItemsToTrashQuestion("2 folders and 1 file")).toBe(
            "Move 2 folders and 1 file to the Trash?",
        );
        expect(moveToTrashLabels()).toEqual({
            confirm: "Move to Trash",
            loading: "Moving to Trash...",
            complete: "Moved to Trash",
        });
    });

    it("says Recycle Bin on Windows", () => {
        bridge("win32");
        expect(moveDocumentsToTrashQuestion(["Lease.pdf"])).toBe(
            "Move Lease.pdf to the Recycle Bin?",
        );
        expect(moveToTrashLabels().confirm).toBe("Move to Recycle Bin");
    });
});
