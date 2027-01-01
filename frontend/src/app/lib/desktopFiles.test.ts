import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./target", () => ({ DESKTOP: true }));

import {
    fileManagerName,
    hasDesktopFiles,
    openDesktopFolder,
    trashFolder,
    showInFileManagerLabel,
    trashDocumentFile,
    trashName,
    trashProjectFolder,
    showDocumentFile,
} from "./desktopFiles";

const bridge = (platform: string, files: Record<string, unknown> = {}) => {
    window.mikeDesktop = { platform, files } as unknown as Window["mikeDesktop"];
};

afterEach(() => {
    delete window.mikeDesktop;
});

describe("the names each system uses", () => {
    it("says Finder and Trash on a Mac", () => {
        bridge("darwin");
        expect([fileManagerName(), showInFileManagerLabel(), trashName()]).toEqual([
            "Finder",
            "Show in Finder",
            "Trash",
        ]);
    });

    it("says File Explorer and Recycle Bin on Windows", () => {
        bridge("win32");
        expect([fileManagerName(), showInFileManagerLabel(), trashName()]).toEqual([
            "File Explorer",
            "Show in File Explorer",
            "Recycle Bin",
        ]);
    });
});

describe("moving to the Trash before deleting", () => {
    it("passes on whether the file could be moved", async () => {
        const trash = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        bridge("darwin", { trash });
        expect(await trashDocumentFile("doc-1")).toBe(true);
        expect(await trashDocumentFile("doc-2")).toBe(false);
        expect(trash.mock.calls).toEqual([["doc-1"], ["doc-2"]]);
    });

    it("asks the window to move a project's folder", async () => {
        const trashProject = vi.fn().mockResolvedValue(true);
        bridge("darwin", { trashProjectFolder: trashProject });
        expect(await trashProjectFolder("p-1")).toBe(true);
        expect(trashProject).toHaveBeenCalledWith("p-1");
    });

    it("asks the window to move a folder and the files in it", async () => {
        const trash = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        bridge("darwin", { trashFolder: trash });
        expect(await trashFolder("library", "f-1")).toBe(true);
        expect(await trashFolder("project", "f-2")).toBe(false);
        expect(trash.mock.calls).toEqual([["library", "f-1"], ["project", "f-2"]]);
    });

    it("has nothing to move where there is no window to ask", async () => {
        expect(await trashDocumentFile("doc-1")).toBe(true);
        expect(await trashFolder("library", "f-1")).toBe(true);
        expect(await trashProjectFolder("p-1")).toBe(true);
        expect(await showDocumentFile("doc-1")).toBe(false);
        expect(await openDesktopFolder("library")).toBe(false);
    });
});

describe("the person's folders", () => {
    it("can be reached only through the window", () => {
        expect(hasDesktopFiles()).toBe(false);
        bridge("darwin");
        expect(hasDesktopFiles()).toBe(true);
    });

    it("shows a document's file, and opens a folder", async () => {
        const show = vi.fn().mockResolvedValue(true);
        const open = vi.fn().mockResolvedValue(true);
        bridge("darwin", { show, open });
        expect(await showDocumentFile("doc-1")).toBe(true);
        expect(await openDesktopFolder({ project: "p-1" })).toBe(true);
        expect(show).toHaveBeenCalledWith("doc-1");
        expect(open).toHaveBeenCalledWith({ project: "p-1" });
    });
});
