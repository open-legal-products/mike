import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createProject, grantProjectAccess } from "@/app/lib/mikeApi";
import { NewProjectModal } from "./NewProjectModal";

// The desktop app (frontend/desktopBuild.ts): no sharing and no
// organizations, with the sharing controls replaced as its build replaces
// them.
vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));
vi.mock(
    "@/app/components/sharing",
    () => import("@/app/components/sharing/desktop"),
);

vi.mock("@/app/contexts/WorkspaceContext", async (importOriginal) => ({
    ...(await importOriginal<
        typeof import("@/app/contexts/WorkspaceContext")
    >()),
    useWorkspace: () => ({
        workspaceId: "personal",
        organizations: [],
        activeOrganization: null,
        setWorkspace: vi.fn(),
        refreshOrganizations: vi.fn(),
    }),
}));

vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    createProject: vi.fn(),
    grantProjectAccess: vi.fn(),
    addDocumentToProject: vi.fn(),
    uploadProjectDocument: vi.fn(),
    uploadProjectDocuments: vi.fn(async () => []),
    listOrgMembers: vi.fn(),
    lookupUserByEmail: vi.fn(),
    setProjectMemoryEnabled: vi.fn(),
}));
vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ user: { id: "local-user", email: "you@mike.local" } }),
}));
vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: () => ({
        profile: { practiceAreas: [], projectMemoryDefault: false },
    }),
}));
vi.mock("../shared/FileDirectory", () => ({
    FileDirectory: () => <p>Documents to add</p>,
}));
vi.mock("./ProjectPracticeField", () => ({
    ProjectPracticeField: ({ id, value }: { id: string; value: string }) => (
        <button id={id} type="button">
            {value || "None"}
        </button>
    ),
}));

const CREATED = {
    id: "p1",
    name: "Matter",
    user_id: "local-user",
    cm_number: null,
    practice: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    memory_enabled: false,
};

describe("NewProjectModal in the desktop app", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(createProject).mockResolvedValue(CREATED as never);
    });

    it("goes from the details straight to the documents, and back", async () => {
        const user = userEvent.setup({ delay: null });
        render(<NewProjectModal open onClose={vi.fn()} onCreated={vi.fn()} />);

        expect(screen.getByRole("dialog", { name: "Details" })).toBeVisible();
        expect(screen.queryByText(/Organisational Access/)).toBeNull();
        await user.type(screen.getByPlaceholderText("Add project name"), "Matter");
        await user.click(screen.getByRole("button", { name: "Next" }));

        // No step for who has access in between.
        expect(await screen.findByText("Documents to add")).toBeVisible();
        expect(screen.queryByRole("dialog", { name: "Access" })).toBeNull();
        expect(screen.queryByRole("dialog", { name: "People" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Skip" })).toBeNull();
        expect(screen.queryByPlaceholderText("Add by email...")).toBeNull();
        expect(
            screen.getByRole("button", { name: "Create project" }),
        ).toBeVisible();

        await user.click(screen.getByRole("button", { name: "Back" }));
        expect(screen.getByPlaceholderText("Add project name")).toHaveValue(
            "Matter",
        );
    });

    it("creates a private project of the person's own and shares it with nobody", async () => {
        const user = userEvent.setup({ delay: null });
        const onCreated = vi.fn();
        render(<NewProjectModal open onClose={vi.fn()} onCreated={onCreated} />);

        await user.type(screen.getByPlaceholderText("Add project name"), "Matter");
        await user.click(screen.getByRole("button", { name: "Next" }));
        await user.click(
            await screen.findByRole("button", { name: "Create project" }),
        );

        await waitFor(() => expect(onCreated).toHaveBeenCalled());
        expect(createProject).toHaveBeenCalledTimes(1);
        // Nothing the desktop server refuses: no organization, no people.
        const sent = JSON.stringify(vi.mocked(createProject).mock.calls[0]);
        expect(sent).not.toContain("org_id");
        expect(sent).not.toContain("shared_with");
        expect(sent).not.toMatch(/"visibility":"(?!private")/);
        expect(grantProjectAccess).not.toHaveBeenCalled();
    });
});
