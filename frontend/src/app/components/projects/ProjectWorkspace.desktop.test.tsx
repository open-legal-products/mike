import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getProject } from "@/app/lib/mikeApi";
import { ProjectWorkspaceProvider } from "./ProjectWorkspace";
import { ToastViewportUI, clearToasts } from "@mike/ui";

// The desktop app (frontend/desktopBuild.ts): a project is a folder on this
// computer, and its header offers to show that folder in Finder.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));
vi.mock(
    "@/app/components/sharing",
    () => import("@/app/components/sharing/desktop"),
);

const { openDesktopFolder } = vi.hoisted(() => ({ openDesktopFolder: vi.fn() }));
vi.mock("@/app/lib/desktopFiles", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/desktopFiles")>()),
    openDesktopFolder,
}));

vi.mock("next/navigation", () => ({
    useRouter: () => ({ push: vi.fn() }),
    useSelectedLayoutSegments: () => [],
}));

vi.mock("@/app/lib/mikeApi", () => ({
    createTabularReview: vi.fn(),
    deleteProject: vi.fn(),
    getProject: vi.fn(),
    getProjectAccess: vi.fn(),
    getProjectPeople: vi.fn(async () => ({ owner: null, members: [] })),
    grantProjectAccess: vi.fn(),
    listProjectChats: vi.fn(async () => []),
    revokeProjectAccess: vi.fn(),
    setProjectMemoryEnabled: vi.fn(),
    updateProject: vi.fn(),
}));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ user: { id: "user-1", email: "user@example.com" } }),
}));
vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: () => ({ profile: { displayName: "User" } }),
}));
vi.mock("@/app/contexts/ChatHistoryContext", () => ({
    useChatHistoryContext: () => ({ saveChat: vi.fn() }),
}));

// A stand-in that exposes the one entry point this file exercises.
vi.mock("./ProjectPageParts", () => ({
    ProjectPageHeader: ({ onShowFolder }: { onShowFolder: (() => void) | null }) =>
        onShowFolder ? (
            <button type="button" onClick={onShowFolder}>
                Show in Finder
            </button>
        ) : null,
}));
vi.mock("./ProjectDetailsModal", () => ({ ProjectDetailsModal: () => null }));
vi.mock("@/app/components/tabular/NewTRModal", () => ({ NewTRModal: () => null }));

const project = {
    id: "project-1",
    name: "Acme merger",
    is_owner: true,
    access_role: "owner",
    documents: [],
    folders: [],
};

function renderWorkspace() {
    render(
        <ProjectWorkspaceProvider projectId="project-1">
            <ToastViewportUI />
        </ProjectWorkspaceProvider>,
    );
}

describe("the project's folder in the desktop app", () => {
    beforeEach(() => {
        clearToasts();
        vi.clearAllMocks();
        vi.mocked(getProject).mockResolvedValue(
            project as unknown as Awaited<ReturnType<typeof getProject>>,
        );
    });

    afterEach(() => {
        clearToasts();
    });

    it("is shown in Finder, and nothing is said when that works", async () => {
        openDesktopFolder.mockResolvedValue(true);
        const user = userEvent.setup();
        renderWorkspace();
        await user.click(await screen.findByRole("button", { name: "Show in Finder" }));
        expect(openDesktopFolder).toHaveBeenCalledWith({ project: "project-1" });
        expect(screen.queryByText(/could not be opened/)).toBeNull();
    });

    // The folder was moved, or its disk is not connected: the button used
    // to do nothing at all.
    it.each([
        ["is not there", () => openDesktopFolder.mockResolvedValue(false)],
        ["cannot be asked for", () => openDesktopFolder.mockRejectedValue(new Error("no window"))],
    ])("says so when the folder %s", async (_, arrange) => {
        arrange();
        const user = userEvent.setup();
        renderWorkspace();
        await user.click(await screen.findByRole("button", { name: "Show in Finder" }));
        expect(await screen.findByText(/This project's folder could not be opened/)).toBeVisible();
        expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull();
    });
});
