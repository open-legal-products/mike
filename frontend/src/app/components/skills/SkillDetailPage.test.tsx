import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    deleteSkillShare,
    generateTabularColumnPrompt,
    getSkill,
    getSkillPeople,
    listSkillShares,
    MikeApiError,
    shareSkill,
    updateSkill,
} from "@/app/lib/mikeApi";
import type { Skill } from "../shared/types";
import { SkillDetailPage } from "./SkillDetailPage";

const useItemWorkspace = vi.hoisted(() => vi.fn());
vi.mock("@/app/hooks/useItemWorkspace", () => ({ useItemWorkspace }));

// `importOriginal` keeps the real `MikeApiError`: `userFacingApiError`
// decides with `instanceof`, so a stand-in class would make every 4xx look
// like an unexpected failure.
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    deleteSkill: vi.fn(),
    deleteSkillShare: vi.fn(),
    generateTabularColumnPrompt: vi.fn(async () => ({ prompt: "Extract the term." })),
    getSkill: vi.fn(),
    getSkillPeople: vi.fn(),
    listSkillShares: vi.fn(),
    shareSkill: vi.fn(),
    updateSkill: vi.fn(),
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
    MarkdownEditor: ({ readOnly }: { readOnly: boolean }) =>
        <textarea aria-label="Skill prompt" readOnly={readOnly} />,
}));
vi.mock("./SkillAssets", () => ({
    SkillAssets: () => null,
}));
vi.mock("@/app/components/skills/UseSkillModal", () => ({
    UseSkillModal: () => null,
}));
vi.mock("@/app/components/skills/NewSkillModal", () => ({
    NewSkillModal: () => null,
}));
vi.mock("@/app/components/modals/AddDocumentsModal", () => ({
    AddDocumentsModal: () => null,
}));

const skill = {
    id: "skill-1",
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
} as unknown as Skill;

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

describe("SkillDetailPage access mutations", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getSkill).mockResolvedValue(skill);
        vi.mocked(getSkillPeople).mockImplementation(people);
        vi.mocked(listSkillShares).mockResolvedValue([]);
        vi.mocked(shareSkill).mockResolvedValue(undefined);
        vi.mocked(deleteSkillShare).mockResolvedValue(undefined);
        vi.stubGlobal(
            "matchMedia",
            vi.fn().mockReturnValue({
                matches: true,
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
            }),
        );
    });

    it.each([true, false])("honors the skill content permission for editors (%s)", async (allow_edit) => {
        vi.mocked(getSkill).mockResolvedValue({ ...skill, is_owner: false, access_role: "editor", allow_edit });
        render(<SkillDetailPage id="skill-1" skillType="assistant" />);
        const prompt = await screen.findByRole("textbox", { name: "Skill prompt" });
        expect(prompt).toHaveProperty("readOnly", !allow_edit);
    });

    it.each([1, 2])("matches toolbar and right-click actions for %i selected columns", async (count) => {
        const user = userEvent.setup();
        const tabular = { ...skill, metadata: { ...skill.metadata, type: "tabular" as const },
            columns_config: [0, 1].map((index) => ({ index, name: `Column ${index + 1}`, prompt: "Extract text", format: "text" as const })),
        };
        vi.mocked(getSkill).mockResolvedValue(tabular);
        vi.mocked(updateSkill).mockResolvedValue(tabular);
        render(<SkillDetailPage id="skill-1" skillType="tabular" />);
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
            expect(updateSkill).toHaveBeenCalledWith("skill-1", { columns_config: [] });
        }
    });

    it.each(["add", "edit"])("drafts with the skill's workspace on column %s", async (action) => {
        const orgId = "ebbdcdba-f239-4bb9-b469-93d0dc61c3ee";
        const user = userEvent.setup();
        vi.mocked(getSkill).mockResolvedValue({
            ...skill,
            org_id: orgId,
            metadata: { ...skill.metadata, type: "tabular" },
            columns_config: [{ index: 0, name: "Term", prompt: "Extract the term" }],
        });
        render(<SkillDetailPage id={skill.id} skillType="tabular" />);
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
        render(<SkillDetailPage id="skill-1" skillType="assistant" />);
        // The loading skeleton draws tabs of its own; wait for the page's.
        await screen.findByRole("button", { name: "Open skill access" });
        const assets = screen.getByRole("button", { name: "Assets" });
        await user.click(assets);
        // One toolbar serves both tabs, so the button is not replaced.
        expect(assets).toBeInTheDocument();
        expect(assets).toHaveFocus();
        await user.click(screen.getByRole("button", { name: "Prompt" }));
        expect(screen.getByRole("button", { name: "Prompt" })).toHaveFocus();
    });

    async function openAccess(user: ReturnType<typeof userEvent.setup>) {
        render(<SkillDetailPage id="skill-1" skillType="assistant" />);
        await user.click(
            await screen.findByRole("button", {
                name: "Open skill access",
            }),
        );
        return screen.findByRole("button", {
            name: "Role for counsel@firm.test",
        });
    }

    it("does not report a role change as failed when only the re-read fails", async () => {
        const user = userEvent.setup();
        vi.mocked(listSkillShares).mockRejectedValue(
            new MikeApiError({ message: "Shares unavailable.", status: 500 }),
        );

        const rolePill = await openAccess(user);
        await user.click(rolePill);
        await user.click(screen.getByRole("menuitem", { name: "Owner" }));

        await waitFor(() =>
            expect(shareSkill).toHaveBeenCalledWith("skill-1", {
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
        vi.mocked(listSkillShares).mockRejectedValue(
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
        vi.mocked(listSkillShares).mockRejectedValue(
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
            expect(listSkillShares).toHaveBeenCalledWith("skill-1"),
        );
        expect(
            screen.queryByText("Could not remove access."),
        ).not.toBeInTheDocument();
    });

    it("still reports a role change the grant itself refused", async () => {
        const user = userEvent.setup();
        vi.mocked(shareSkill).mockRejectedValue(
            new MikeApiError({
                message: "Only owners can share this skill.",
                status: 403,
            }),
        );

        const rolePill = await openAccess(user);
        await user.click(rolePill);
        await user.click(screen.getByRole("menuitem", { name: "Owner" }));

        expect(
            await screen.findByText("Only owners can share this skill."),
        ).toBeVisible();
    });
});

describe("the workspace a skill opens", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getSkillPeople).mockImplementation(people);
        vi.mocked(listSkillShares).mockResolvedValue([]);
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
        ["an organization's skill", { org_id: "org-1" }, "org-1"],
        ["a personal skill", { org_id: null }, null],
        // Built in: it belongs to no workspace, so it moves nobody.
        ["a built-in skill", { org_id: null, is_system: true }, undefined],
    ])("is its own for %s", async (_name, over, expected) => {
        vi.mocked(getSkill).mockResolvedValue({ ...skill, ...over });
        render(<SkillDetailPage id="skill-1" skillType="assistant" />);

        await waitFor(() =>
            expect(useItemWorkspace).toHaveBeenLastCalledWith(
                "skill-1",
                expected,
            ),
        );
    });
});
