import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Document, Folder } from "@/app/components/shared/types";

// The desktop app (frontend/desktopBuild.ts): a document in a project's
// explorer is a file in the project's folder, so it is shown there.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));

const { showDocumentFile, getDocumentUrl, downloadDocumentsZip, listDocumentVersions } =
    vi.hoisted(() => ({
        showDocumentFile: vi.fn(),
        getDocumentUrl: vi.fn(),
        downloadDocumentsZip: vi.fn(),
        listDocumentVersions: vi.fn(),
    }));
vi.mock("@/app/lib/desktopFiles", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/desktopFiles")>()),
    showDocumentFile,
}));
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    getDocumentUrl,
    downloadDocumentsZip,
    listDocumentVersions,
}));

import { useExplorerDownload } from "./useExplorerDownload";

const documentFile = { id: "doc-1", filename: "Lease.docx" } as Document;
const folder = { id: "folder-1", name: "Drafts" } as Folder;
let downloads: string[];

beforeEach(() => {
    vi.clearAllMocks();
    downloads = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
        this: HTMLAnchorElement,
    ) {
        downloads.push(this.download);
    });
    vi.stubGlobal(
        "URL",
        class extends URL {
            static createObjectURL = vi.fn(() => "blob:archive");
            static revokeObjectURL = vi.fn();
        },
    );
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe("explorer downloads in the desktop app", () => {
    it("shows a document's file in place of downloading it", async () => {
        showDocumentFile.mockResolvedValue(true);
        const { result } = renderHook(() => useExplorerDownload());
        await act(async () => {
            await result.current.downloadDocument(documentFile);
        });
        expect(showDocumentFile).toHaveBeenCalledWith("doc-1");
        expect(getDocumentUrl).not.toHaveBeenCalled();
        expect(downloads).toEqual([]);
        expect(result.current.downloading).toBe(false);
    });

    it("downloads when the file cannot be shown", async () => {
        showDocumentFile.mockResolvedValue(false);
        getDocumentUrl.mockResolvedValue({ url: "https://files.example/lease", filename: "Lease.docx" });
        const { result } = renderHook(() => useExplorerDownload());
        await act(async () => {
            await result.current.downloadDocument(documentFile);
        });
        expect(downloads).toEqual(["Lease.docx"]);
    });

    it("downloads an earlier version", async () => {
        listDocumentVersions.mockResolvedValue({ current_version_id: "v2", versions: [] });
        getDocumentUrl.mockResolvedValue({ url: "https://files.example/v1", filename: "Lease.docx" });
        const { result } = renderHook(() => useExplorerDownload());
        await act(async () => {
            await result.current.downloadDocument(documentFile, "v1");
        });
        expect(showDocumentFile).not.toHaveBeenCalled();
        expect(getDocumentUrl).toHaveBeenCalledWith("doc-1", "v1");
    });

    it("still downloads a folder as an archive", async () => {
        downloadDocumentsZip.mockResolvedValue(new Blob(["zip"], { type: "application/zip" }));
        const { result } = renderHook(() => useExplorerDownload());
        await act(async () => {
            await result.current.downloadFolder(folder);
        });
        expect(showDocumentFile).not.toHaveBeenCalled();
        expect(downloadDocumentsZip).toHaveBeenCalledWith([], ["folder-1"]);
    });
});
