import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    bulkDeleteLibraryDocuments,
    getLibrary,
    getLibraryFilterOptions,
    getLibraryFolderChildren,
    getLibraryFolderPath,
    getLibraryLevels,
    MikeApiError,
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

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
    useRouter: () => router,
}));

vi.mock("@/app/lib/mikeApi", () => ({
    MikeApiError: class MikeApiError extends Error {
        status: number;
        constructor(args: { message: string; status: number }) {
            super(args.message);
            this.status = args.status;
        }
    },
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

function renderLibrary(kind: "files" | "templates" = "files", folderId: string | null = null) {
    return render(
        <>
            <LibraryWorkspaceLayout>
                <LibraryCollectionPage kind={kind} folderId={folderId} />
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
    vi.mocked(getLibrary).mockReset();
    vi.mocked(getLibraryFolderPath).mockReset();
    vi.mocked(getLibraryLevels).mockReset().mockResolvedValue(level(["Lease.pdf"]));
    vi.mocked(searchLibraryDocuments).mockReset();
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

    // The same for a search's next page: the search that was being read
    // again when it arrived does not have its rows.
    it("keeps a search's next page that arrived while the search was being read again", async () => {
        const found = (from: number, to: number) =>
            Array.from({ length: to - from }, (_, index) => ({
                id: `found-${from + index}`,
                filename: `Found ${from + index}.pdf`,
                folder_id: null,
            }));
        vi.mocked(searchLibraryDocuments).mockResolvedValueOnce({
            documents: found(0, 40),
            documentsHasMore: true,
        } as never);
        renderLibrary();
        await screen.findByText("Lease.pdf");
        const onServerQueryChange = table.props!.onServerQueryChange as (query: unknown) => void;
        act(() => onServerQueryChange({ search: "", fileType: "pdf", sort: null }));
        await waitFor(() => expect(table.props!.serverDocuments).toHaveLength(40));

        let answerRefresh!: (value: never) => void;
        vi.mocked(searchLibraryDocuments).mockReturnValueOnce(
            new Promise((resolve) => {
                answerRefresh = resolve;
            }) as never,
        );
        act(() => watch.changed());
        await waitFor(() => expect(searchLibraryDocuments).toHaveBeenCalledTimes(2));

        // The next page arrives first.
        vi.mocked(searchLibraryDocuments).mockResolvedValueOnce({
            documents: found(40, 80),
            documentsHasMore: false,
        } as never);
        const loadMore = table.props!.onLoadMoreServerDocuments as () => Promise<void>;
        await act(async () => loadMore());
        expect(table.props!.serverDocuments).toHaveLength(80);

        // The refresh's answer was read before it, and does not have its rows.
        vi.mocked(searchLibraryDocuments).mockResolvedValue({
            documents: found(0, 80),
            documentsHasMore: false,
        } as never);
        await act(async () =>
            answerRefresh({ documents: found(0, 40), documentsHasMore: true } as never),
        );
        await waitFor(() => expect(searchLibraryDocuments).toHaveBeenCalledTimes(4));
        expect(table.props!.serverDocuments).toHaveLength(80);
        // Asked again with the rows then on screen: both pages.
        expect(vi.mocked(searchLibraryDocuments).mock.calls[3][1]).toMatchObject({ limit: 80 });
    });

    // The reload asks with the rows on screen when it starts. Rows that a
    // next page brings while it is being answered are not in its answer, so
    // that answer is dropped and the folder is read once more.
    it("keeps the rows a next page brought while the folder was being read again", async () => {
        const page = (filenames: string[], more: boolean) => {
            const [answer] = (level(filenames) as { levels: Record<string, unknown>[] }).levels;
            return { levels: [{ ...answer, documentsHasMore: more }] } as never;
        };
        vi.mocked(getLibraryLevels).mockResolvedValue(page(["One.pdf"], true));
        renderLibrary();
        await screen.findByText("One.pdf");

        let answerReload!: (value: never) => void;
        vi.mocked(getLibraryLevels).mockReturnValueOnce(
            new Promise((resolve) => {
                answerReload = resolve;
            }) as never,
        );
        act(() => watch.changed());
        await waitFor(() => expect(getLibraryLevels).toHaveBeenCalledTimes(2));

        // The next page arrives first.
        vi.mocked(getLibrary).mockResolvedValue({
            documents: [{ id: "Two.pdf", filename: "Two.pdf", folder_id: null }],
            folders: [],
            documentsHasMore: false,
        } as never);
        const loadMore = table.props!.onLoadMoreDocuments as (parentId: string | null) => Promise<void>;
        await act(async () => loadMore(null));
        await screen.findByText("Two.pdf");

        // The reload's answer was read before it, and does not have its row.
        vi.mocked(getLibraryLevels).mockResolvedValue(page(["One.pdf", "Two.pdf", "Three.pdf"], false));
        await act(async () => answerReload(page(["One.pdf"], true)));
        await screen.findByText("Three.pdf");
        expect(screen.getByText("Two.pdf")).toBeVisible();
        expect(getLibraryLevels).toHaveBeenCalledTimes(3);
        // Asked again with the rows then on screen: both pages.
        expect(vi.mocked(getLibraryLevels).mock.calls[2][1][0].limit).toBeGreaterThanOrEqual(2);
    });

    describe("a folder that is open when it stops being listed", () => {
        const folder = (id: string, parent: string | null) => ({
            id,
            name: id,
            parent_folder_id: parent,
        });
        const root = (folders: ReturnType<typeof folder>[]) =>
            ({
                levels: [{ parentId: null, documents: [], folders, documentsHasMore: false }],
            }) as never;

        beforeEach(() => {
            vi.mocked(getLibraryFolderChildren).mockResolvedValue({
                documents: [],
                folders: [],
                documentsHasMore: false,
            } as never);
        });

        const notFound = () => new MikeApiError({ message: "Folder not found", status: 404 });

        async function openSigned() {
            vi.mocked(getLibraryLevels).mockResolvedValue(
                root([folder("diligence", null), folder("signed", "diligence")]),
            );
            renderLibrary("files", "signed");
            await waitFor(() => expect(table.props?.loading).toBe(false));
        }

        // Removed in Finder: the page gives way to the folder it was in. It
        // used to show its loading rows for as long as it stayed open.
        it("goes to the folder it was in when it was removed on disk", async () => {
            await openSigned();

            vi.mocked(getLibraryLevels).mockResolvedValue(root([folder("diligence", null)]));
            vi.mocked(getLibraryFolderPath).mockRejectedValue(notFound());
            act(() => watch.changed());

            await waitFor(() =>
                expect(router.replace).toHaveBeenCalledWith("/library/folders/diligence", {
                    scroll: false,
                }),
            );
            expect(getLibraryFolderPath).toHaveBeenCalledWith(expect.anything(), "signed");
        });

        it("goes to the Library when the folder it was in went with it", async () => {
            await openSigned();

            vi.mocked(getLibraryLevels).mockResolvedValue(root([]));
            vi.mocked(getLibraryFolderPath).mockRejectedValue(notFound());
            act(() => watch.changed());

            await waitFor(() =>
                expect(router.replace).toHaveBeenCalledWith("/library", { scroll: false }),
            );
        });

        // Opened by its address, no level that is open lists it, and a
        // reload leaves it out. It is still there, and is put back.
        it("stays open when the folder is still there", async () => {
            await openSigned();

            vi.mocked(getLibraryLevels).mockResolvedValue(root([folder("diligence", null)]));
            vi.mocked(getLibraryFolderPath).mockResolvedValue({
                folders: [folder("diligence", null), folder("signed", "diligence")],
            } as never);
            act(() => watch.changed());

            await waitFor(() => expect(getLibraryFolderPath).toHaveBeenCalled());
            await waitFor(() => expect(table.props?.loading).toBe(false));
            expect(router.replace).not.toHaveBeenCalled();
        });

        // Not being able to ask is not the folder being gone. The page
        // stays, and the next read of the list asks again.
        it("stays when the folder cannot be looked up, and asks again at the next change", async () => {
            await openSigned();

            vi.mocked(getLibraryLevels).mockResolvedValue(root([folder("diligence", null)]));
            vi.mocked(getLibraryFolderPath).mockRejectedValueOnce(new Error("offline"));
            act(() => watch.changed());
            await waitFor(() => expect(getLibraryFolderPath).toHaveBeenCalledTimes(1));
            await act(async () => {});
            expect(router.replace).not.toHaveBeenCalled();

            vi.mocked(getLibraryLevels).mockResolvedValue(root([folder("diligence", null)]));
            vi.mocked(getLibraryFolderPath).mockRejectedValue(notFound());
            act(() => watch.changed());

            await waitFor(() =>
                expect(router.replace).toHaveBeenCalledWith("/library/folders/diligence", {
                    scroll: false,
                }),
            );
            expect(getLibraryFolderPath).toHaveBeenCalledTimes(2);
        });

        // The path was read while the folder was still there. The folder is
        // then removed, and the list is read again before that answer is
        // back: the answer must not put the folder back into the list.
        it("does not put back a folder that a later read of the list left out", async () => {
            await openSigned();

            let answerPath!: (value: never) => void;
            vi.mocked(getLibraryFolderPath).mockReturnValueOnce(
                new Promise((resolve) => {
                    answerPath = resolve;
                }) as never,
            );
            vi.mocked(getLibraryLevels).mockResolvedValue(root([folder("diligence", null)]));
            act(() => watch.changed());
            await waitFor(() => expect(getLibraryFolderPath).toHaveBeenCalledTimes(1));

            // Removed on disk: the list is read again, and leaves it out.
            vi.mocked(getLibraryLevels).mockResolvedValue(root([folder("diligence", null)]));
            vi.mocked(getLibraryFolderPath).mockRejectedValue(notFound());
            act(() => watch.changed());
            await waitFor(() => expect(getLibraryLevels).toHaveBeenCalledTimes(3));
            await act(async () => {});

            await act(async () =>
                answerPath({
                    folders: [folder("diligence", null), folder("signed", "diligence")],
                } as never),
            );

            await waitFor(() =>
                expect(router.replace).toHaveBeenCalledWith("/library/folders/diligence", {
                    scroll: false,
                }),
            );
            expect(getLibraryFolderPath).toHaveBeenCalledTimes(2);
            expect(
                (table.props!.folders as { id: string }[]).map((listed) => listed.id),
            ).not.toContain("signed");
        });
    });

    describe("a list longer than one request returns", () => {
        const file = (name: string) => ({ id: name, filename: name, folder_id: null });

        // The fixtures keep the API's limits: 500 rows of a level when
        // levels are read together, 100 rows of a page.
        it("is read to its end when the folder changes, not cut to what one request returns", async () => {
            const rows = Array.from({ length: 520 }, (_, index) => file(`File ${index}.pdf`));
            vi.mocked(getLibraryLevels).mockImplementation((async (
                _scope: unknown,
                levels: { limit: number }[],
            ) => {
                const count = Math.min(500, levels[0].limit);
                return {
                    levels: [
                        {
                            parentId: null,
                            documents: rows.slice(0, count),
                            folders: [],
                            documentsHasMore: rows.length > count,
                        },
                    ],
                };
            }) as never);
            vi.mocked(getLibrary).mockImplementation((async (
                _scope: unknown,
                { limit, offset }: { limit: number; offset: number },
            ) => {
                const end = offset + Math.min(100, limit);
                return {
                    documents: rows.slice(offset, end),
                    folders: [],
                    documentsHasMore: rows.length > end,
                };
            }) as never);
            renderLibrary();
            await screen.findByText("File 0.pdf");
            // Every page is loaded, as by scrolling to the end.
            for (let loaded = 40; loaded < 520; loaded += 40) {
                const loadMore = table.props!.onLoadMoreDocuments as (
                    parentId: string | null,
                ) => Promise<void>;
                await act(async () => loadMore(null));
            }
            expect(table.props!.documents).toHaveLength(520);

            rows.unshift(file("Added.pdf"));
            act(() => watch.changed());

            await screen.findByText("Added.pdf");
            expect(table.props!.documents).toHaveLength(520);
            expect(getLibrary).toHaveBeenLastCalledWith(expect.anything(), {
                limit: 20,
                offset: 500,
            });
        });

        it("is read to its end for a search too", async () => {
            const found = Array.from({ length: 120 }, (_, index) => file(`Found ${index}.pdf`));
            vi.mocked(searchLibraryDocuments).mockImplementation((async (
                _scope: unknown,
                { limit, offset = 0 }: { limit: number; offset?: number },
            ) => {
                const end = offset + Math.min(100, limit);
                return { documents: found.slice(offset, end), documentsHasMore: found.length > end };
            }) as never);
            renderLibrary();
            await screen.findByText("Lease.pdf");
            const onServerQueryChange = table.props!.onServerQueryChange as (query: unknown) => void;
            act(() => onServerQueryChange({ search: "", fileType: "pdf", sort: null }));
            await waitFor(() => expect(table.props!.serverDocuments).toHaveLength(40));
            for (const loaded of [80, 120]) {
                const loadMore = table.props!.onLoadMoreServerDocuments as () => Promise<void>;
                await act(async () => loadMore());
                expect(table.props!.serverDocuments).toHaveLength(loaded);
            }

            found.unshift(file("Added.pdf"));
            act(() => watch.changed());

            await waitFor(() =>
                expect((table.props!.serverDocuments as { id: string }[])[0].id).toBe("Added.pdf"),
            );
            expect(table.props!.serverDocuments).toHaveLength(120);
        });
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
