import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import {
    PERSONAL_WORKSPACE,
    WorkspaceProvider,
    readStoredWorkspace,
    useWorkspace,
    useWorkspaceParam,
} from "./WorkspaceContext";

// The desktop app: one person, no organizations (frontend/desktopBuild.ts).
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));

const mocks = vi.hoisted(() => ({
    listOrgs: vi.fn(),
    updateOrgPreferences: vi.fn(),
    getOrgApiKeys: vi.fn(),
    getOrgPreferences: vi.fn(),
}));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ user: { id: "u1" } }),
}));
vi.mock("@/app/lib/mikeApi", () => ({
    listOrgs: mocks.listOrgs,
    getOrgApiKeys: mocks.getOrgApiKeys,
    getOrgPreferences: mocks.getOrgPreferences,
    updateOrgPreferences: mocks.updateOrgPreferences,
}));

function Probe() {
    const value = useWorkspace();
    const param = useWorkspaceParam();
    return (
        <p>
            {value.workspaceId}|{param ?? "unscoped"}|
            {value.organizations === null
                ? "loading"
                : `${value.organizations.length} organizations`}
            |{value.activeOrganization?.name ?? "none"}
        </p>
    );
}

beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    // A web build would have asked, and been told of one.
    mocks.listOrgs.mockResolvedValue([
        { id: "org-acme", name: "Acme LLP", role: "member" },
    ]);
});

describe("WorkspaceProvider in the desktop app", () => {
    it("is the personal workspace without asking the server for organizations", async () => {
        render(
            <WorkspaceProvider>
                <Probe />
            </WorkspaceProvider>,
        );

        await waitFor(() =>
            expect(
                screen.getByText("personal|personal|0 organizations|none"),
            ).toBeInTheDocument(),
        );
        expect(mocks.listOrgs).not.toHaveBeenCalled();
        expect(mocks.getOrgApiKeys).not.toHaveBeenCalled();
        expect(mocks.getOrgPreferences).not.toHaveBeenCalled();
    });

    it("does not go to an organization's workspace a browser left stored", async () => {
        window.localStorage.setItem("mike.activeWorkspace.u1", "org-acme");

        render(
            <WorkspaceProvider>
                <Probe />
            </WorkspaceProvider>,
        );

        await waitFor(() =>
            expect(
                screen.getByText("personal|personal|0 organizations|none"),
            ).toBeInTheDocument(),
        );
        expect(readStoredWorkspace("u1")).toBe(PERSONAL_WORKSPACE);
        expect(mocks.listOrgs).not.toHaveBeenCalled();
        expect(mocks.getOrgApiKeys).not.toHaveBeenCalled();
        expect(mocks.getOrgPreferences).not.toHaveBeenCalled();
    });
});
