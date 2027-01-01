import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelDocument } from "./types";
import type { DocxSaveState } from "./views/DocxRenderer.types";

// The desktop app (frontend/desktopBuild.ts): the open document is a file
// in the person's folder, so the title row shows it there where the web app
// downloads it.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));

const { showDocumentFile, listDocumentVersions, downloadDocumentFile } = vi.hoisted(() => ({
    showDocumentFile: vi.fn(),
    listDocumentVersions: vi.fn(),
    downloadDocumentFile: vi.fn(),
}));
vi.mock("@/app/lib/downloadDocument", () => ({ downloadDocumentFile }));
vi.mock("@/app/lib/desktopFiles", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/desktopFiles")>()),
    showDocumentFile,
}));
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    listDocumentVersions,
}));

import { DocumentTitleRow } from "./DocumentTitleRow";

const document = {
    document_id: "doc-1",
    version_id: "v2",
    title: "Agreement.docx",
    type: "docx",
    metadata: [],
} as unknown as PanelDocument;

beforeEach(() => {
    vi.clearAllMocks();
    listDocumentVersions.mockResolvedValue({ current_version_id: "v2", versions: [] });
});

describe("DocumentTitleRow in the desktop app", () => {
    it("shows the file in Finder and does not download it", async () => {
        showDocumentFile.mockResolvedValue(true);
        const onDownload = vi.fn();
        render(<DocumentTitleRow document={document} isReloading={false} onDownload={onDownload} />);
        expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
        await userEvent.click(screen.getByRole("button", { name: "Show in Finder" }));
        await waitFor(() => expect(showDocumentFile).toHaveBeenCalledWith("doc-1"));
        expect(onDownload).not.toHaveBeenCalled();
    });

    it("downloads when the file cannot be shown", async () => {
        showDocumentFile.mockResolvedValue(false);
        const onDownload = vi.fn().mockResolvedValue(undefined);
        render(<DocumentTitleRow document={document} isReloading={false} onDownload={onDownload} />);
        await userEvent.click(screen.getByRole("button", { name: "Show in Finder" }));
        await waitFor(() => expect(onDownload).toHaveBeenCalledTimes(1));
    });

    it("downloads an earlier version, which is not the file in the folder", async () => {
        const onDownload = vi.fn().mockResolvedValue(undefined);
        render(
            <DocumentTitleRow
                document={{ ...document, version_id: "v1" }}
                isReloading={false}
                onDownload={onDownload}
            />,
        );
        await userEvent.click(screen.getByRole("button", { name: "Show in Finder" }));
        await waitFor(() => expect(onDownload).toHaveBeenCalledTimes(1));
        expect(showDocumentFile).not.toHaveBeenCalled();
    });

    // The editor's own download gives what is on screen when it is called.
    // Another version opened while the file was being looked for is not
    // what was asked for, so the version that was asked for is fetched.
    it("downloads the version that was asked for when another is opened meanwhile", async () => {
        let answer!: (value: unknown) => void;
        listDocumentVersions.mockReturnValue(new Promise((resolve) => (answer = resolve)));
        downloadDocumentFile.mockResolvedValue(undefined);
        const onDownload = vi.fn().mockResolvedValue(undefined);
        const { rerender } = render(
            <DocumentTitleRow
                document={{ ...document, version_id: "v1" }}
                isReloading={false}
                onDownload={onDownload}
            />,
        );
        await userEvent.click(screen.getByRole("button", { name: "Show in Finder" }));

        rerender(<DocumentTitleRow document={document} isReloading={false} onDownload={onDownload} />);
        answer({ current_version_id: "v2", versions: [] });

        await waitFor(() =>
            expect(downloadDocumentFile).toHaveBeenCalledWith("doc-1", "v1", "Agreement.docx"),
        );
        expect(onDownload).not.toHaveBeenCalled();
        expect(showDocumentFile).not.toHaveBeenCalled();
    });

    // Typed a moment ago: the save has not happened, so the file in the
    // folder does not hold it. What the editor holds is downloaded.
    it.each([
        ["not saved yet", { ready: true, dirty: true, status: "idle", error: null }],
        ["waiting to be saved", { ready: true, dirty: true, status: "pending", error: null }],
        ["being saved", { ready: true, dirty: false, status: "saving", error: null }],
    ] as [string, DocxSaveState][])("keeps Download for edits that are %s", async (_, state) => {
        const onDownload = vi.fn().mockResolvedValue(undefined);
        render(
            <DocumentTitleRow document={document} isReloading={false} saveState={state} onDownload={onDownload} />,
        );
        await userEvent.click(screen.getByRole("button", { name: "Download" }));
        await waitFor(() => expect(onDownload).toHaveBeenCalledTimes(1));
        expect(showDocumentFile).not.toHaveBeenCalled();
    });

    it("shows the file again once the edits are saved", async () => {
        showDocumentFile.mockResolvedValue(true);
        const saved: DocxSaveState = { ready: true, dirty: false, status: "saved", error: null };
        const onDownload = vi.fn();
        render(
            <DocumentTitleRow document={document} isReloading={false} saveState={saved} onDownload={onDownload} />,
        );
        await userEvent.click(screen.getByRole("button", { name: "Show in Finder" }));
        await waitFor(() => expect(showDocumentFile).toHaveBeenCalled());
        expect(onDownload).not.toHaveBeenCalled();
    });

    it("keeps Download for edits that could not be saved to the file", async () => {
        const failed: DocxSaveState = {
            ready: true,
            dirty: true,
            status: "error",
            error: "Your changes could not be saved.",
        };
        const onDownload = vi.fn().mockResolvedValue(undefined);
        render(
            <DocumentTitleRow document={document} isReloading={false} saveState={failed} onDownload={onDownload} />,
        );
        await userEvent.click(screen.getByRole("button", { name: "Download" }));
        await waitFor(() => expect(onDownload).toHaveBeenCalledTimes(1));
        expect(showDocumentFile).not.toHaveBeenCalled();
    });
});
