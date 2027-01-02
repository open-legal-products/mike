import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";

// The desktop app (frontend/desktopBuild.ts): a project is a folder on this
// computer, and a file added, renamed or removed there shows in the
// project's documents without anything being pressed.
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

vi.mock("@/app/components/documents/DocTable", () => ({
    DocTable: () => <div data-testid="doc-table" />,
}));
vi.mock("@/app/components/modals/AddDocumentsModal", () => ({
    AddDocumentsModal: () => null,
}));
vi.mock("next/navigation", () => ({
    useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

const { getProject } = vi.hoisted(() => ({ getProject: vi.fn() }));
vi.mock("@/app/lib/mikeApi", () => ({
    createProjectFolder: vi.fn(),
    deleteProjectFolder: vi.fn(),
    getProject,
    moveDocumentToFolder: vi.fn(),
    moveSubfolderToFolder: vi.fn(),
    renameProjectDocument: vi.fn(),
    renameProjectFolder: vi.fn(),
    resolveProjectFolderPath: vi.fn(),
    uploadProjectDocument: vi.fn(),
    uploadProjectDocuments: vi.fn(),
    getProjectDirectoryLevel: vi.fn(),
}));

const setProject = vi.fn();
const setFolders = vi.fn();
const workspace = vi.hoisted(() => ({ projectLoading: false }));
vi.mock("./ProjectWorkspace", () => ({
    ProjectSectionToolbar: ({ actions }: { actions?: ReactNode }) => (
        <div>{actions}</div>
    ),
    useProjectWorkspace: () => ({
        projectId: "p1",
        project: { id: "p1", name: "Matter", documents: [], folders: [] },
        setProject,
        folders: [],
        setFolders,
        projectLoading: workspace.projectLoading,
        search: "",
        prefetchProjectSections: vi.fn(),
        setOwnerOnlyAction: vi.fn(),
        setDocumentFolderBreadcrumbs: vi.fn(),
        setAddDocumentsHeaderAction: vi.fn(),
        setDocumentUploadHeaderAction: vi.fn(),
        accessRole: "owner",
        canDo: () => true,
    }),
}));

import { ProjectDocumentsView } from "./ProjectDocumentsView";

beforeEach(() => {
    vi.clearAllMocks();
    workspace.projectLoading = false;
});

describe("ProjectDocumentsView in the desktop app", () => {
    it("reloads the project's documents when its folder changes on disk", async () => {
        const updated = {
            id: "p1",
            name: "Matter",
            documents: [{ id: "doc-1", filename: "Lease.pdf" }],
            folders: [{ id: "folder-1", name: "Diligence" }],
        };
        getProject.mockResolvedValue(updated);
        render(<ProjectDocumentsView projectId="p1" />);
        expect(watch.scope).toEqual({ project: "p1" });
        expect(getProject).not.toHaveBeenCalled();

        await act(async () => watch.changed());

        expect(getProject).toHaveBeenCalledWith("p1");
        expect(setProject).toHaveBeenCalledWith(updated);
        expect(setFolders).toHaveBeenCalledWith(updated.folders);
        // The table stays where it was while the list is asked for again.
        expect(screen.getByTestId("doc-table")).toBeVisible();
    });

    // Two changes on disk close together ask twice. The answer to the
    // first must not be what is left on screen if it comes back last.
    it("keeps the newer answer when an older one comes back after it", async () => {
        const answers: Array<(project: unknown) => void> = [];
        getProject.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
        render(<ProjectDocumentsView projectId="p1" />);
        act(() => watch.changed());
        act(() => watch.changed());
        expect(answers).toHaveLength(2);

        const newer = { id: "p1", name: "Matter", documents: [{ id: "new" }], folders: [] };
        const older = { id: "p1", name: "Matter", documents: [{ id: "old" }], folders: [] };
        await act(async () => answers[1](newer));
        await act(async () => answers[0](older));

        expect(setProject).toHaveBeenCalledTimes(1);
        expect(setProject).toHaveBeenCalledWith(newer);
    });

    // The provider's own load writes whatever it is answered, and that may
    // have been read before the change. Asked alongside it, the newer answer
    // could be written first and the older one over it.
    it("waits for the project's own load to end before asking about a change", async () => {
        const updated = { id: "p1", name: "Matter", documents: [{ id: "new" }], folders: [] };
        getProject.mockResolvedValue(updated);
        workspace.projectLoading = true;
        const { rerender } = render(<ProjectDocumentsView projectId="p1" />);

        await act(async () => watch.changed());
        expect(getProject).not.toHaveBeenCalled();

        workspace.projectLoading = false;
        await act(async () => rerender(<ProjectDocumentsView projectId="p1" />));
        expect(getProject).toHaveBeenCalledTimes(1);
        expect(setProject).toHaveBeenCalledWith(updated);

        // Once, not at every later render.
        await act(async () => rerender(<ProjectDocumentsView projectId="p1" />));
        expect(getProject).toHaveBeenCalledTimes(1);
    });

    // The provider these answers are written to stays when the page is left.
    it("drops an answer that comes back after the page was left", async () => {
        let answer!: (project: unknown) => void;
        getProject.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
        const { unmount } = render(<ProjectDocumentsView projectId="p1" />);
        act(() => watch.changed());
        unmount();
        await act(async () => answer({ id: "p1", name: "Matter", documents: [], folders: [] }));
        expect(setProject).not.toHaveBeenCalled();
        expect(setFolders).not.toHaveBeenCalled();
    });

    it("says nothing when that reload fails", async () => {
        getProject.mockRejectedValue(new Error("offline"));
        render(<ProjectDocumentsView projectId="p1" />);

        await act(async () => watch.changed());

        expect(setProject).not.toHaveBeenCalled();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByTestId("doc-table")).toBeVisible();
    });

    // The change was told once. If the reload for it fails and nothing else
    // changes, nothing would ask again and the list would stay out of date.
    describe("a reload that fails", () => {
        const updated = { id: "p1", name: "Matter", documents: [{ id: "new" }], folders: [] };
        const after = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
        beforeEach(() => {
            vi.useFakeTimers();
        });
        afterEach(() => {
            vi.useRealTimers();
        });

        it("is tried again, and the list is brought up to date when one works", async () => {
            getProject.mockRejectedValueOnce(new Error("offline"));
            getProject.mockRejectedValueOnce(new Error("offline"));
            getProject.mockResolvedValue(updated);
            render(<ProjectDocumentsView projectId="p1" />);
            await act(async () => watch.changed());
            expect(getProject).toHaveBeenCalledTimes(1);

            await after(1_000);
            expect(getProject).toHaveBeenCalledTimes(2);
            expect(setProject).not.toHaveBeenCalled();
            await after(3_000);
            expect(getProject).toHaveBeenCalledTimes(3);
            expect(setProject).toHaveBeenCalledWith(updated);

            // It worked: nothing more is asked.
            await after(60_000);
            expect(getProject).toHaveBeenCalledTimes(3);
        });

        it("is given up on after a few tries, and says nothing", async () => {
            getProject.mockRejectedValue(new Error("offline"));
            render(<ProjectDocumentsView projectId="p1" />);
            await act(async () => watch.changed());
            await after(60_000);
            expect(getProject).toHaveBeenCalledTimes(4);
            expect(screen.queryByRole("alert")).toBeNull();
        });

        it("leaves the trying to a later change", async () => {
            getProject.mockRejectedValue(new Error("offline"));
            render(<ProjectDocumentsView projectId="p1" />);
            await act(async () => watch.changed());
            await after(500);
            await act(async () => watch.changed());
            expect(getProject).toHaveBeenCalledTimes(2);
            // One run of tries, counted from the later change.
            await after(999);
            expect(getProject).toHaveBeenCalledTimes(2);
            await after(1);
            expect(getProject).toHaveBeenCalledTimes(3);
        });

        it("is not tried again once the page was left, whether waiting or still asking", async () => {
            getProject.mockRejectedValue(new Error("offline"));
            const first = render(<ProjectDocumentsView projectId="p1" />);
            await act(async () => watch.changed());
            first.unmount();
            await after(60_000);
            expect(getProject).toHaveBeenCalledTimes(1);

            let fail: (reason: unknown) => void = () => {};
            getProject.mockReturnValueOnce(
                new Promise((_, reject) => {
                    fail = reject;
                }),
            );
            const second = render(<ProjectDocumentsView projectId="p1" />);
            act(() => watch.changed());
            second.unmount();
            await act(async () => fail(new Error("offline")));
            await after(60_000);
            expect(getProject).toHaveBeenCalledTimes(2);
        });
    });
});
