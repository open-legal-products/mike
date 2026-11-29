import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    deleteWorkflowShare,
    generateTabularColumnPrompt,
    getWorkflow,
    getWorkflowPeople,
    listWorkflowShares,
    MikeApiError,
    shareWorkflow,
    updateWorkflow,
} from "@/app/lib/mikeApi";
import type { Workflow } from "../shared/types";
import { WorkflowDetailPage } from "./WorkflowDetailPage";

const useItemWorkspace = vi.hoisted(() => vi.fn());
vi.mock("@/app/hooks/useItemWorkspace", () => ({ useItemWorkspace }));

// `importOriginal` keeps the real `MikeApiError`: `userFacingApiError`
// decides with `instanceof`, so a stand-in class would make every 4xx look
// like an unexpected failure.
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    deleteWorkflow: vi.fn(),
    deleteWorkflowShare: vi.fn(),
    generateTabularColumnPrompt: vi.fn(async () => ({ prompt: "Extract the term." })),
    getWorkflow: vi.fn(),
    getWorkflowPeople: vi.fn(),
    listWorkflowShares: vi.fn(),
    shareWorkflow: vi.fn(),
    updateWorkflow: vi.fn(),
}));

vi.mock("next/navigation", () => ({
    useRouter: () => ({ push: vi.fn() }),
    useSearchParams: () => ({ get: () => null }),
}));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ user: { id: "me", email: "me@firm.test" } }),
}));
vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: () => ({ profile: { practiceAreas: [] } }),
}));
vi.mock("@/app/hooks/useQueryParamTab", async () => {
    const { useState } = await import("react");
    return { useQueryParamTab: () => useState("prompt") };
});

vi.mock("@/app/components/ui/markdown-editor", () => ({
    MarkdownEditor: () => null,
}));
vi.mock("./WorkflowAssets", () => ({
    WorkflowAssets: () => null,
}));
vi.mock("@/app/components/workflows/UseWorkflowModal", () => ({
    UseWorkflowModal: () => null,
}));
vi.mock("@/app/components/workflows/NewWorkflowModal", () => ({
    NewWorkflowModal: () => null,
}));
vi.mock("@/app/components/modals/AddDocumentsModal", () => ({
    AddDocumentsModal: () => null,
}));

const workflow = {
    id: "workflow-1",
    is_owner: true,
    access_role: "owner",
    org_id: null,
    metadata: {
        title: "Contract Intake",
        type: "assistant",
        language: "English",
        practice: null,
        jurisdictions: null,
    },
    skill_md: "",
} as unknown as Workflow;

function people() {
    return Promise.resolve({
        owner: {
            user_id: "me",
            email: "me@firm.test",
            display_name: "Me",
            role: "owner" as const,
        },
        members: [
            {
                email: "counsel@firm.test",
                display_name: null,
                role: "viewer" as const,
            },
        ],
    });
}

describe("WorkflowDetailPage access mutations", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getWorkflow).mockResolvedValue(workflow);
        vi.mocked(getWorkflowPeople).mockImplementation(people);
        vi.mocked(listWorkflowShares).mockResolvedValue([]);
        vi.mocked(shareWorkflow).mockResolvedValue(undefined);
        vi.mocked(deleteWorkflowShare).mockResolvedValue(undefined);
        vi.stubGlobal(
            "matchMedia",
            vi.fn().mockReturnValue({
                matches: true,
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
            }),
        );
    });

    it.each([1, 2])("matches toolbar and right-click actions for %i selected columns", async (count) => {
        const user = userEvent.setup();
        const tabular = { ...workflow, metadata: { ...workflow.metadata, type: "tabular" as const },
            columns_config: [0, 1].map((index) => ({ index, name: `Column ${index + 1}`, prompt: "Extract text", format: "text" as const })),
        };
        vi.mocked(getWorkflow).mockResolvedValue(tabular);
        vi.mocked(updateWorkflow).mockResolvedValue(tabular);
        render(<WorkflowDetailPage id="workflow-1" workflowType="tabular" />);
        await user.click(await screen.findByRole("checkbox", { name: "Select Column 1" }));
        if (count === 2) await user.click(screen.getByRole("checkbox", { name: "Select Column 2" }));
        await user.click(screen.getByRole("button", { name: "Actions" }));
        const items = screen.getAllByRole("menuitem").map((item) => item.textContent);
        expect(items).toEqual(count === 1 ? ["View", "Delete"] : ["Delete 2 columns"]);
        await user.keyboard("{Escape}");
        fireEvent.contextMenu(screen.getByText("Column 1"), { clientX: 40, clientY: 40 });
        expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(items);
        if (count === 2) {
            await user.click(screen.getByRole("menuitem", { name: "Delete 2 columns" }));
            expect(updateWorkflow).toHaveBeenCalledWith("workflow-1", { columns_config: [] });
        }
    });

    it.each(["add", "edit"])("drafts with the workflow's workspace on column %s", async (action) => {
        const orgId = "ebbdcdba-f239-4bb9-b469-93d0dc61c3ee";
        const user = userEvent.setup();
        vi.mocked(getWorkflow).mockResolvedValue({
            ...workflow,
            org_id: orgId,
            metadata: { ...workflow.metadata, type: "tabular" },
            columns_config: [{ index: 0, name: "Term", prompt: "Extract the term" }],
        });
        render(<WorkflowDetailPage id={workflow.id} workflowType="tabular" />);
        if (action === "add") {
            await user.click(await screen.findByRole("button", { name: "Add Column" }));
            await user.type(screen.getByPlaceholderText("Column name"), "Term");
        } else {
            await user.click(await screen.findByText("Term"));
        }
        await user.click(screen.getByText("Auto-Generate Prompt"));
        expect(generateTabularColumnPrompt).toHaveBeenCalledWith(
            "Term", expect.objectContaining({ workspace: orgId }),
        );
    });

    it("keeps the pressed tab, and focus on it, when the assistant tab changes", async () => {
        const user = userEvent.setup();
        render(<WorkflowDetailPage id="workflow-1" workflowType="assistant" />);
        // The loading skeleton draws tabs of its own; wait for the page's.
        await screen.findByRole("button", { name: "Open workflow access" });
        const assets = screen.getByRole("button", { name: "Assets" });
        await user.click(assets);
        // One toolbar serves both tabs, so the button is not replaced.
        expect(assets).toBeInTheDocument();
        expect(assets).toHaveFocus();
        await user.click(screen.getByRole("button", { name: "Prompt" }));
        expect(screen.getByRole("button", { name: "Prompt" })).toHaveFocus();
    });

    async function openAccess(user: ReturnType<typeof userEvent.setup>) {
        render(<WorkflowDetailPage id="workflow-1" workflowType="assistant" />);
        await user.click(
            await screen.findByRole("button", {
                name: "Open workflow access",
            }),
        );
        return screen.findByRole("button", {
            name: "Role for counsel@firm.test",
        });
    }

    it("does not report a role change as failed when only the re-read fails", async () => {
        const user = userEvent.setup();
        vi.mocked(listWorkflowShares).mockRejectedValue(
            new MikeApiError({ message: "Shares unavailable.", status: 500 }),
        );

        const rolePill = await openAccess(user);
        await user.click(rolePill);
        await user.click(screen.getByRole("menuitem", { name: "Owner" }));

        await waitFor(() =>
            expect(shareWorkflow).toHaveBeenCalledWith("workflow-1", {
                emails: ["counsel@firm.test"],
                role: "owner",
            }),
        );
        expect(
            screen.queryByText("Could not change that role."),
        ).not.toBeInTheDocument();
    });

    it("says the list is stale when the re-read fails", async () => {
        // `.catch(() => {})` left the roster showing the roles as they were
        // BEFORE a change the server accepted, with nothing saying the screen
        // had stopped tracking the server.
        const user = userEvent.setup();
        vi.mocked(listWorkflowShares).mockRejectedValue(
            new MikeApiError({ message: "Shares unavailable.", status: 500 }),
        );

        const rolePill = await openAccess(user);
        await user.click(rolePill);
        await user.click(screen.getByRole("menuitem", { name: "Owner" }));

        expect(
            await screen.findByText(
                "The change was saved, but this list could not be reloaded. Reopen Access to see the current one.",
            ),
        ).toBeVisible();
        // Still not reported as a failed change.
        expect(
            screen.queryByText("Could not change that role."),
        ).not.toBeInTheDocument();
    });

    it("does not report a revoke as failed when only the re-read fails", async () => {
        const user = userEvent.setup();
        vi.mocked(listWorkflowShares).mockRejectedValue(
            new MikeApiError({ message: "Shares unavailable.", status: 500 }),
        );

        await openAccess(user);
        await user.click(
            screen.getByRole("button", {
                name: "Actions for counsel@firm.test",
            }),
        );
        await user.click(screen.getByRole("menuitem", { name: "Remove" }));

        await waitFor(() =>
            expect(listWorkflowShares).toHaveBeenCalledWith("workflow-1"),
        );
        expect(
            screen.queryByText("Could not remove access."),
        ).not.toBeInTheDocument();
    });

    it("still reports a role change the grant itself refused", async () => {
        const user = userEvent.setup();
        vi.mocked(shareWorkflow).mockRejectedValue(
            new MikeApiError({
                message: "Only owners can share this workflow.",
                status: 403,
            }),
        );

        const rolePill = await openAccess(user);
        await user.click(rolePill);
        await user.click(screen.getByRole("menuitem", { name: "Owner" }));

        expect(
            await screen.findByText("Only owners can share this workflow."),
        ).toBeVisible();
    });
});

describe("the workspace a workflow opens", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getWorkflowPeople).mockImplementation(people);
        vi.mocked(listWorkflowShares).mockResolvedValue([]);
        vi.stubGlobal(
            "matchMedia",
            vi.fn().mockReturnValue({
                matches: true,
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
            }),
        );
    });

    it.each([
        ["an organization's workflow", { org_id: "org-1" }, "org-1"],
        ["a personal workflow", { org_id: null }, null],
        // Built in: it belongs to no workspace, so it moves nobody.
        ["a built-in workflow", { org_id: null, is_system: true }, undefined],
    ])("is its own for %s", async (_name, over, expected) => {
        vi.mocked(getWorkflow).mockResolvedValue({ ...workflow, ...over });
        render(<WorkflowDetailPage id="workflow-1" workflowType="assistant" />);

        await waitFor(() =>
            expect(useItemWorkspace).toHaveBeenLastCalledWith(
                "workflow-1",
                expected,
            ),
        );
    });
});
