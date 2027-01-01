import { useState, type ComponentProps } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastViewportUI, clearToasts } from "@mike/ui";
import { SelectionActionsMenu } from "@/app/components/shared/SelectionActionsMenu";
import type { Document } from "@/app/components/shared/types";
import {
    DocTable,
    type DocTableFolder,
    type DocTableSelectionActions,
} from "./DocTable";

// The desktop app (frontend/desktopBuild.ts): every document is a file in
// the Library folder or a project's. The table says Add, shows a file in
// Finder where the web app downloads it, and asks before Delete moves
// anything to the Trash.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));
vi.mock(
    "@/app/components/sharing",
    () => import("@/app/components/sharing/desktop"),
);
vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ user: { id: "user-1" } }),
}));

const { deleteDocument, downloadDocumentsZip, getDocumentUrl, showDocumentFile } = vi.hoisted(
    () => ({
        deleteDocument: vi.fn(),
        downloadDocumentsZip: vi.fn(),
        getDocumentUrl: vi.fn(),
        showDocumentFile: vi.fn(),
    }),
);
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    deleteDocument,
    downloadDocumentsZip,
    getDocumentUrl,
}));
vi.mock("@/app/lib/desktopFiles", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/desktopFiles")>()),
    showDocumentFile,
}));

const DATE = "2026-01-01T00:00:00.000Z";
const allowAll = () => true;

function document(id: string, filename: string): Document {
    return {
        id,
        user_id: "user-1",
        project_id: "project-1",
        folder_id: null,
        filename,
        file_type: "pdf",
        storage_path: `${id}.pdf`,
        pdf_storage_path: null,
        size_bytes: 10,
        page_count: 1,
        structure_tree: null,
        status: "ready",
        created_at: DATE,
        updated_at: DATE,
    };
}

type DocTableOperations = ComponentProps<typeof DocTable>["operations"];

function operations(overrides: Partial<DocTableOperations> = {}): DocTableOperations {
    return {
        uploadDocument: vi.fn(),
        refreshCollection: vi.fn().mockResolvedValue(undefined),
        createFolder: vi.fn(),
        resolveFolderPath: vi.fn(),
        renameFolder: vi.fn(),
        deleteFolder: vi.fn().mockResolvedValue(undefined),
        moveFolder: vi.fn(),
        moveDocument: vi.fn(),
        renameDocument: vi.fn(),
        ...overrides,
    };
}

const DILIGENCE: DocTableFolder = {
    id: "folder-1",
    project_id: "project-1",
    user_id: "user-1",
    name: "Diligence",
    parent_folder_id: null,
    created_at: DATE,
    updated_at: DATE,
};

function Harness({
    initialDocuments,
    initialFolders = [DILIGENCE],
    tableOperations = operations(),
    filesOnDisk,
    onSelectAllMatching,
}: {
    initialDocuments: Document[];
    initialFolders?: DocTableFolder[];
    tableOperations?: DocTableOperations;
    filesOnDisk?: boolean;
    onSelectAllMatching?: ComponentProps<typeof DocTable>["onSelectAllMatching"];
}) {
    const [documents, setDocuments] = useState(initialDocuments);
    const [folders, setFolders] = useState<DocTableFolder[]>(initialFolders);
    const [selectionActions, setSelectionActions] =
        useState<DocTableSelectionActions | null>(null);

    return (
        <>
            <ToastViewportUI />
            {selectionActions && (
                <SelectionActionsMenu renderItems={selectionActions.renderMenuItems} />
            )}
            <DocTable
                scopeKey="project-1"
                documents={documents}
                setDocuments={setDocuments}
                folders={folders}
                setFolders={setFolders}
                loading={false}
                search=""
                operations={tableOperations}
                emptyStateTitle="Documents"
                canDo={allowAll}
                onSelectionActionsChange={setSelectionActions}
                filesOnDisk={filesOnDisk}
                onSelectAllMatching={onSelectAllMatching}
            />
        </>
    );
}

function openRowMenu(name: string) {
    fireEvent.contextMenu(screen.getByText(name), { clientX: 40, clientY: 40 });
}

beforeEach(() => {
    vi.clearAllMocks();
    clearToasts();
    deleteDocument.mockResolvedValue(undefined);
});

describe("DocTable in the desktop app: Add", () => {
    it("says Add where the web app says Upload", () => {
        render(
            <DocTable
                scopeKey="library"
                documents={[]}
                setDocuments={vi.fn()}
                folders={[]}
                setFolders={vi.fn()}
                loading={false}
                search=""
                operations={operations()}
                emptyStateTitle="Documents"
                canDo={allowAll}
            />,
        );
        expect(screen.getByRole("button", { name: "Add" })).toBeVisible();
        expect(
            screen.getByText("Add documents or drop files and folders here"),
        ).toBeVisible();
        expect(screen.queryByText(/upload/i)).toBeNull();
    });

    it("confirms what was added and offers Show in Finder", async () => {
        const user = userEvent.setup();
        showDocumentFile.mockResolvedValue(true);
        const uploadDocuments = vi.fn(
            async (inputs: Array<{ file: File; clientId: string }>) =>
                inputs.map(({ file, clientId }) => ({
                    clientId,
                    filename: file.name,
                    status: "completed" as const,
                    result: document("added-1", file.name),
                    errorCode: null,
                })),
        );
        const { container } = render(
            <Harness
                initialDocuments={[]}
                tableOperations={operations({ uploadDocuments })}
            />,
        );
        const input = container.querySelectorAll<HTMLInputElement>('input[type="file"]')[1];
        fireEvent.change(input, {
            target: { files: [new File(["%PDF"], "Lease.pdf", { type: "application/pdf" })] },
        });

        const show = await screen.findByRole("button", { name: "Show in Finder" });
        const notice = show.closest<HTMLElement>('[role="status"]')!;
        expect(within(notice).getByText("Added")).toBeVisible();
        expect(within(notice).getByText("Lease.pdf")).toBeVisible();
        await user.click(show);
        await waitFor(() => expect(showDocumentFile).toHaveBeenCalledWith("added-1"));
    });

    it("names a file it refuses", async () => {
        const { container } = render(<Harness initialDocuments={[]} />);
        const input = container.querySelectorAll<HTMLInputElement>('input[type="file"]')[1];
        fireEvent.change(input, { target: { files: [new File(["x"], "Notes.txt")] } });
        expect(
            await screen.findByText(
                "Notes.txt was not added. Mike opens PDF, Word, Excel and PowerPoint files.",
            ),
        ).toBeVisible();
    });
});

describe("DocTable in the desktop app: Show in Finder", () => {
    it("shows the document's file in place of downloading it", async () => {
        const user = userEvent.setup();
        showDocumentFile.mockResolvedValue(true);
        render(<Harness initialDocuments={[document("doc-1", "Lease.pdf")]} />);
        openRowMenu("Lease.pdf");
        expect(screen.queryByRole("menuitem", { name: "Download" })).toBeNull();
        await user.click(screen.getByRole("menuitem", { name: "Show in Finder" }));
        await waitFor(() => expect(showDocumentFile).toHaveBeenCalledWith("doc-1"));
        expect(getDocumentUrl).not.toHaveBeenCalled();
    });

    it("downloads when the document has no file in the folder", async () => {
        const user = userEvent.setup();
        showDocumentFile.mockResolvedValue(false);
        getDocumentUrl.mockResolvedValue({ url: "blob:lease", filename: "Lease.pdf" });
        render(<Harness initialDocuments={[document("doc-1", "Lease.pdf")]} />);
        openRowMenu("Lease.pdf");
        await user.click(screen.getByRole("menuitem", { name: "Show in Finder" }));
        await waitFor(() => expect(getDocumentUrl).toHaveBeenCalledWith("doc-1"));
    });

    it("shows the one document that is selected", async () => {
        const user = userEvent.setup();
        showDocumentFile.mockResolvedValue(true);
        render(
            <Harness
                initialDocuments={[document("doc-1", "One.pdf"), document("doc-2", "Two.pdf")]}
            />,
        );
        await user.click(screen.getByLabelText("Select Two.pdf"));
        await user.click(screen.getByRole("button", { name: "Actions" }));
        await user.click(screen.getByRole("menuitem", { name: "Show in Finder" }));
        await waitFor(() => expect(showDocumentFile).toHaveBeenCalledWith("doc-2"));
        expect(downloadDocumentsZip).not.toHaveBeenCalled();
    });

    // Finder opening on the first of several files would answer for one of
    // them and say so of all: several are downloaded together, as ever.
    it("downloads several selected documents together instead of showing the first", async () => {
        const user = userEvent.setup();
        showDocumentFile.mockResolvedValue(true);
        downloadDocumentsZip.mockResolvedValue(new Blob(["zip"]));
        const made = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:documents");
        const released = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
        render(
            <Harness
                initialDocuments={[document("doc-1", "One.pdf"), document("doc-2", "Two.pdf")]}
            />,
        );
        await user.click(screen.getByLabelText("Select One.pdf"));
        await user.click(screen.getByLabelText("Select Two.pdf"));
        await user.click(screen.getByRole("button", { name: "Actions" }));
        expect(screen.queryByRole("menuitem", { name: "Show in Finder" })).toBeNull();
        await user.click(screen.getByRole("menuitem", { name: "Download" }));

        await waitFor(() => expect(downloadDocumentsZip).toHaveBeenCalledTimes(1));
        expect([...downloadDocumentsZip.mock.calls[0][0]].sort()).toEqual(["doc-1", "doc-2"]);
        expect(showDocumentFile).not.toHaveBeenCalled();
        made.mockRestore();
        released.mockRestore();
    });

    it("keeps Download for documents that are not files on disk", async () => {
        const user = userEvent.setup();
        getDocumentUrl.mockResolvedValue({ url: "blob:nda", filename: "NDA.pdf" });
        render(
            <Harness initialDocuments={[document("doc-1", "NDA.pdf")]} filesOnDisk={false} />,
        );
        openRowMenu("NDA.pdf");
        await user.click(screen.getByRole("menuitem", { name: "Download" }));
        await waitFor(() => expect(getDocumentUrl).toHaveBeenCalledWith("doc-1"));
        expect(showDocumentFile).not.toHaveBeenCalled();
    });
});

describe("DocTable in the desktop app: Delete moves to the Trash", () => {
    it("asks first, naming the document, and deletes only once confirmed", async () => {
        const user = userEvent.setup();
        render(<Harness initialDocuments={[document("doc-1", "Lease.pdf")]} />);
        openRowMenu("Lease.pdf");
        await user.click(screen.getByRole("menuitem", { name: "Delete" }));

        const dialog = screen.getByRole("dialog", { name: "Move Lease.pdf to the Trash?" });
        expect(deleteDocument).not.toHaveBeenCalled();
        await user.click(within(dialog).getByRole("button", { name: "Move to Trash" }));
        await waitFor(() => expect(deleteDocument).toHaveBeenCalledWith("doc-1"));
    });

    it("leaves the document alone when the question is declined", async () => {
        const user = userEvent.setup();
        render(<Harness initialDocuments={[document("doc-1", "Lease.pdf")]} />);
        openRowMenu("Lease.pdf");
        await user.click(screen.getByRole("menuitem", { name: "Delete" }));
        await user.click(
            within(
                screen.getByRole("dialog", { name: "Move Lease.pdf to the Trash?" }),
            ).getByRole("button", { name: "Cancel" }),
        );
        expect(deleteDocument).not.toHaveBeenCalled();
        expect(screen.getByText("Lease.pdf")).toBeVisible();
    });

    it("counts several documents, and moves each one", async () => {
        const user = userEvent.setup();
        render(
            <Harness
                initialDocuments={[document("doc-1", "One.pdf"), document("doc-2", "Two.pdf")]}
            />,
        );
        await user.click(screen.getByLabelText("Select One.pdf"));
        await user.click(screen.getByLabelText("Select Two.pdf"));
        await user.click(screen.getByRole("button", { name: "Actions" }));
        await user.click(screen.getByRole("menuitem", { name: "Delete 2 items" }));

        const dialog = screen.getByRole("dialog", { name: "Move 2 documents to the Trash?" });
        expect(within(dialog).queryByText(/permanently/i)).toBeNull();
        // Neither has an earlier version, so there is nothing more to say.
        expect(within(dialog).queryByText(/other versions/)).toBeNull();
        await user.click(within(dialog).getByRole("button", { name: "Move to Trash" }));
        await waitFor(() => expect(deleteDocument).toHaveBeenCalledTimes(2));
        expect(deleteDocument.mock.calls.map(([id]) => id).sort()).toEqual(["doc-1", "doc-2"]);
    });

    it("says that other versions are deleted when a selected document has some", async () => {
        const user = userEvent.setup();
        render(
            <Harness
                initialDocuments={[
                    { ...document("doc-1", "One.pdf"), latest_version_number: 3 },
                    document("doc-2", "Two.pdf"),
                ]}
            />,
        );
        await user.click(screen.getByLabelText("Select One.pdf"));
        await user.click(screen.getByLabelText("Select Two.pdf"));
        await user.click(screen.getByRole("button", { name: "Actions" }));
        await user.click(screen.getByRole("menuitem", { name: "Delete 2 items" }));

        const dialog = screen.getByRole("dialog", { name: "Move 2 documents to the Trash?" });
        expect(within(dialog).getByText("Their other versions are deleted.")).toBeVisible();
    });

    // An edit that was not finished leaves a later version behind the one
    // in use: the higher of the two numbers a row carries counts.
    it("says so for a document with a version beyond the one in use", async () => {
        const user = userEvent.setup();
        render(
            <Harness
                initialDocuments={[
                    {
                        ...document("doc-1", "Lease.pdf"),
                        active_version_number: 1,
                        latest_version_number: 2,
                    },
                ]}
            />,
        );
        openRowMenu("Lease.pdf");
        await user.click(screen.getByRole("menuitem", { name: "Delete" }));

        const dialog = screen.getByRole("dialog", { name: "Move Lease.pdf to the Trash?" });
        expect(within(dialog).getByText("Its other versions are deleted.")).toBeVisible();
    });

    // "Select all" reaches past the rows that are loaded. Nothing is known
    // of those documents' versions, so they are taken to have some.
    it("says so when a selected document is not among the loaded rows", async () => {
        const user = userEvent.setup();
        const selectAllMatching = vi.fn().mockResolvedValue(["doc-1", "doc-2", "doc-900"]);
        render(
            <Harness
                initialDocuments={[document("doc-1", "One.pdf"), document("doc-2", "Two.pdf")]}
                initialFolders={[]}
                onSelectAllMatching={selectAllMatching}
            />,
        );
        await user.click(screen.getByLabelText("Select all files and folders"));
        await waitFor(() => expect(selectAllMatching).toHaveBeenCalled());
        await user.click(await screen.findByRole("button", { name: "Actions" }));
        await user.click(screen.getByRole("menuitem", { name: "Delete 3 items" }));

        const dialog = screen.getByRole("dialog", { name: "Move 3 documents to the Trash?" });
        expect(within(dialog).getByText("Their other versions are deleted.")).toBeVisible();
    });

    it("says a folder goes with the documents in it", async () => {
        const user = userEvent.setup();
        const deleteFolder = vi.fn().mockResolvedValue(undefined);
        render(
            <Harness
                initialDocuments={[document("doc-1", "Lease.pdf")]}
                tableOperations={operations({ deleteFolder })}
            />,
        );
        openRowMenu("Diligence");
        await user.click(screen.getByRole("menuitem", { name: "Delete folder" }));

        const dialog = screen.getByRole("dialog", {
            name: "Move Diligence and the documents in it to the Trash?",
        });
        expect(within(dialog).queryByText(/permanently/i)).toBeNull();
        // What is in a folder is not all loaded, so it is taken to hold
        // documents with other versions, which the Trash does not keep.
        expect(
            within(dialog).getByText("Other versions of its documents are deleted."),
        ).toBeVisible();
        expect(deleteFolder).not.toHaveBeenCalled();
        await user.click(within(dialog).getByRole("button", { name: "Move to Trash" }));
        await waitFor(() => expect(deleteFolder).toHaveBeenCalledWith("folder-1"));
    });

    it("keeps the web app's wording for documents that are not files on disk", async () => {
        const user = userEvent.setup();
        render(
            <Harness initialDocuments={[document("doc-1", "NDA.pdf")]} filesOnDisk={false} />,
        );
        openRowMenu("NDA.pdf");
        await user.click(screen.getByRole("menuitem", { name: "Delete" }));
        // One version: deleted without a question, as in the web app.
        await waitFor(() => expect(deleteDocument).toHaveBeenCalledWith("doc-1"));
        expect(screen.queryByRole("dialog")).toBeNull();
    });
});
