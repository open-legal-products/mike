import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    deleteProject,
    getProject,
    getProjectFolderStatus,
    locateProjectFolder,
} from "@/app/lib/mikeApi";
import { chooseDesktopFolder, openDesktopFolder } from "@/app/lib/desktopFiles";
import { clearToasts, getSnapshot } from "@mike/client";
import { ProjectWorkspaceProvider } from "./ProjectWorkspace";

// The desktop app (frontend/desktopBuild.ts): a project is a folder on the
// person's computer. Its page says how far reading the folder has got, asks
// where the folder is when it cannot be found, and says what deleting the
// project does to it.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));
vi.mock(
    "@/app/components/sharing",
    () => import("@/app/components/sharing/desktop"),
);

const { push, fileChangeListeners } = vi.hoisted(() => ({
    push: vi.fn(),
    fileChangeListeners: new Map<string, () => void>(),
}));

vi.mock("next/navigation", () => ({
    useRouter: () => ({ push }),
    useSelectedLayoutSegments: () => [],
}));

vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    createTabularReview: vi.fn(),
    deleteProject: vi.fn(async () => {}),
    getProject: vi.fn(),
    getProjectFolderStatus: vi.fn(),
    locateProjectFolder: vi.fn(),
    listProjectChats: vi.fn(async () => []),
    updateProject: vi.fn(),
}));
vi.mock("@/app/lib/desktopFiles", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/desktopFiles")>()),
    chooseDesktopFolder: vi.fn(),
    openDesktopFolder: vi.fn(),
}));
vi.mock("@/app/lib/localFilesChanges", () => ({
    subscribeLocalFileChanges: (
        scope: { project: string },
        listener: () => void,
    ) => {
        fileChangeListeners.set(scope.project, listener);
        return () => fileChangeListeners.delete(scope.project);
    },
}));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ user: { id: "local-user", email: "you@mike.local" } }),
}));
vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: () => ({ profile: { displayName: "User" } }),
}));
vi.mock("@/app/hooks/useItemWorkspace", () => ({
    useItemWorkspace: () => {},
}));
vi.mock("@/app/hooks/useDesktopTabName", () => ({
    useDesktopTabName: () => {},
}));

// The header's own menu is tested beside it; here, what the page hands it.
vi.mock("./ProjectPageParts", () => ({
    ProjectPageHeader: ({
        onDeleteProject,
        onShowFolder,
    }: {
        onDeleteProject: () => void;
        onShowFolder?: (() => void) | null;
    }) => (
        <header>
            <button type="button" onClick={onDeleteProject}>
                Delete project
            </button>
            {onShowFolder ? (
                <button type="button" onClick={onShowFolder}>
                    Show folder
                </button>
            ) : null}
        </header>
    ),
}));
vi.mock("@/app/components/tabular/NewTRModal", () => ({
    NewTRModal: () => null,
}));
vi.mock("./ProjectDetailsModal", () => ({
    ProjectDetailsModal: () => null,
}));
vi.mock("./ProjectMemoryModal", () => ({
    ProjectMemoryModal: () => null,
}));

const FOLDER = "/Users/ada/Documents/Lease";

const folderStatus = (patch: Record<string, unknown> = {}) => ({
    folder: FOLDER,
    kind: "existing" as const,
    missing: false,
    documents: 214,
    read: 214,
    unreadable: 0,
    ...patch,
});

let openProject: (projectId: string) => void = () => {};

function renderProject() {
    const page = (projectId: string) => (
        <ProjectWorkspaceProvider projectId={projectId}>
            <p>Documents</p>
        </ProjectWorkspaceProvider>
    );
    const { rerender } = render(page("p1"));
    // As the router does: the same page, now of another project.
    openProject = (projectId) => rerender(page(projectId));
    return userEvent.setup();
}

/** The page once its project, and the folder's standing, have arrived. */
async function loaded() {
    await waitFor(() => expect(getProjectFolderStatus).toHaveBeenCalled());
    await screen.findByText("Documents");
}

describe("ProjectWorkspace in the desktop app", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fileChangeListeners.clear();
        vi.mocked(getProject).mockResolvedValue({
            id: "p1",
            name: "Lease",
            user_id: "local-user",
            access_role: "owner",
            is_owner: true,
            documents: [],
            folders: [],
        } as never);
        vi.mocked(getProjectFolderStatus).mockResolvedValue(
            folderStatus() as never,
        );
        vi.mocked(chooseDesktopFolder).mockResolvedValue(FOLDER);
        vi.mocked(openDesktopFolder).mockResolvedValue(true);
    });

    describe("reading the folder", () => {
        it("says nothing once every document is read", async () => {
            renderProject();
            await loaded();

            expect(getProjectFolderStatus).toHaveBeenCalledWith("p1");
            expect(screen.queryByText(/Reading documents/)).toBeNull();
            expect(screen.queryByText(/can't be found/)).toBeNull();
        });

        it("counts the documents read so far, under the header, and follows the folder", async () => {
            vi.mocked(getProjectFolderStatus).mockResolvedValue(
                folderStatus({ read: 128 }) as never,
            );
            renderProject();

            const line = await screen.findByText("Reading documents, 128 of 214");
            // After the header, before the page's own content.
            const header = screen.getByRole("banner");
            const content = screen.getByText("Documents");
            expect(
                header.compareDocumentPosition(line) &
                    Node.DOCUMENT_POSITION_FOLLOWING,
            ).toBeTruthy();
            expect(
                line.compareDocumentPosition(content) &
                    Node.DOCUMENT_POSITION_FOLLOWING,
            ).toBeTruthy();

            // The folder changed on disk: asked again, and the line follows.
            vi.mocked(getProjectFolderStatus).mockResolvedValue(
                folderStatus({ read: 214 }) as never,
            );
            fileChangeListeners.get("p1")?.();
            await waitFor(() =>
                expect(screen.queryByText(/Reading documents/)).toBeNull(),
            );
        });
    });

    describe("a folder that is not where it was", () => {
        it("asks where it is, and the notice goes once it is located", async () => {
            vi.mocked(getProjectFolderStatus).mockResolvedValue(
                folderStatus({ missing: true }) as never,
            );
            vi.mocked(locateProjectFolder).mockResolvedValue({
                ok: true,
                folder: "/Volumes/Work/Lease",
            });
            vi.mocked(chooseDesktopFolder).mockResolvedValue(
                "/Volumes/Work/Lease",
            );
            const user = renderProject();

            const notice = await screen.findByRole("status");
            expect(notice).toHaveTextContent(
                "This project's folder can't be found",
            );
            // The project is still there to read: its page is not replaced.
            expect(screen.getByText("Documents")).toBeVisible();
            // No folder to show while there is none.
            expect(screen.queryByRole("button", { name: "Show folder" })).toBeNull();

            vi.mocked(getProjectFolderStatus).mockResolvedValue(
                folderStatus({ folder: "/Volumes/Work/Lease" }) as never,
            );
            await user.click(
                within(notice).getByRole("button", { name: "Locate folder" }),
            );

            await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
            expect(locateProjectFolder).toHaveBeenCalledExactlyOnceWith(
                "p1",
                "/Volumes/Work/Lease",
            );
            expect(
                screen.getByRole("button", { name: "Show folder" }),
            ).toBeVisible();
        });
    });

    it("opens the project's folder from the header", async () => {
        const user = renderProject();

        await user.click(await screen.findByRole("button", { name: "Show folder" }));

        expect(openDesktopFolder).toHaveBeenCalledExactlyOnceWith({
            project: "p1",
        });
    });

    // The window could not be asked at all: said, so that the button never
    // does nothing.
    it("says so when the window cannot be asked to open the folder", async () => {
        clearToasts();
        vi.mocked(openDesktopFolder).mockRejectedValue(new Error("no window"));
        const user = renderProject();

        await user.click(await screen.findByRole("button", { name: "Show folder" }));

        await waitFor(() =>
            expect(JSON.stringify(getSnapshot())).toContain(
                "This project's folder could not be opened.",
            ),
        );
        clearToasts();
    });

    it("looks for the folder again when it could not be opened", async () => {
        vi.mocked(openDesktopFolder).mockResolvedValue(false);
        const user = renderProject();
        const show = await screen.findByRole("button", { name: "Show folder" });

        vi.mocked(getProjectFolderStatus).mockResolvedValue(
            folderStatus({ missing: true }) as never,
        );
        await user.click(show);

        expect(await screen.findByRole("status")).toHaveTextContent(
            "This project's folder can't be found",
        );
        // The notice says it; nothing else does.
        expect(JSON.stringify(getSnapshot())).not.toContain("could not be opened");
    });

    // The folder is where it was and still did not open: there is no notice
    // to say so, and the button must not do nothing.
    it("says so when the folder is there and could not be opened", async () => {
        clearToasts();
        vi.mocked(openDesktopFolder).mockResolvedValue(false);
        const user = renderProject();

        await user.click(await screen.findByRole("button", { name: "Show folder" }));

        await waitFor(() =>
            expect(JSON.stringify(getSnapshot())).toContain(
                "This project's folder could not be opened.",
            ),
        );
        expect(screen.queryByRole("status")).toBeNull();
        clearToasts();
    });

    describe("deleting the project", () => {
        async function askToDelete() {
            const user = renderProject();
            await loaded();
            await waitFor(() => expect(getProject).toHaveBeenCalled());
            await user.click(
                await screen.findByRole("button", { name: "Delete project" }),
            );
            return user;
        }

        it("says a folder Mike made moves to the Trash, and deletes once confirmed", async () => {
            vi.mocked(getProjectFolderStatus).mockResolvedValue(
                folderStatus({
                    kind: "new",
                    folder: "/Users/ada/Mike/Projects/Lease",
                }) as never,
            );
            const user = await askToDelete();

            const dialog = await screen.findByRole("dialog", {
                name: "Delete Lease?",
            });
            expect(dialog).toHaveTextContent(
                "Its folder and the documents in it move to the Trash.",
            );
            expect(deleteProject).not.toHaveBeenCalled();
            // One confirmation.
            expect(screen.getAllByRole("dialog")).toHaveLength(1);

            await user.click(
                within(dialog).getByRole("button", { name: "Delete" }),
            );

            await waitFor(() =>
                expect(deleteProject).toHaveBeenCalledExactlyOnceWith("p1"),
            );
            await waitFor(() => expect(push).toHaveBeenCalledWith("/projects"));
        });

        it("says a folder of the person's own is not touched", async () => {
            await askToDelete();

            const dialog = await screen.findByRole("dialog", {
                name: "Delete Lease?",
            });
            expect(dialog).toHaveTextContent(
                "The project is removed from Mike. Your folder and its files stay where they are.",
            );
            expect(dialog).not.toHaveTextContent("Trash");
        });

        // The question says what happens to one project's folder. It is
        // not asked of the project opened next.
        it("does not ask about a project that was left while its folder was looked up", async () => {
            const user = renderProject();
            await loaded();
            let answer: (status: unknown) => void = () => {};
            vi.mocked(getProjectFolderStatus).mockReturnValueOnce(
                new Promise((resolve) => {
                    answer = resolve;
                }) as never,
            );
            await user.click(
                await screen.findByRole("button", { name: "Delete project" }),
            );

            openProject("p2");
            await act(async () => {
                answer(folderStatus({ kind: "new" }));
            });

            expect(screen.queryByRole("dialog")).toBeNull();
            expect(deleteProject).not.toHaveBeenCalled();
        });

        it("closes the question when another project is opened", async () => {
            vi.mocked(getProjectFolderStatus).mockResolvedValue(
                folderStatus({ kind: "new" }) as never,
            );
            await askToDelete();
            await screen.findByRole("dialog", { name: "Delete Lease?" });

            vi.mocked(getProjectFolderStatus).mockResolvedValue(folderStatus() as never);
            openProject("p2");

            await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
            // Asked anew there, it says what is true of that project's folder.
            await userEvent.click(
                await screen.findByRole("button", { name: "Delete project" }),
            );
            expect(
                await screen.findByRole("dialog", { name: "Delete Lease?" }),
            ).toHaveTextContent("Your folder and its files stay where they are.");
        });

        it("deletes nothing when cancelled", async () => {
            const user = await askToDelete();

            const dialog = await screen.findByRole("dialog", {
                name: "Delete Lease?",
            });
            await user.click(
                within(dialog).getByRole("button", { name: "Cancel" }),
            );

            expect(screen.queryByRole("dialog")).toBeNull();
            expect(deleteProject).not.toHaveBeenCalled();
        });
    });
});
