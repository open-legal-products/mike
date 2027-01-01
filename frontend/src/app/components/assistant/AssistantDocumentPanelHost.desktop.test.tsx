import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PanelDocument } from "../shared/types";
import type { AssistantDocumentPanel } from "./useAssistantDocumentPanel";

// The desktop app (frontend/desktopBuild.ts): a document open beside a chat
// is a file in the person's folder, and Delete moves it to the Trash.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));
vi.mock(
    "@/app/components/sharing",
    () => import("@/app/components/sharing/desktop"),
);

const { deleteDocument, getDocument, listDocumentVersions } = vi.hoisted(() => ({
    deleteDocument: vi.fn(),
    getDocument: vi.fn(),
    listDocumentVersions: vi.fn(),
}));
vi.mock("@/app/lib/mikeApi", () => ({
    MikeApiError: class MikeApiError extends Error {},
    deleteDocument,
    getDocument,
    listDocumentVersions,
    renameLibraryDocument: vi.fn(),
    renameProjectDocument: vi.fn(),
}));
vi.mock("@/app/components/modals/AddDocumentsModal", () => ({
    AddDocumentsModal: () => null,
}));

const lease = {
    document_id: "doc-1",
    title: "Lease.pdf",
    type: "pdf",
    metadata: [],
} as unknown as PanelDocument;

const note = {
    document_id: "doc-2",
    title: "Note.docx",
    type: "docx",
    metadata: [],
} as unknown as PanelDocument;

// The panel itself is not under test: only the Delete its tab actions ask for.
vi.mock("./AssistantSidePanel", () => ({
    AssistantSidePanel: ({
        documentActions,
    }: {
        documentActions: (document: PanelDocument) => { onDelete?: () => void };
    }) => (
        <>
            <button type="button" onClick={() => documentActions(lease).onDelete?.()}>
                Delete file
            </button>
            <button type="button" onClick={() => documentActions(note).onDelete?.()}>
                Delete the note
            </button>
        </>
    ),
}));

import { AssistantDocumentPanelHost } from "./AssistantDocumentPanelHost";

function renderHost() {
    const setTabs = vi.fn();
    const panel = {
        tabs: [{ id: "tab-1", kind: "document", document: lease }],
        setTabs,
        setActiveTabId: vi.fn(),
        getTargetPane: vi.fn(),
        canWrite: true,
        panelMounted: true,
        panelVisible: true,
        paneCount: 1,
        canAddToChat: true,
        activeTabId: "tab-1",
        reloadingDocIds: new Set<string>(),
    } as unknown as AssistantDocumentPanel;
    render(<AssistantDocumentPanelHost panel={panel} />);
    return setTabs;
}

beforeEach(() => {
    vi.clearAllMocks();
    deleteDocument.mockResolvedValue(undefined);
    listDocumentVersions.mockResolvedValue({ current_version_id: "v1", versions: [{ id: "v1" }] });
});

describe("AssistantDocumentPanelHost in the desktop app", () => {
    it("asks before moving the document to the Trash, by name", async () => {
        const user = userEvent.setup();
        getDocument.mockResolvedValue({ id: "doc-1", project_id: "p1", can_delete: true });
        const setTabs = renderHost();
        await user.click(screen.getByRole("button", { name: "Delete file" }));

        const dialog = await screen.findByRole("dialog", {
            name: "Move Lease.pdf to the Trash?",
        });
        expect(within(dialog).queryByText(/cannot be undone/)).toBeNull();
        expect(deleteDocument).not.toHaveBeenCalled();
        await user.click(within(dialog).getByRole("button", { name: "Move to Trash" }));
        await waitFor(() => expect(deleteDocument).toHaveBeenCalledWith("doc-1"));
        await waitFor(() => expect(setTabs).toHaveBeenCalled());
    });

    // The file can be put back from the Trash. The other versions Mike
    // kept of it cannot, and the question says so when there are any.
    it("says that the document's other versions are deleted, when it has some", async () => {
        const user = userEvent.setup();
        getDocument.mockResolvedValue({
            id: "doc-1",
            project_id: "p1",
            can_delete: true,
            active_version_number: 3,
        });
        renderHost();
        await user.click(screen.getByRole("button", { name: "Delete file" }));

        const dialog = await screen.findByRole("dialog", {
            name: "Move Lease.pdf to the Trash?",
        });
        expect(within(dialog).getByText("Its other versions are deleted.")).toBeVisible();
    });

    it("says nothing of versions for a document that has only the one", async () => {
        const user = userEvent.setup();
        getDocument.mockResolvedValue({
            id: "doc-1",
            project_id: "p1",
            can_delete: true,
            latest_version_number: 1,
        });
        renderHost();
        await user.click(screen.getByRole("button", { name: "Delete file" }));

        const dialog = await screen.findByRole("dialog", {
            name: "Move Lease.pdf to the Trash?",
        });
        expect(within(dialog).queryByText(/other versions/)).toBeNull();
    });

    // An edit that was not finished leaves a later version behind the one
    // in use, so every version Mike holds is counted, not the one in use.
    it("says so when a version is held beyond the one in use", async () => {
        const user = userEvent.setup();
        getDocument.mockResolvedValue({
            id: "doc-1",
            project_id: "p1",
            can_delete: true,
            active_version_number: 1,
        });
        listDocumentVersions.mockResolvedValue({
            current_version_id: "v1",
            versions: [{ id: "v1" }, { id: "v2" }],
        });
        renderHost();
        await user.click(screen.getByRole("button", { name: "Delete file" }));

        const dialog = await screen.findByRole("dialog", {
            name: "Move Lease.pdf to the Trash?",
        });
        expect(listDocumentVersions).toHaveBeenCalledWith("doc-1");
        expect(within(dialog).getByText("Its other versions are deleted.")).toBeVisible();
    });

    it("says so when the versions cannot be counted", async () => {
        const user = userEvent.setup();
        getDocument.mockResolvedValue({ id: "doc-1", project_id: "p1", can_delete: true });
        listDocumentVersions.mockRejectedValue(new Error("offline"));
        renderHost();
        await user.click(screen.getByRole("button", { name: "Delete file" }));

        const dialog = await screen.findByRole("dialog", {
            name: "Move Lease.pdf to the Trash?",
        });
        expect(within(dialog).getByText("Its other versions are deleted.")).toBeVisible();
    });

    // The document is looked up before the question is asked, so an
    // earlier request can answer after a later one.
    it("asks about the document asked for last, whichever lookup answers last", async () => {
        const user = userEvent.setup();
        let answerLease: (file: unknown) => void = () => {};
        getDocument.mockImplementation((id: string) =>
            id === "doc-1"
                ? new Promise((resolve) => {
                      answerLease = resolve;
                  })
                : Promise.resolve({ id, project_id: "p1", can_delete: true }),
        );
        renderHost();
        await user.click(screen.getByRole("button", { name: "Delete file" }));
        await user.click(screen.getByRole("button", { name: "Delete the note" }));
        await screen.findByRole("dialog", { name: "Move Note.docx to the Trash?" });

        await act(async () => {
            answerLease({ id: "doc-1", library_kind: "template", can_delete: true });
        });

        // Neither the name nor the kind of question is the earlier one's.
        expect(
            screen.getByRole("dialog", { name: "Move Note.docx to the Trash?" }),
        ).toBeVisible();
    });

    it("says nothing of an earlier request that fails after a later one is asked", async () => {
        const user = userEvent.setup();
        let failLease: (cause: unknown) => void = () => {};
        getDocument.mockImplementation((id: string) =>
            id === "doc-1"
                ? new Promise((_, reject) => {
                      failLease = reject;
                  })
                : Promise.resolve({ id, project_id: "p1", can_delete: true }),
        );
        renderHost();
        await user.click(screen.getByRole("button", { name: "Delete file" }));
        await user.click(screen.getByRole("button", { name: "Delete the note" }));
        await screen.findByRole("dialog", { name: "Move Note.docx to the Trash?" });

        await act(async () => {
            failLease(new Error("offline"));
        });

        expect(screen.queryByText("Delete failed")).toBeNull();
    });

    it("keeps the plain question for a template, which is not a file in the folder", async () => {
        const user = userEvent.setup();
        getDocument.mockResolvedValue({
            id: "doc-1",
            project_id: null,
            library_kind: "template",
            can_delete: true,
        });
        renderHost();
        await user.click(screen.getByRole("button", { name: "Delete file" }));

        const dialog = await screen.findByRole("dialog", { name: "Delete file?" });
        expect(within(dialog).getByText(/cannot be undone/)).toBeVisible();
        expect(within(dialog).getByRole("button", { name: "Delete file" })).toBeVisible();
    });
});
