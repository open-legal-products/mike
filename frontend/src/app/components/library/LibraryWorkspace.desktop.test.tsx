import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    bulkDeleteLibraryDocuments,
    getLibraryFilterOptions,
    getLibraryLevels,
    searchLibraryDocuments,
} from "@/app/lib/mikeApi";
import { ToastViewportUI, clearToasts } from "@mike/ui";

// The desktop app (frontend/desktopBuild.ts): the Library's documents are
// the files in the Library folder on this computer. A change made there
// shows in the list without anything being pressed, and quietly.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));
vi.mock(
    "@/app/components/sharing",
    () => import("@/app/components/sharing/desktop"),
);

const watch = vi.hoisted(() => ({
    scope: undefined as unknown,
    changed: (() => undefined) as () => void,
}));
vi.mock("@/app/hooks/useLocalFileChanges", () => ({
    useLocalFileChanges: (scope: unknown, onChange: () => void) => {
        watch.scope = scope;
        watch.changed = onChange;
    },
}));

vi.mock("next/navigation", () => ({
    useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("@/app/lib/mikeApi", () => ({
    bulkDeleteLibraryDocuments: vi.fn(),
    createLibraryFolder: vi.fn(),
    deleteLibraryFolder: vi.fn(),
    getLibrary: vi.fn(),
    getLibraryFilterOptions: vi.fn(),
    getLibraryFolderChildren: vi.fn(),
    getLibraryFolderPath: vi.fn(),
    getLibraryLevels: vi.fn(),
    listLibraryDocumentIds: vi.fn(),
    moveLibraryDocument: vi.fn(),
    moveLibraryFolder: vi.fn(),
    renameLibraryDocument: vi.fn(),
    renameLibraryFolder: vi.fn(),
    resolveLibraryFolderPath: vi.fn(),
    searchLibraryDocuments: vi.fn(),
    uploadLibraryDocument: vi.fn(),
    uploadLibraryDocuments: vi.fn(),
}));

// The table records what it is given: whether it is told to show its
// loading rows, and which documents.
const table = vi.hoisted(() => ({
    props: null as Record<string, unknown> | null,
    loadingSeen: [] as boolean[],
}));
vi.mock("@/app/components/documents/DocTable", () => ({
    DocTable: (props: Record<string, unknown>) => {
        table.props = props;
        table.loadingSeen.push(props.loading as boolean);
        return (
            <ul>
                {(props.documents as { id: string; filename: string }[]).map((doc) => (
                    <li key={doc.id}>{doc.filename}</li>
                ))}
            </ul>
        );
    },
}));

import {
    LibraryCollectionPage,
    LibraryWorkspaceLayout,
} from "./LibraryWorkspace";

const level = (filenames: string[]) =>
    ({
        levels: [
            {
                parentId: null,
                documents: filenames.map((filename) => ({
                    id: filename,
                    filename,
                    folder_id: null,
                })),
                folders: [],
                documentsHasMore: false,
            },
        ],
    }) as never;

function renderLibrary(kind: "files" | "templates" = "files") {
    return render(
        <>
            <LibraryWorkspaceLayout>
                <LibraryCollectionPage kind={kind} />
            </LibraryWorkspaceLayout>
            <ToastViewportUI />
        </>,
    );
}

beforeEach(() => {
    vi.clearAllMocks();
    clearToasts();
    watch.scope = undefined;
    table.props = null;
    table.loadingSeen = [];
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: true,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
    }));
    vi.mocked(getLibraryFilterOptions).mockResolvedValue({ fileTypes: [] } as never);
    vi.mocked(getLibraryLevels).mockResolvedValue(level(["Lease.pdf"]));
});

afterEach(() => {
    clearToasts();
});

describe("the Library in the desktop app", () => {
    it("shows a file added to the Library folder, without its loading rows", async () => {
        renderLibrary();
        await screen.findByText("Lease.pdf");
        expect(watch.scope).toBe("library");

        vi.mocked(getLibraryLevels).mockResolvedValue(level(["Lease.pdf", "Side letter.docx"]));
        table.loadingSeen = [];
        act(() => watch.changed());

        await screen.findByText("Side letter.docx");
        expect(getLibraryLevels).toHaveBeenCalledTimes(2);
        // The list stayed on screen the whole time: no skeleton in between.
        expect(table.loadingSeen).not.toContain(true);
    });

    // Two changes on disk close together: the folder is read one at a time,
    // so the answer to the older read can never be the one left on screen.
    it("reads the folder again one at a time when changes come close together", async () => {
        renderLibrary();
        await screen.findByText("Lease.pdf");

        let answerFirst!: (value: never) => void;
        vi.mocked(getLibraryLevels).mockReturnValueOnce(
            new Promise((resolve) => {
                answerFirst = resolve;
            }) as never,
        );
        act(() => watch.changed());
        await waitFor(() => expect(getLibraryLevels).toHaveBeenCalledTimes(2));

        vi.mocked(getLibraryLevels).mockResolvedValue(level(["Lease.pdf", "Newer.pdf"]));
        act(() => watch.changed());
        act(() => watch.changed());
        // Still the one read: what changed meanwhile waits for it to end.
        expect(getLibraryLevels).toHaveBeenCalledTimes(2);

        await act(async () => answerFirst(level(["Lease.pdf", "Older.pdf"])));
        await screen.findByText("Newer.pdf");
        expect(getLibraryLevels).toHaveBeenCalledTimes(3);
        expect(screen.queryByText("Older.pdf")).toBeNull();
    });

    // A search on screen is its own list. A file that changes while the
    // search is still being answered is not forgotten: the answer on its way
    // may have been read before the change, so the search is asked once more.
    it("asks a search again when the folder changed while it was being answered", async () => {
        renderLibrary();
        await screen.findByText("Lease.pdf");

        let answerFirst!: (value: never) => void;
        vi.mocked(searchLibraryDocuments).mockReturnValueOnce(
            new Promise((resolve) => {
                answerFirst = resolve;
            }) as never,
        );
        const onServerQueryChange = table.props!.onServerQueryChange as (query: unknown) => void;
        act(() => onServerQueryChange({ search: "", fileType: "pdf", sort: null }));
        await waitFor(() => expect(searchLibraryDocuments).toHaveBeenCalledTimes(1));

        // The folder changes before that answer is back.
        const after = [{ id: "new", filename: "Lease (signed).pdf", folder_id: null }];
        vi.mocked(searchLibraryDocuments).mockResolvedValue({
            documents: after,
            documentsHasMore: false,
        } as never);
        act(() => watch.changed());
        expect(searchLibraryDocuments).toHaveBeenCalledTimes(1);

        await act(async () =>
            answerFirst({
                documents: [{ id: "old", filename: "Lease.pdf", folder_id: null }],
                documentsHasMore: false,
            } as never),
        );
        await waitFor(() => expect(searchLibraryDocuments).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(table.props!.serverDocuments).toEqual(after));
    });

    it("keeps the list and says nothing when that reload fails", async () => {
        renderLibrary();
        await screen.findByText("Lease.pdf");

        vi.mocked(getLibraryLevels).mockRejectedValue(new Error("offline"));
        table.loadingSeen = [];
        act(() => watch.changed());

        await waitFor(() => expect(getLibraryLevels).toHaveBeenCalledTimes(2));
        await act(async () => undefined);
        expect(screen.getByText("Lease.pdf")).toBeVisible();
        expect(screen.queryByText("Couldn't load your files")).toBeNull();
        expect(table.loadingSeen).not.toContain(true);
    });

    it("moves each selected document to the Trash, never deleting them in one request", async () => {
        renderLibrary();
        await screen.findByText("Lease.pdf");
        // Without a bulk operation the table deletes one document at a time,
        // and each of those moves its file to the Trash first.
        const operations = table.props!.operations as Record<string, unknown>;
        expect(operations.bulkDeleteDocuments).toBeUndefined();
        expect(bulkDeleteLibraryDocuments).not.toHaveBeenCalled();
        expect(table.props!.filesOnDisk).toBe(true);
    });

    it("does not watch a folder for templates, which are not files on disk", async () => {
        vi.mocked(getLibraryLevels).mockResolvedValue(level(["NDA.docx"]));
        renderLibrary("templates");
        await screen.findByText("NDA.docx");
        expect(watch.scope).toBeNull();
        expect(table.props!.filesOnDisk).toBe(false);
        const operations = table.props!.operations as Record<string, unknown>;
        expect(operations.bulkDeleteDocuments).toEqual(expect.any(Function));
    });
});
