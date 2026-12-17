import { createRef } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listSkills } from "@/app/lib/mikeApi";
import type { Document, Skill } from "../shared/types";
import { ChatInput, type ChatInputHandle } from "./ChatInput";

vi.mock("@/app/lib/mikeApi", () => ({
    listSkills: vi.fn(),
    uploadProjectDocument: vi.fn(),
    uploadStandaloneDocument: vi.fn(),
}));

vi.mock("@/app/hooks/useSelectedModel", () => ({
    useSelectedModel: () => ["claude-sonnet-4-6", vi.fn()],
    useSelectedReasoning: () => ["high", vi.fn()],
}));
vi.mock("@/app/hooks/useConfiguredModels", () => ({
    useConfiguredModels: () => [],
}));

vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: () => ({ profile: null }),
}));

vi.mock("@/app/lib/modelAvailability", () => ({
    getModelProvider: vi.fn(),
    isModelAvailable: vi.fn(() => true),
}));

vi.mock("./AddDocButton", () => ({ AddDocButton: () => null }));
vi.mock("./UploadOverlay", () => ({ UploadOverlay: () => null }));
vi.mock("../shared/FileTypeIcon", () => ({ FileTypeIcon: () => null }));
vi.mock("../modals/AddDocumentsModal", () => ({
    AddDocumentsModal: () => null,
}));
vi.mock("./AssistantSkillModal", () => ({
    AssistantSkillModal: () => null,
}));
vi.mock("../popups/ApiKeyMissingPopup", () => ({
    ApiKeyMissingPopup: () => null,
}));
vi.mock("./ModelToggle", () => ({
    ModelToggle: () => null,
    useOfferedModels: () => ({ models: [], availableModels: [] }),
    firstOfferedModelId: () => null,
}));

const scope = vi.hoisted(() => ({ accountId: "u1", workspace: "personal" }));
vi.mock("@/app/contexts/WorkspaceContext", async importOriginal => ({
    ...await importOriginal<typeof import("@/app/contexts/WorkspaceContext")>(),
    useWorkspace: () => ({ accountId: scope.accountId }),
    useDocumentWorkspace: () => scope.workspace,
}));

const skill = {
    id: "skill-1",
    metadata: {
        name: "contract-intake",
        title: "Contract Intake",
    },
} as Skill;

class ResizeObserverMock {
    observe() {}
    disconnect() {}
}

describe("ChatInput skill slash commands", () => {
    beforeEach(() => {
        scope.accountId = "u1"; scope.workspace = "personal";
        vi.mocked(listSkills).mockResolvedValue([skill]);
        vi.stubGlobal("ResizeObserver", ResizeObserverMock);
    });

    it.each(["docx", "pdf", "xlsx", "xlsm", "xls"])(
        "opens an attached %s document without removing it",
        async (extension) => {
            const ref = createRef<ChatInputHandle>();
            const onDocumentClick = vi.fn();
            const user = userEvent.setup();
            const document = {
                id: "document-1",
                filename: `agreement.${extension}`,
                file_type: extension,
            } as Document;

            render(
                <ChatInput
                    ref={ref}
                    onSubmit={vi.fn()}
                    onCancel={vi.fn()}
                    isLoading={false}
                    onDocumentClick={onDocumentClick}
                />,
            );

            act(() => ref.current?.addDoc(document));
            const openButton = screen.getByRole("button", {
                name: `Open agreement.${extension}`,
            });
            expect(openButton.parentElement).toHaveClass("liquid-glass-flat");
            expect(openButton.parentElement).not.toHaveClass(
                "liquid-glass-subtle",
            );
            await user.click(openButton);

            expect(onDocumentClick).toHaveBeenCalledWith(document);
            expect(
                screen.getByRole("button", {
                    name: `Remove agreement.${extension}`,
                }),
            ).toBeInTheDocument();
        },
    );

    it("submits the attached document's current version", async () => {
        const ref = createRef<ChatInputHandle>();
        const onSubmit = vi.fn();
        const user = userEvent.setup();
        const document = {
            id: "document-1",
            filename: "agreement.docx",
            file_type: "docx",
            current_version_id: "version-4",
            active_version_number: 4,
        } as Document;

        render(
            <ChatInput
                ref={ref}
                onSubmit={onSubmit}
                onCancel={vi.fn()}
                isLoading={false}
            />,
        );

        act(() => ref.current?.addDoc(document));
        await user.type(screen.getByRole("combobox"), "Review this");
        await user.keyboard("{Enter}");

        expect(onSubmit).toHaveBeenCalledWith(
            expect.objectContaining({
                files: [
                    {
                        filename: "agreement.docx",
                        document_id: "document-1",
                        version_id: "version-4",
                        version_number: 4,
                    },
                ],
            }),
        );
    });

    it("attaches the selected skill without submitting", async () => {
        const onSubmit = vi.fn();
        const user = userEvent.setup();
        render(
            <ChatInput
                onSubmit={onSubmit}
                onCancel={vi.fn()}
                isLoading={false}
            />,
        );

        const input = screen.getByRole("combobox");
        await user.type(input, "/cont");
        await screen.findByRole("option", {
            name: "/contract-intake Contract Intake",
        });
        await user.keyboard("{Enter}");

        expect(onSubmit).not.toHaveBeenCalled();
        expect(input).toHaveValue("");
        expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
        expect(screen.getByText("Contract Intake")).toBeInTheDocument();

        await user.type(input, "Review this agreement");
        await user.keyboard("{Enter}");

        await waitFor(() =>
            expect(onSubmit).toHaveBeenCalledWith(
                expect.objectContaining({
                    role: "user",
                    content: "Review this agreement",
                    skill: {
                        id: "skill-1",
                        title: "Contract Intake",
                    },
                }),
            ),
        );
    });

    it("offers a command typed mid-message and keeps the rest of the draft", async () => {
        const onSubmit = vi.fn();
        const user = userEvent.setup();
        render(
            <ChatInput
                onSubmit={onSubmit}
                onCancel={vi.fn()}
                isLoading={false}
            />,
        );

        const input = screen.getByRole("combobox");
        await user.type(input, "review this using /cont");
        await screen.findByRole("option", {
            name: "/contract-intake Contract Intake",
        });
        await user.keyboard("{Enter}");

        expect(onSubmit).not.toHaveBeenCalled();
        // The command goes; everything typed before it stays.
        expect(input).toHaveValue("review this using ");
        expect(screen.getByText("Contract Intake")).toBeInTheDocument();
    });

    it("replaces an existing draft with an explicitly supplied skill prompt", async () => {
        const ref = createRef<ChatInputHandle>();
        const user = userEvent.setup();
        render(
            <ChatInput
                ref={ref}
                onSubmit={vi.fn()}
                onCancel={vi.fn()}
                isLoading={false}
            />,
        );

        const input = screen.getByRole("combobox");
        await user.type(input, "Existing draft");

        act(() => {
            ref.current?.startSkill(
                { id: "skill-1", title: "Contract Intake" },
                "Quick Action prompt",
            );
        });

        expect(input).toHaveValue("Quick Action prompt");

        await user.clear(input);
        await user.type(input, "Another existing draft");

        act(() => {
            ref.current?.startSkillDocumentSelection(
                { id: "skill-1", title: "Contract Intake" },
                "Document Quick Action prompt",
            );
        });

        expect(input).toHaveValue("Document Quick Action prompt");
    });

    it("treats slash as ordinary input when skill titles cannot form commands", async () => {
        let resolveSkills!: (skills: Skill[]) => void;
        vi.mocked(listSkills).mockReturnValue(
            new Promise((resolve) => {
                resolveSkills = resolve;
            }),
        );
        const skillsWithoutCommands = [
            {
                ...skill,
                metadata: {
                    ...skill.metadata,
                    name: null,
                    title: "---",
                },
            } as Skill,
        ];
        const onSubmit = vi.fn();
        const user = userEvent.setup();
        render(
            <ChatInput
                onSubmit={onSubmit}
                onCancel={vi.fn()}
                isLoading={false}
            />,
        );

        const input = screen.getByRole("combobox");
        await user.type(input, "/");

        expect(input).toHaveValue("/");
        expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
        expect(screen.queryByRole("status")).not.toBeInTheDocument();

        await act(async () => {
            resolveSkills(skillsWithoutCommands);
        });

        expect(input).toHaveValue("/");
        expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
        expect(screen.queryByRole("status")).not.toBeInTheDocument();

        await user.keyboard("{Enter}");

        await waitFor(() =>
            expect(onSubmit).toHaveBeenCalledWith(
                expect.objectContaining({
                    role: "user",
                    content: "/",
                    skill: undefined,
                }),
            ),
        );
    });
});


describe("composer workspace identity", () => {
    it.each(["workspace", "account"])("clears draft, excerpt, attachments and skill on a %s switch", async boundary => {
        scope.accountId = "u1"; scope.workspace = "firm-a";
        vi.stubGlobal("ResizeObserver", ResizeObserverMock);
        const user = userEvent.setup();
        const ref = createRef<ChatInputHandle>();
        const props = { onSubmit: vi.fn(), onCancel: vi.fn(), isLoading: false };
        const view = render(<ChatInput ref={ref} {...props} />);
        act(() => {
            ref.current?.startSkill({ id: "wf-a", title: "Private skill" }, "Confidential draft");
            ref.current?.addExcerpt({ text: "Private excerpt" });
            ref.current?.addDoc({ id: "doc-a", filename: "private.pdf", file_type: "pdf" } as Document);
        });
        expect(screen.getByRole("combobox")).toHaveValue("Confidential draft");
        expect(screen.getByText("Private skill")).toBeInTheDocument();
        if (boundary === "workspace") scope.workspace = "firm-b";
        else scope.accountId = "u2";
        view.rerender(<ChatInput ref={ref} {...props} />);
        expect(screen.getByRole("combobox")).toHaveValue("");
        expect(screen.queryByText("Private skill")).toBeNull();
        expect(screen.queryByText("Excerpt")).toBeNull();
        expect(screen.queryByRole("button", { name: "Open private.pdf" })).toBeNull();
        await user.type(screen.getByRole("combobox"), "New question{Enter}");
        expect(JSON.stringify(props.onSubmit.mock.calls)).not.toContain("Private");
        expect(JSON.stringify(props.onSubmit.mock.calls)).not.toContain("doc-a");
    });

    it("ignores a slash-menu response from the previous workspace", async () => {
        scope.accountId = "u1"; scope.workspace = "firm-a";
        vi.stubGlobal("ResizeObserver", ResizeObserverMock);
        let resolveA!: (value: Skill[]) => void;
        vi.mocked(listSkills).mockImplementation((_type, workspace) => workspace === "firm-a" ? new Promise(resolve => { resolveA = resolve; }) : Promise.resolve([]));
        const user = userEvent.setup();
        const props = { onSubmit: vi.fn(), onCancel: vi.fn(), isLoading: false };
        const view = render(<ChatInput {...props} />);
        await user.type(screen.getByRole("combobox"), "/cont");
        await waitFor(() => expect(listSkills).toHaveBeenCalledWith("assistant", "firm-a"));
        scope.workspace = "firm-b";
        view.rerender(<ChatInput {...props} />);
        await act(async () => resolveA([skill]));
        await user.type(screen.getByRole("combobox"), "/cont");
        await waitFor(() => expect(listSkills).toHaveBeenCalledWith("assistant", "firm-b"));
        expect(screen.queryByText("Contract Intake")).toBeNull();
    });
});
