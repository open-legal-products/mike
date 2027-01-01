import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearToasts, getSnapshot } from "@mike/client";

// The desktop app (frontend/desktopBuild.ts): a document is a file in the
// person's folder, so Download is Show in Finder, and adding documents ends
// with a notice that offers the same.
vi.mock("./target", () => ({ DESKTOP: true }));

const { showDocumentFile, listDocumentVersions } = vi.hoisted(() => ({
    showDocumentFile: vi.fn(),
    listDocumentVersions: vi.fn(),
}));
vi.mock("./desktopFiles", () => ({
    showDocumentFile,
    showInFileManagerLabel: () => "Show in Finder",
    trashName: () => "Trash",
}));
vi.mock("./mikeApi", () => ({ listDocumentVersions }));

import {
    documentFileActionLabel,
    notifyDocumentsAdded,
    showDocumentFileIfCurrent,
    showDocumentFileOr,
} from "./documentFileActions";

beforeEach(() => {
    vi.clearAllMocks();
    clearToasts();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("Show in Finder in place of Download", () => {
    it("is what the action is called", () => {
        expect(documentFileActionLabel()).toBe("Show in Finder");
    });

    it("shows the document's file and does not download it", async () => {
        showDocumentFile.mockResolvedValue(true);
        const download = vi.fn();
        await showDocumentFileOr({ documentId: "doc-1" }, download);
        expect(showDocumentFile).toHaveBeenCalledWith("doc-1");
        expect(download).not.toHaveBeenCalled();
    });

    it("downloads when there is no file to show", async () => {
        showDocumentFile.mockResolvedValue(false);
        const download = vi.fn();
        await showDocumentFileOr({ documentId: "template-1" }, download);
        expect(download).toHaveBeenCalledTimes(1);
    });

    it("downloads when the window cannot be asked", async () => {
        showDocumentFile.mockRejectedValue(new Error("no window"));
        const download = vi.fn();
        await showDocumentFileOr({ documentId: "doc-1" }, download);
        expect(download).toHaveBeenCalledTimes(1);
    });

    it("shows the file for the version that is in the folder", async () => {
        showDocumentFile.mockResolvedValue(true);
        listDocumentVersions.mockResolvedValue({ current_version_id: "v2", versions: [] });
        expect(await showDocumentFileIfCurrent("doc-1", "v2")).toBe(true);
        expect(showDocumentFile).toHaveBeenCalledWith("doc-1");
    });

    it("downloads an earlier version, which is not a file in the folder", async () => {
        listDocumentVersions.mockResolvedValue({ current_version_id: "v2", versions: [] });
        const download = vi.fn();
        await showDocumentFileOr({ documentId: "doc-1", versionId: "v1" }, download);
        expect(showDocumentFile).not.toHaveBeenCalled();
        expect(download).toHaveBeenCalledTimes(1);
    });
});

describe("the notice after documents are added", () => {
    it("names one document and offers Show in Finder", async () => {
        showDocumentFile.mockResolvedValue(true);
        notifyDocumentsAdded([{ id: "doc-1", filename: "Lease.pdf" }]);
        const [toast] = getSnapshot();
        expect(toast).toMatchObject({ tone: "success", title: "Added", message: "Lease.pdf" });
        expect(toast.actions?.map((action) => action.label)).toEqual(["Show in Finder"]);
        await toast.actions![0].onClick();
        expect(showDocumentFile).toHaveBeenCalledWith("doc-1");
    });

    it("counts several documents", () => {
        notifyDocumentsAdded([
            { id: "doc-1", filename: "a.pdf" },
            { id: "doc-2", filename: "b.pdf" },
            { id: "doc-3", filename: "c.pdf" },
        ]);
        expect(getSnapshot()[0]).toMatchObject({ title: "Added", message: "3 documents" });
    });

    it("says nothing when no document was added", () => {
        notifyDocumentsAdded([]);
        expect(getSnapshot()).toHaveLength(0);
    });

    it("asks again while the file is still being placed in the folder", async () => {
        vi.useFakeTimers();
        showDocumentFile
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(true);
        notifyDocumentsAdded([{ id: "doc-1", filename: "Lease.pdf" }]);
        const shown = getSnapshot()[0].actions![0].onClick();
        await vi.runAllTimersAsync();
        await shown;
        expect(showDocumentFile).toHaveBeenCalledTimes(3);
    });

    it("gives up quietly after a few seconds", async () => {
        vi.useFakeTimers();
        showDocumentFile.mockResolvedValue(false);
        notifyDocumentsAdded([{ id: "doc-1", filename: "Lease.pdf" }]);
        const shown = getSnapshot()[0].actions![0].onClick();
        await vi.advanceTimersByTimeAsync(3_000);
        await expect(shown).resolves.toBeUndefined();
        expect(showDocumentFile).toHaveBeenCalledTimes(6);
        // Only the notice itself: no error was raised.
        expect(getSnapshot().filter((toast) => toast.tone === "error")).toHaveLength(0);
    });

    it("treats a window that cannot answer as a file not yet there", async () => {
        vi.useFakeTimers();
        showDocumentFile.mockRejectedValueOnce(new Error("window closed")).mockResolvedValueOnce(true);
        notifyDocumentsAdded([{ id: "doc-1", filename: "Lease.pdf" }]);
        const shown = getSnapshot()[0].actions![0].onClick();
        await vi.runAllTimersAsync();
        await expect(shown).resolves.toBeUndefined();
        expect(showDocumentFile).toHaveBeenCalledTimes(2);
    });
});
