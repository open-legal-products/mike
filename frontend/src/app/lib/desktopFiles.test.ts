import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./target", () => ({ DESKTOP: true }));

import {
    fileManagerName,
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

    it("has nothing to move where there is no window to ask", async () => {
        expect(await trashDocumentFile("doc-1")).toBe(true);
        expect(await trashProjectFolder("p-1")).toBe(true);
        expect(await showDocumentFile("doc-1")).toBe(false);
    });
});
