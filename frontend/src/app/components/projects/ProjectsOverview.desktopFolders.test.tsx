import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { deleteProject, getProjectFolderStatus } from "@/app/lib/mikeApi";
import { droppedFolderPath } from "@/app/lib/desktopFiles";
import type { Project } from "@/app/components/shared/types";
import { ProjectsOverview } from "./ProjectsOverview";

// The desktop app (frontend/desktopBuild.ts): every project has a folder on
// the person's computer. A folder dropped on the Projects page becomes a
// project, and deleting a project says what happens to its folder.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));
vi.mock(
    "@/app/components/sharing",
    () => import("@/app/components/sharing/desktop"),
);

const { rows, selection } = vi.hoisted(() => ({
    rows: { current: [] as Project[] },
    selection: { current: [] as string[] },
}));

vi.mock("next/navigation", () => ({
    useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
    useSearchParams: () => new URLSearchParams(),
    usePathname: () => "/projects",
}));

vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    deleteProject: vi.fn(async () => {}),
    getProjectFolderStatus: vi.fn(),
    updateProject: vi.fn(),
    getProjectFilterOptions: vi.fn(async () => ({ practices: [], owners: [] })),
}));
vi.mock("@/app/lib/desktopFiles", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/desktopFiles")>()),
    droppedFolderPath: vi.fn(),
}));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({
        user: { id: "local-user", email: "you@mike.local" },
        isAuthenticated: true,
        authLoading: false,
    }),
}));
vi.mock("@/app/contexts/WorkspaceContext", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/contexts/WorkspaceContext")>()),
    useWorkspaceParam: () => "personal",
}));

// The form itself is tested beside it; here, what the page opens it with.
vi.mock("./NewProjectModal", () => ({
    NewProjectModal: ({
        open,
        initialFolder,
        onClose,
    }: {
        open: boolean;
        initialFolder?: string | null;
        onClose: () => void;
    }) =>
        open ? (
            <div role="dialog" aria-label="New project">
                <p>Folder: {initialFolder ?? "none"}</p>
                <button onClick={() => onClose()}>Close form</button>
            </div>
        ) : null,
}));
vi.mock("./ProjectDetailsModal", () => ({ ProjectDetailsModal: () => null }));

// Stateful, as the page's own list is: a delete has to really take the row.
vi.mock("@/app/hooks/usePaginatedProjects", async () => {
    const { useState } = await import("react");
    return {
        usePaginatedProjects: () => {
            const [projects, setProjects] = useState<Project[]>(rows.current);
            const [selectedProjectIds, setSelectedProjectIds] = useState<
                string[]
            >(selection.current);
            return {
                projects,
                setProjects,
                loading: false,
                loadingMore: false,
                hasMore: false,
                error: null,
                loadMoreError: null,
                loadMore: vi.fn(),
                retry: vi.fn(),
                selectedProjectIds,
                setSelectedProjectIds,
                selectAllMatching: vi.fn(),
                getProjectOwnerId: () => "local-user",
            };
        },
    };
});

function project(id: string, name: string): Project {
    return {
        id,
        name,
        user_id: "local-user",
        cm_number: null,
        practice: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        access_role: "owner",
        is_owner: true,
    } as Project;
}

const folderStatus = (kind: "new" | "existing") => ({
    folder:
        kind === "new"
            ? "/Users/ada/Mike/Projects/Matter A"
            : "/Users/ada/Documents/Matter A",
    kind,
    missing: false,
    documents: 3,
    read: 3,
    unreadable: 0,
});

/** What a drag from Finder carries, as far as the page looks. */
const dragged = () => ({ dataTransfer: { types: ["Files"], items: [] } });

const confirmation = () => screen.findByRole("dialog", { name: /^Delete / });

describe("ProjectsOverview and project folders, in the desktop app", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        rows.current = [project("p1", "Matter A"), project("p2", "Matter B")];
        selection.current = [];
        vi.mocked(getProjectFolderStatus).mockResolvedValue(
            folderStatus("new") as never,
        );
        vi.mocked(droppedFolderPath).mockReturnValue(null);
        vi.stubGlobal(
            "matchMedia",
            vi.fn().mockReturnValue({
                matches: true,
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
            }),
        );
    });

    it("says Add, not Upload, where there are no projects yet", () => {
        rows.current = [];
        render(<ProjectsOverview />);

        expect(
            screen.getByText(/^Add documents into projects/),
        ).toBeVisible();
        expect(screen.queryByText(/Upload/)).toBeNull();
    });

    describe("a folder dropped on the page", () => {
        it("opens the New project form with that folder chosen", () => {
            vi.mocked(droppedFolderPath).mockReturnValue(
                "/Users/ada/Documents/Lease",
            );
            render(<ProjectsOverview />);
            expect(screen.queryByRole("dialog")).toBeNull();

            const drop = dragged();
            // Not prevented, the window would open what was dropped instead.
            expect(fireEvent.dragOver(window, dragged())).toBe(false);
            expect(fireEvent.drop(window, drop)).toBe(false);

            expect(droppedFolderPath).toHaveBeenCalledTimes(1);
            expect(vi.mocked(droppedFolderPath).mock.calls[0][0]).toMatchObject(
                { types: ["Files"] },
            );
            expect(
                within(
                    screen.getByRole("dialog", { name: "New project" }),
                ).getByText("Folder: /Users/ada/Documents/Lease"),
            ).toBeVisible();
        });

        it("ignores anything else that is dropped", () => {
            // A file, or several things: `droppedFolderPath` answers null.
            render(<ProjectsOverview />);

            expect(fireEvent.drop(window, dragged())).toBe(false);

            expect(droppedFolderPath).toHaveBeenCalledTimes(1);
            expect(screen.queryByRole("dialog")).toBeNull();
        });

        it("leaves alone a drag that carries no files", () => {
            render(<ProjectsOverview />);
            const text = { dataTransfer: { types: ["text/plain"], items: [] } };

            expect(fireEvent.dragOver(window, text)).toBe(true);
            expect(fireEvent.drop(window, text)).toBe(true);
            expect(droppedFolderPath).not.toHaveBeenCalled();
        });

        it("says what a drop will do while something is dragged over the page", () => {
            render(<ProjectsOverview />);
            const hint = "Drop a folder here to make a project from it";
            expect(screen.queryByText(hint)).toBeNull();

            fireEvent.dragEnter(window, dragged());
            fireEvent.dragEnter(window, dragged());
            expect(screen.getByText(hint)).toBeVisible();
            // Leaving one element for another inside the page is not leaving.
            fireEvent.dragLeave(window, dragged());
            expect(screen.getByText(hint)).toBeVisible();
            fireEvent.dragLeave(window, dragged());
            expect(screen.queryByText(hint)).toBeNull();

            fireEvent.dragEnter(window, dragged());
            fireEvent.drop(window, dragged());
            expect(screen.queryByText(hint)).toBeNull();
        });

        it("opens the form empty from New project, also after a dropped folder was closed", async () => {
            const user = userEvent.setup();
            vi.mocked(droppedFolderPath).mockReturnValue(
                "/Users/ada/Documents/Lease",
            );
            render(<ProjectsOverview />);
            fireEvent.drop(window, dragged());
            // A second folder dropped on the open form changes nothing.
            vi.mocked(droppedFolderPath).mockReturnValue("/Users/ada/Other");
            fireEvent.drop(window, dragged());
            expect(
                screen.getByText("Folder: /Users/ada/Documents/Lease"),
            ).toBeVisible();

            await user.click(screen.getByRole("button", { name: "Close form" }));
            await user.click(screen.getByTitle("New project"));

            expect(screen.getByText("Folder: none")).toBeVisible();
        });
    });

    describe("deleting a project", () => {
        async function askToDelete(row: number) {
            const user = userEvent.setup();
            render(<ProjectsOverview />);
            await user.click(
                screen.getAllByRole("button", { name: "Open row actions" })[row],
            );
            await user.click(screen.getByRole("menuitem", { name: /^Delete/ }));
            return user;
        }

        it("says a folder Mike made moves to the Trash, and deletes only once confirmed", async () => {
            const user = await askToDelete(0);

            const dialog = await confirmation();
            expect(dialog).toHaveAccessibleName("Delete Matter A?");
            expect(dialog).toHaveTextContent(
                "Its folder and the documents in it move to the Trash.",
            );
            expect(getProjectFolderStatus).toHaveBeenCalledWith("p1");
            // Nothing is deleted by asking.
            expect(deleteProject).not.toHaveBeenCalled();
            expect(screen.getByText("Matter A")).toBeVisible();

            await user.click(
                within(dialog).getByRole("button", { name: "Delete" }),
            );

            await waitFor(() =>
                expect(deleteProject).toHaveBeenCalledExactlyOnceWith("p1"),
            );
            expect(screen.queryByText("Matter A")).toBeNull();
            expect(screen.getByText("Matter B")).toBeVisible();
            expect(screen.queryByRole("dialog")).toBeNull();
        });

        it("says a folder of the person's own is not touched", async () => {
            vi.mocked(getProjectFolderStatus).mockResolvedValue(
                folderStatus("existing") as never,
            );
            await askToDelete(1);

            const dialog = await confirmation();
            expect(dialog).toHaveAccessibleName("Delete Matter B?");
            expect(dialog).toHaveTextContent(
                "The project is removed from Mike. Your folder and its files stay where they are.",
            );
            expect(dialog).not.toHaveTextContent("Trash");
            expect(getProjectFolderStatus).toHaveBeenCalledWith("p2");
        });

        it("deletes nothing when the confirmation is cancelled", async () => {
            const user = await askToDelete(0);

            const dialog = await confirmation();
            await user.click(
                within(dialog).getByRole("button", { name: "Cancel" }),
            );

            expect(screen.queryByRole("dialog")).toBeNull();
            expect(deleteProject).not.toHaveBeenCalled();
            expect(screen.getByText("Matter A")).toBeVisible();
        });

        it("still asks, saying both, when it cannot learn whose the folder is", async () => {
            vi.mocked(getProjectFolderStatus).mockRejectedValue(
                new Error("offline"),
            );
            await askToDelete(0);

            expect(await confirmation()).toHaveTextContent(
                "A folder Mike made moves to the Trash. A folder of your own stays where it is.",
            );
            expect(deleteProject).not.toHaveBeenCalled();
        });

        it("asks again, not deletes, on Retry after a delete that failed", async () => {
            vi.mocked(deleteProject).mockRejectedValueOnce(new Error("boom"));
            const { AppToasts } = await import("@/app/components/ui/toast");
            const user = userEvent.setup();
            render(
                <>
                    <ProjectsOverview />
                    <AppToasts />
                </>,
            );
            await user.click(
                screen.getAllByRole("button", { name: "Open row actions" })[0],
            );
            await user.click(screen.getByRole("menuitem", { name: /^Delete/ }));
            await user.click(
                within(await confirmation()).getByRole("button", {
                    name: "Delete",
                }),
            );

            const alert = await screen.findByRole("alert");
            // The row is back.
            expect(screen.getByText("Matter A")).toBeVisible();
            await user.click(within(alert).getByRole("button", { name: "Retry" }));

            expect(await confirmation()).toHaveAccessibleName("Delete Matter A?");
            expect(deleteProject).toHaveBeenCalledTimes(1);
        });

        it("confirms several at once in one confirmation that is true of both kinds of folder", async () => {
            selection.current = ["p1", "p2"];
            const user = userEvent.setup();
            render(<ProjectsOverview />);

            await user.click(screen.getByRole("button", { name: "Actions" }));
            await user.click(screen.getByRole("menuitem", { name: /^Delete/ }));

            const dialog = await confirmation();
            expect(dialog).toHaveAccessibleName("Delete 2 projects?");
            expect(dialog).toHaveTextContent(
                "Folders Mike made move to the Trash. Folders of your own stay where they are.",
            );
            // One confirmation, not two stacked.
            expect(screen.getAllByRole("dialog")).toHaveLength(1);
            expect(deleteProject).not.toHaveBeenCalled();

            await user.click(
                within(dialog).getByRole("button", { name: "Delete" }),
            );

            await waitFor(() => expect(deleteProject).toHaveBeenCalledTimes(2));
            expect(
                vi.mocked(deleteProject).mock.calls.map(([id]) => id).sort(),
            ).toEqual(["p1", "p2"]);
            expect(screen.queryByText("Matter A")).toBeNull();
            expect(screen.queryByText("Matter B")).toBeNull();
        });

        it("confirms one selected project as it does a row's own Delete", async () => {
            selection.current = ["p2"];
            vi.mocked(getProjectFolderStatus).mockResolvedValue(
                folderStatus("existing") as never,
            );
            const user = userEvent.setup();
            render(<ProjectsOverview />);

            // The row's own menu acts on the row; the toolbar's, on the selection.
            await user.click(screen.getByRole("button", { name: "Actions" }));
            await user.click(screen.getByRole("menuitem", { name: /^Delete/ }));

            const dialog = await confirmation();
            expect(dialog).toHaveAccessibleName("Delete Matter B?");
            expect(dialog).toHaveTextContent(
                "Your folder and its files stay where they are.",
            );
            await user.click(
                within(dialog).getByRole("button", { name: "Delete" }),
            );
            await waitFor(() =>
                expect(deleteProject).toHaveBeenCalledExactlyOnceWith("p2"),
            );
        });
    });
});
