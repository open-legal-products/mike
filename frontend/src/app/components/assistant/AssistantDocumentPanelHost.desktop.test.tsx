import { render, screen, waitFor, within } from "@testing-library/react";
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

const { deleteDocument, getDocument } = vi.hoisted(() => ({
    deleteDocument: vi.fn(),
    getDocument: vi.fn(),
}));
vi.mock("@/app/lib/mikeApi", () => ({
    deleteDocument,
    getDocument,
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

// The panel itself is not under test: only the Delete its tab actions ask for.
vi.mock("./AssistantSidePanel", () => ({
    AssistantSidePanel: ({
        documentActions,
    }: {
        documentActions: (document: PanelDocument) => { onDelete?: () => void };
    }) => (
        <button type="button" onClick={() => documentActions(lease).onDelete?.()}>
            Delete file
        </button>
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
