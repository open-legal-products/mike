import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Document } from "@/app/components/shared/types";
import type { DocumentVersion } from "@/app/lib/mikeApi";

// The desktop app (frontend/desktopBuild.ts): the document in the panel is
// a file in the person's folder, and Delete moves it to the Trash.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));
vi.mock(
    "@/app/components/sharing",
    () => import("@/app/components/sharing/desktop"),
);
vi.mock("@/app/components/shared/views/DocxView", () => ({
    DocxView: () => <div data-testid="docx-view" />,
}));
vi.mock("@/app/components/shared/views/PdfView", () => ({
    PdfView: () => <div data-testid="pdf-view" />,
}));

import { DocumentSidePanel } from "./DocumentSidePanel";

const doc: Document = {
    id: "doc-1",
    project_id: "project-1",
    filename: "Lease.docx",
    file_type: "docx",
    storage_path: "documents/lease.docx",
    pdf_storage_path: null,
    size_bytes: 1024,
    page_count: null,
    structure_tree: null,
    status: "ready",
    created_at: "2026-09-27T00:00:00Z",
};

const version = (n: number): DocumentVersion => ({
    id: `v${n}`,
    version_number: n,
    source: "upload",
    created_at: `2026-09-0${n}T00:00:00Z`,
    filename: "Lease.docx",
});

function renderPanel(
    options: { fileOnDisk?: boolean; versions?: DocumentVersion[]; doc?: Document } = {},
) {
    const onDelete = vi.fn().mockResolvedValue(undefined);
    render(
        <DocumentSidePanel
            doc={options.doc ?? doc}
            versions={options.versions ?? [version(1)]}
            versionsLoading={false}
            fileOnDisk={options.fileOnDisk}
            onClose={vi.fn()}
            onLoadVersions={vi.fn()}
            onSelectVersion={vi.fn()}
            onDownloadDocument={vi.fn()}
            onDownloadVersion={vi.fn()}
            onRenameVersion={vi.fn()}
            onDeleteVersion={vi.fn()}
            onUploadNewVersion={vi.fn()}
            onReplaceVersion={vi.fn()}
            onDelete={onDelete}
        />,
    );
    return onDelete;
}

afterEach(() => {
    delete window.mikeDesktop;
});

describe("DocumentSidePanel in the desktop app", () => {
    it("asks before moving the document to the Trash, even with one version", async () => {
        const user = userEvent.setup();
        const onDelete = renderPanel({ fileOnDisk: true });
        await user.click(screen.getByRole("button", { name: "Delete" }));

        const dialog = screen.getByRole("dialog", { name: "Move Lease.docx to the Trash?" });
        expect(within(dialog).queryByText(/other versions/)).toBeNull();
        expect(onDelete).not.toHaveBeenCalled();
        await user.click(within(dialog).getByRole("button", { name: "Move to Trash" }));
        await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
    });

    it("says what happens to other versions, which the Trash does not hold", async () => {
        const user = userEvent.setup();
        renderPanel({ fileOnDisk: true, versions: [version(1), version(2)] });
        await user.click(screen.getByRole("button", { name: "Delete" }));
        const dialog = screen.getByRole("dialog", { name: "Move Lease.docx to the Trash?" });
        expect(within(dialog).getByText("Its other versions are deleted.")).toBeVisible();
    });

    // Delete can be pressed before the history has loaded, or after it
    // failed to. What is lost must not go unsaid for want of a list.
    it.each([
        ["the document is known to have more", { ...doc, latest_version_number: 3 }, true],
        ["nothing says how many there are", doc, true],
        ["only the version in use is known", { ...doc, active_version_number: 1 }, true],
        ["the document is known to have one", { ...doc, latest_version_number: 1 }, false],
    ])("goes by the document while its history is not loaded: %s", async (_, row, warns) => {
        const user = userEvent.setup();
        renderPanel({ fileOnDisk: true, versions: [], doc: row });
        await user.click(screen.getByRole("button", { name: "Delete" }));
        const dialog = screen.getByRole("dialog", { name: "Move Lease.docx to the Trash?" });
        expect(within(dialog).queryAllByText("Its other versions are deleted.")).toHaveLength(
            warns ? 1 : 0,
        );
    });

    it("says Add for a new version", () => {
        renderPanel({ fileOnDisk: true });
        expect(screen.getByRole("button", { name: /Add new version/ })).toBeVisible();
        expect(screen.queryByText(/upload/i)).toBeNull();
    });

    it("deletes a document that is not a file on disk as the web app does", async () => {
        const user = userEvent.setup();
        const onDelete = renderPanel();
        await user.click(screen.getByRole("button", { name: "Delete" }));
        // One version and no file in a folder: no question, as before.
        await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole("dialog", { name: /Trash/ })).toBeNull();
    });
});
