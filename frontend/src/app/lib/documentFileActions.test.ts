import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearToasts, getSnapshot } from "@mike/client";

const { showDocumentFile } = vi.hoisted(() => ({ showDocumentFile: vi.fn() }));
vi.mock("./desktopFiles", () => ({
    showDocumentFile,
    showInFileManagerLabel: () => "Show in Finder",
    trashName: () => "Trash",
}));
vi.mock("./mikeApi", () => ({ listDocumentVersions: vi.fn() }));

import {
    documentFileActionLabel,
    notifyDocumentsAdded,
    showDocumentFileOr,
} from "./documentFileActions";

beforeEach(() => {
    vi.clearAllMocks();
    clearToasts();
});

// The web app is unchanged: a document is downloaded, and an upload that
// worked says nothing more.
describe("document file actions in the web app", () => {
    it("keeps Download", async () => {
        expect(documentFileActionLabel()).toBe("Download");
        const download = vi.fn();
        await showDocumentFileOr({ documentId: "doc-1" }, download);
        expect(download).toHaveBeenCalledTimes(1);
        expect(showDocumentFile).not.toHaveBeenCalled();
    });

    it("shows no notice after an upload", () => {
        notifyDocumentsAdded([{ id: "doc-1", filename: "Lease.pdf" }]);
        expect(getSnapshot()).toHaveLength(0);
    });
});
