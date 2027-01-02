import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearToasts } from "@mike/ui";
import { AppToasts } from "@/app/components/ui/toast";
import type { AssistantEvent } from "../shared/types";

// The desktop app (frontend/desktopBuild.ts): an edit Mike proposed is
// accepted into the person's own file, and the answer's card for the
// document shows that file in its folder.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));

const { listDocumentVersions, resolveDocumentEdit, saveDocumentEditsAsCopy, showDocumentFile } =
    vi.hoisted(() => ({
        listDocumentVersions: vi.fn(),
        resolveDocumentEdit: vi.fn(),
        saveDocumentEditsAsCopy: vi.fn(),
        showDocumentFile: vi.fn(),
    }));
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    listDocumentVersions,
    resolveDocumentEdit,
    saveDocumentEditsAsCopy,
}));
vi.mock("@/app/lib/desktopFiles", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/desktopFiles")>()),
    showDocumentFile,
}));

import { MikeApiError } from "@/app/lib/mikeApi";
import { AssistantMessage } from "./AssistantMessage";

/** An answer that proposed one change to the lease. */
const answer = (editId: string): AssistantEvent[] => [
    {
        type: "doc_edited",
        filename: "Lease.docx",
        document_id: "document-1",
        version_id: "version-proposed",
        version_number: 2,
        download_url: "/documents/document-1/download",
        annotations: [
            {
                edit_id: editId,
                document_id: "document-1",
                version_id: "version-proposed",
                version_number: 2,
                change_id: `change-${editId}`,
                deleted_text: "first",
                inserted_text: "fifth",
                status: "pending",
            },
        ],
    },
];

beforeEach(() => {
    vi.clearAllMocks();
    clearToasts();
});
afterEach(() => {
    clearToasts();
});

describe("AssistantMessage in the desktop app", () => {
    // Accepting the last change makes the proposal the file in the folder
    // and a version of its own: the one the answer named is no more.
    it("shows the file of the version that accepting the change left", async () => {
        resolveDocumentEdit.mockResolvedValue({
            status: "accepted",
            version_id: "version-accepted",
            download_url: "/documents/document-1/download?accepted",
        });
        listDocumentVersions.mockResolvedValue({
            current_version_id: "version-accepted",
            versions: [],
        });
        showDocumentFile.mockResolvedValue(true);
        const user = userEvent.setup();
        render(<AssistantMessage events={answer("edit-1")} />);

        await user.click(screen.getByRole("button", { name: "Accept" }));
        await waitFor(() => expect(resolveDocumentEdit).toHaveBeenCalled());
        await user.click(
            await screen.findByRole("button", { name: "Show Lease.docx in Finder" }),
        );

        // Asked about the version in the folder now, so it is shown there
        // and not downloaded as an earlier version would be.
        await waitFor(() => expect(showDocumentFile).toHaveBeenCalledWith("document-1"));
        expect(listDocumentVersions).toHaveBeenCalledWith("document-1");
    });

    // The copy takes in every change the proposal held. An answer with one
    // change has no section around its card, and is told all the same.
    it("settles a lone change when the copy was asked for from another answer", async () => {
        resolveDocumentEdit.mockRejectedValue(
            new MikeApiError({
                status: 409,
                code: "file_changed_on_disk",
                message: "The file changed on disk.",
            }),
        );
        saveDocumentEditsAsCopy.mockResolvedValue({
            filename: "Lease (Mike's edits).docx",
            accepted_edit_ids: ["edit-1", "edit-2"],
            version_id: "version-file",
            download_url: "/documents/document-1/download?file",
        });
        const asked = vi.fn();
        const other = vi.fn();
        const user = userEvent.setup();
        render(
            <>
                <div data-testid="asked">
                    <AssistantMessage events={answer("edit-1")} onEditResolved={asked} />
                </div>
                <AssistantMessage events={answer("edit-2")} onEditResolved={other} />
                <AppToasts />
            </>,
        );

        await user.click(
            within(screen.getByTestId("asked")).getByRole("button", { name: "Accept" }),
        );
        await user.click(
            within(await screen.findByRole("alert")).getByRole("button", {
                name: "Save as a copy",
            }),
        );

        await screen.findByText("Saved as a copy");
        expect(asked).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ editId: "edit-1", status: "accepted" }),
        );
        expect(other).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ editId: "edit-2", status: "accepted" }),
        );
    });

    // Every change went into the copy, so the proposal the answer's download
    // named is gone. The card names what the document shows now: the file
    // in its folder, and not a version that no longer exists.
    it("shows the document's own file once its proposal was kept as a copy", async () => {
        resolveDocumentEdit.mockRejectedValue(
            new MikeApiError({
                status: 409,
                code: "file_changed_on_disk",
                message: "The file changed on disk.",
            }),
        );
        saveDocumentEditsAsCopy.mockResolvedValue({
            filename: "Lease (Mike's edits).docx",
            accepted_edit_ids: ["edit-1"],
            version_id: "version-file",
            download_url: "/documents/document-1/download?file",
        });
        listDocumentVersions.mockResolvedValue({
            current_version_id: "version-file",
            versions: [],
        });
        showDocumentFile.mockResolvedValue(true);
        const user = userEvent.setup();
        render(
            <>
                <AssistantMessage events={answer("edit-1")} />
                <AppToasts />
            </>,
        );

        await user.click(screen.getByRole("button", { name: "Accept" }));
        await user.click(
            within(await screen.findByRole("alert")).getByRole("button", {
                name: "Save as a copy",
            }),
        );
        await screen.findByText("Saved as a copy");
        await user.click(
            await screen.findByRole("button", { name: "Show Lease.docx in Finder" }),
        );

        await waitFor(() => expect(showDocumentFile).toHaveBeenCalledWith("document-1"));
    });
});
