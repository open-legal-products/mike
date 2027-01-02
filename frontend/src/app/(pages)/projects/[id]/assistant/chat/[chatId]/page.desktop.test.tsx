import { Suspense, useEffect, type ReactNode } from "react";
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
    AssistantEvent,
    Citation,
    Document,
    Message,
} from "@/app/components/shared/types";
import { getProject, listDocumentVersions } from "@/app/lib/mikeApi";
import { clearToasts } from "@mike/ui";
import type { DocxCloseGuard } from "@/app/components/shared/views/DocxRenderer.types";

// The desktop app (frontend/desktopBuild.ts): the project is a folder on
// this computer. Its explorer follows the folder, and Delete moves a
// document's file to the Trash. The mocks below are page.test.tsx's.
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

const state = vi.hoisted(() => ({
    attachmentFilename: "Budget.xlsx",
    replace: vi.fn(),
    push: vi.fn(),
    getChat: vi.fn(),
    getDocument: vi.fn(),
    deleteDocument: vi.fn(),
    discardDraft: vi.fn(),
    uploadProjectDocuments: vi.fn(),
    moveDocumentToFolder: vi.fn(),
    loadChats: vi.fn().mockResolvedValue(undefined),
    setCurrentChatId: vi.fn(),
    setNewChatMessages: vi.fn(),
    streamProjectChat: vi.fn(),
    projectChats: [] as Array<{
        id: string;
        project_id: string;
        title: string;
        created_at: string;
        updated_at?: string;
    }>,
    chats: [] as Array<{
        id: string;
        project_id: string;
        title: string;
        created_at: string;
        updated_at?: string;
    }>,
}));
vi.mock("next/navigation", () => ({
    useRouter: () => ({ replace: state.replace, push: state.push }),
    usePathname: () => window.location.pathname,
}));
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    getProject: vi.fn().mockResolvedValue({
        id: "p1",
        name: "Matter",
        access_role: "owner",
        documents: [{ id: "doc1", filename: "Draft.docx" }],
        folders: [],
    }),
    listDocumentVersions: vi.fn().mockResolvedValue({
        current_version_id: "v1",
        versions: [{ id: "v1", version_number: 1, filename: "Draft.docx" }],
    }),
    getChat: state.getChat,
    getDocument: state.getDocument,
    deleteDocument: state.deleteDocument,
    uploadProjectDocuments: state.uploadProjectDocuments,
    moveDocumentToFolder: state.moveDocumentToFolder,
    listProjectChats: vi
        .fn()
        .mockImplementation(async () => state.projectChats),
    streamProjectChat: state.streamProjectChat,
}));
vi.mock("@/app/contexts/ChatHistoryContext", () => ({
    useChatHistoryContext: () => ({
        setSideChatId: () => {},
        setCurrentChatId: state.setCurrentChatId,
        setNewChatMessages: state.setNewChatMessages,
        newChatMessages: null,
        chats: state.chats,
        renameChat: vi.fn(),
        replaceChatId: vi.fn(),
        loadChats: state.loadChats,
        saveChat: vi.fn(),
        updateChatTitle: vi.fn(),
    }),
}));
vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ user: { id: "u1" }, authLoading: false }),
}));
vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: () => ({ profile: { displayName: "User" } }),
}));
vi.mock("@/app/contexts/SidebarContext", () => ({
    useSidebar: () => ({ setSidebarOpen: vi.fn() }),
}));
vi.mock("@/app/hooks/useAssistantMessageLayout", () => ({
    useAssistantMessageLayout: () => ({
        minHeight: "100px",
        scrollLatestUserToTop: vi.fn(),
    }),
}));
vi.mock("@/app/components/projects/ProjectExplorer", () => ({
    ProjectExplorer: ({
        documents,
        onDocClick,
        onDeleteDoc,
    }: {
        documents: Document[];
        onDocClick: (doc: Document) => void;
        onDeleteDoc?: (id: string) => void;
    }) => (
        <>
            <button
                data-folder={documents[0]?.folder_id ?? "root"}
                onClick={() => onDocClick(documents[0])}
            >
                Open draft
            </button>
            {documents.map((document) => (
                <button key={document.id} onClick={() => onDeleteDoc?.(document.id)}>
                    Delete {document.filename} from the list
                </button>
            ))}
        </>
    ),
}));
vi.mock("@/app/components/assistant/ChatInput", () => ({
    ChatInput: ({
        onSubmit,
        canSend,
        chatLoading,
        chatKey,
        isLoading,
        chatModel,
        chatReasoningLevel,
        onDocumentClick,
    }: {
        onSubmit: (message: Message) => void;
        canSend: boolean;
        chatLoading?: boolean;
        chatKey: string;
        isLoading: boolean;
        chatModel?: string | null;
        chatReasoningLevel?: Message["reasoning"] | null;
        onDocumentClick: (document: Document) => void;
    }) => (
        <>
            <button
                onClick={() =>
                    onDocumentClick({
                        id: "excel-attachment",
                        filename: state.attachmentFilename,
                        file_type: "xlsx",
                    } as Document)
                }
            >
                Open attached Excel
            </button>
            <button
                disabled={!canSend || !!chatLoading || isLoading}
                onClick={() =>
                    onSubmit({
                        role: "user",
                        content: "First question",
                        model: "gpt-5.6-sol",
                        reasoning: "xhigh",
                    })
                }
                data-can-send={String(canSend)}
                data-chat-loading={String(!!chatLoading)}
                data-chat-key={chatKey}
                data-chat-model={chatModel}
                data-chat-reasoning={chatReasoningLevel}
            >
                Send question
            </button>
        </>
    ),
}));
vi.mock("@/app/components/assistant/ChatInputPrompt", () => ({
    ChatInputPrompt: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/app/components/assistant/UserMessage", () => ({
    UserMessage: ({ content }: { content: string }) => <p>{content}</p>,
}));
vi.mock("@/app/components/assistant/AssistantMessage", () => ({
    AssistantMessage: ({
        events,
        citations,
        activeCitation,
        onCitationClick,
    }: {
        events: AssistantEvent[];
        citations?: Citation[];
        activeCitation?: Citation | null;
        onCitationClick?: (citation: Citation) => void;
    }) => (
        <div>
            {events
                ?.map((event) => ("text" in event ? event.text : ""))
                .join("")}
            {citations?.[0] && (
                <button
                    type="button"
                    data-active={String(activeCitation === citations[0])}
                    onClick={() => onCitationClick?.(citations[0])}
                >
                    Citation pill {citations[0].ref}
                </button>
            )}
        </div>
    ),
}));
vi.mock("@/app/components/shared/views/DocxView", () => ({
    DocxView: ({ quotes, onCloseGuardReady }: { quotes?: { quote: string }[]; onCloseGuardReady?: (guard: DocxCloseGuard | null) => void }) => {
        useEffect(() => {
            onCloseGuardReady?.({ hasUnsavedChanges: () => false, prepareClose: async () => true, discard: state.discardDraft });
            return () => onCloseGuardReady?.(null);
        }, [onCloseGuardReady]);
        return <div data-testid="draft-viewer" data-quotes={JSON.stringify(quotes ?? [])}>Draft viewer</div>;
    },
}));
vi.mock("@/app/components/shared/views/PdfView", () => ({
    PdfView: () => null,
}));
vi.mock("@/app/components/shared/views/SpreadsheetView", () => ({
    SpreadsheetView: ({ documentId }: { documentId: string }) => (
        <div data-testid="excel-viewer" data-document-id={documentId} />
    ),
}));
vi.mock("@/app/components/modals/AddDocumentsModal", () => ({
    AddDocumentsModal: () => null,
}));
vi.mock("@/app/components/modals/ProjectPickerModal", () => ({
    ProjectPickerModal: () => null,
}));
vi.mock("@/app/components/projects/ProjectMemoryModal", () => ({
    ProjectMemoryModal: () => null,
}));
vi.mock("@/app/components/projects/ProjectWorkspaceTips", () => ({
    ProjectWorkspaceTips: () => null,
}));

import ProjectAssistantChatPage from "./page";

beforeEach(() => {
    vi.clearAllMocks();
    clearToasts();
    watch.scope = undefined;
    state.getDocument.mockReset();
    state.deleteDocument.mockReset().mockResolvedValue(undefined);
    state.uploadProjectDocuments.mockReset();
    state.chats = [];
    state.projectChats = [];
    state.loadChats.mockResolvedValue(undefined);
    window.history.replaceState(null, "", "/projects/p1/assistant/chat");
});

async function renderWorkspace() {
    const params = Promise.resolve({ id: "p1" });
    await act(async () => {
        render(
            <Suspense fallback="Loading">
                <ProjectAssistantChatPage params={params} />
            </Suspense>,
        );
    });
    await waitFor(() =>
        expect(screen.getByRole("button", { name: "Send question" })).toBeEnabled(),
    );
}

describe("the project's chat page in the desktop app", () => {
    it("reloads the project when its folder changes on disk, keeping the page as it is", async () => {
        await renderWorkspace();
        expect(watch.scope).toEqual({ project: "p1" });
        const loads = vi.mocked(getProject).mock.calls.length;

        await act(async () => watch.changed());

        expect(getProject).toHaveBeenCalledTimes(loads + 1);
        expect(getProject).toHaveBeenLastCalledWith("p1");
        // Nothing was replaced by a loading state while it asked again.
        expect(screen.getByRole("button", { name: "Open draft" })).toBeVisible();
        expect(screen.getByRole("button", { name: "Send question" })).toBeEnabled();
    });

    it("says nothing when that reload fails", async () => {
        await renderWorkspace();
        vi.mocked(getProject).mockRejectedValueOnce(new Error("offline"));
        await act(async () => watch.changed());
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByRole("button", { name: "Open draft" })).toBeVisible();
    });

    it("asks before moving a document to the Trash, by name", async () => {
        state.getDocument.mockResolvedValue({
            id: "doc1",
            filename: "Draft.docx",
            can_edit: true,
            can_delete: true,
        });
        await renderWorkspace();
        fireEvent.click(screen.getByRole("button", { name: "Open draft" }));
        await act(async () => {});
        fireEvent.contextMenu(screen.getByRole("tab", { name: /Draft.docx/ }));
        fireEvent.click(await screen.findByRole("menuitem", { name: "Delete file" }));

        const dialog = await screen.findByRole("dialog", {
            name: "Move Draft.docx to the Trash?",
        });
        expect(within(dialog).queryByText(/cannot be undone/)).toBeNull();
        // It has only the one version, so there is nothing more to say.
        expect(within(dialog).queryByText(/other versions/)).toBeNull();
        expect(state.deleteDocument).not.toHaveBeenCalled();
        fireEvent.click(within(dialog).getByRole("button", { name: "Move to Trash" }));
        await waitFor(() => expect(state.deleteDocument).toHaveBeenCalledWith("doc1"));
    });

    // A template attached to a chat is not a file in any folder. Deleting it
    // moves nothing to the Trash, so the question must not promise one.
    it.each([
        [
            "a template, which has no file in a folder",
            () =>
                state.getDocument.mockResolvedValue({
                    id: "excel-attachment",
                    filename: "Budget.xlsx",
                    project_id: null,
                    library_kind: "template",
                    can_edit: true,
                    can_delete: true,
                }),
        ],
        [
            "a document it could not look up",
            () => state.getDocument.mockRejectedValue(new Error("offline")),
        ],
    ])("says that deleting cannot be undone for %s", async (_, arrange) => {
        // What the open tab asks, to know that Delete may be offered at all.
        state.getDocument.mockResolvedValue({
            id: "excel-attachment",
            filename: "Budget.xlsx",
            can_edit: true,
            can_delete: true,
        });
        await renderWorkspace();
        fireEvent.click(screen.getByRole("button", { name: "Open attached Excel" }));
        await act(async () => {});
        fireEvent.contextMenu(screen.getByRole("tab", { name: /Budget.xlsx/ }));
        const item = await screen.findByRole("menuitem", { name: "Delete file" });
        arrange();
        fireEvent.click(item);

        const dialog = await screen.findByRole("dialog", { name: "Delete file?" });
        expect(within(dialog).getByText(/This cannot be undone\./)).toBeVisible();
        expect(within(dialog).getByRole("button", { name: "Delete file" })).toBeVisible();
        expect(screen.queryByRole("dialog", { name: /to the Trash/ })).toBeNull();
    });

    it("asks before moving a file of the library to the Trash when it is opened from a chat", async () => {
        state.getDocument.mockResolvedValue({
            id: "excel-attachment",
            filename: "Budget.xlsx",
            project_id: null,
            library_kind: "file",
            can_edit: true,
            can_delete: true,
        });
        await renderWorkspace();
        fireEvent.click(screen.getByRole("button", { name: "Open attached Excel" }));
        await act(async () => {});
        fireEvent.contextMenu(screen.getByRole("tab", { name: /Budget.xlsx/ }));
        fireEvent.click(await screen.findByRole("menuitem", { name: "Delete file" }));

        const dialog = await screen.findByRole("dialog", {
            name: "Move Budget.xlsx to the Trash?",
        });
        expect(within(dialog).getByRole("button", { name: "Move to Trash" })).toBeVisible();
    });

    // The file can be put back from the Trash; the other versions Mike
    // kept of it cannot.
    it("says that other versions are deleted when the document has some", async () => {
        vi.mocked(getProject).mockResolvedValueOnce({
            id: "p1",
            name: "Matter",
            access_role: "owner",
            documents: [{ id: "doc1", filename: "Draft.docx", latest_version_number: 3 }],
            folders: [],
        } as never);
        state.getDocument.mockResolvedValue({
            id: "doc1",
            filename: "Draft.docx",
            can_edit: true,
            can_delete: true,
        });
        await renderWorkspace();
        fireEvent.click(screen.getByRole("button", { name: "Open draft" }));
        await act(async () => {});
        fireEvent.contextMenu(screen.getByRole("tab", { name: /Draft.docx/ }));
        fireEvent.click(await screen.findByRole("menuitem", { name: "Delete file" }));

        const dialog = await screen.findByRole("dialog", {
            name: "Move Draft.docx to the Trash?",
        });
        expect(within(dialog).getByText("Its other versions are deleted.")).toBeVisible();
    });

    // An edit that was not finished leaves a later version behind the one
    // in use: every version Mike holds counts, whichever is in use.
    it.each([
        [
            "a version is held beyond the one in use",
            () =>
                vi.mocked(listDocumentVersions).mockResolvedValueOnce({
                    current_version_id: "v1",
                    versions: [{ id: "v1" }, { id: "v2" }],
                } as never),
        ],
        [
            "the versions cannot be counted",
            () => vi.mocked(listDocumentVersions).mockRejectedValueOnce(new Error("offline")),
        ],
    ])("says that other versions are deleted when %s", async (_, arrange) => {
        state.getDocument.mockResolvedValue({
            id: "doc1",
            filename: "Draft.docx",
            can_edit: true,
            can_delete: true,
        });
        await renderWorkspace();
        fireEvent.click(screen.getByRole("button", { name: "Open draft" }));
        await act(async () => {});
        fireEvent.contextMenu(screen.getByRole("tab", { name: /Draft.docx/ }));
        // Set here, after the open document has asked for its own versions.
        vi.mocked(listDocumentVersions).mockClear();
        arrange();
        fireEvent.click(await screen.findByRole("menuitem", { name: "Delete file" }));

        const dialog = await screen.findByRole("dialog", {
            name: "Move Draft.docx to the Trash?",
        });
        expect(listDocumentVersions).toHaveBeenCalledWith("doc1");
        expect(within(dialog).getByText("Its other versions are deleted.")).toBeVisible();
    });

    // The versions are looked up before the question is asked, so an
    // earlier request can answer after a later one.
    it("asks about the document asked for last, whichever lookup answers last", async () => {
        vi.mocked(getProject).mockResolvedValueOnce({
            id: "p1",
            name: "Matter",
            access_role: "owner",
            documents: [
                { id: "doc1", filename: "Draft.docx" },
                { id: "doc2", filename: "Note.docx" },
            ],
            folders: [],
        } as never);
        await renderWorkspace();
        let answerDraft: (list: unknown) => void = () => {};
        vi.mocked(listDocumentVersions).mockReturnValueOnce(
            new Promise((resolve) => {
                answerDraft = resolve;
            }) as never,
        );
        fireEvent.click(screen.getByRole("button", { name: "Delete Draft.docx from the list" }));
        fireEvent.click(screen.getByRole("button", { name: "Delete Note.docx from the list" }));
        await screen.findByRole("dialog", { name: "Move Note.docx to the Trash?" });

        await act(async () => {
            answerDraft({ current_version_id: "v1", versions: [{ id: "v1" }] });
        });

        expect(screen.getByRole("dialog", { name: "Move Note.docx to the Trash?" })).toBeVisible();
        expect(screen.queryByRole("dialog", { name: "Move Draft.docx to the Trash?" })).toBeNull();
    });

    // A reload asked for before an upload finished does not know of the
    // uploaded document, and must not take it off the list.
    it("keeps an uploaded document when a reload asked for earlier answers after it", async () => {
        const listed = {
            id: "p1",
            name: "Matter",
            access_role: "owner",
            folders: [],
        };
        const draft = { id: "doc1", filename: "Draft.docx" };
        const budget = { id: "uploaded-excel", filename: "Budget.xlsx", file_type: "xlsx", status: "ready" };
        await renderWorkspace();
        const loads = vi.mocked(getProject).mock.calls.length;
        let answerEarlier: (project: unknown) => void = () => {};
        // The reload that follows is held back too: while it is, what is on
        // the list is what the out-of-date answer left there.
        let answerLater: (project: unknown) => void = () => {};
        vi.mocked(getProject)
            .mockReturnValueOnce(
                new Promise((resolve) => {
                    answerEarlier = resolve;
                }) as never,
            )
            .mockReturnValueOnce(
                new Promise((resolve) => {
                    answerLater = resolve;
                }) as never,
            );
        state.uploadProjectDocuments.mockResolvedValueOnce([
            { status: "completed", result: budget },
        ]);
        await act(async () => watch.changed());

        fireEvent.drop(screen.getByRole("region", { name: "Document viewer" }), {
            dataTransfer: {
                types: ["Files"],
                files: [new File(["data"], "Budget.xlsx")],
                items: [],
                getData: () => "",
            },
        });
        expect(
            await screen.findByRole("button", { name: "Delete Budget.xlsx from the list" }),
        ).toBeVisible();
        // Nothing more is asked while the earlier reload is under way.
        expect(getProject).toHaveBeenCalledTimes(loads + 1);

        await act(async () => {
            answerEarlier({ ...listed, documents: [draft] });
        });

        // Its answer is out of date and is dropped; the project is asked for
        // once more, now that it has ended.
        await waitFor(() => expect(getProject).toHaveBeenCalledTimes(loads + 2));
        // That second answer has not come: the upload is on the list because
        // the first did not take it off, not because a later one put it back.
        expect(
            screen.getByRole("button", { name: "Delete Budget.xlsx from the list" }),
        ).toBeVisible();

        await act(async () => {
            answerLater({ ...listed, documents: [draft, budget] });
        });
        expect(
            screen.getByRole("button", { name: "Delete Budget.xlsx from the list" }),
        ).toBeVisible();
    });

    // A large upload reports in batches. Each one must not ask for the whole
    // project again while a reload is under way.
    it("asks for the project once after an upload that reported in many batches", async () => {
        const listed = { id: "p1", name: "Matter", access_role: "owner", folders: [] };
        const draft = { id: "doc1", filename: "Draft.docx" };
        const added = Array.from({ length: 6 }, (_, index) => ({
            id: `up${index}`,
            filename: `Added ${index}.xlsx`,
            file_type: "xlsx",
            status: "ready",
        }));
        await renderWorkspace();
        const loads = vi.mocked(getProject).mock.calls.length;
        let answerEarlier: (project: unknown) => void = () => {};
        let answerLater: (project: unknown) => void = () => {};
        vi.mocked(getProject)
            .mockReturnValueOnce(
                new Promise((resolve) => {
                    answerEarlier = resolve;
                }) as never,
            )
            .mockReturnValueOnce(
                new Promise((resolve) => {
                    answerLater = resolve;
                }) as never,
            )
            .mockResolvedValue({ ...listed, documents: [draft, ...added] } as never);
        const frame = () =>
            act(async () => {
                await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
            });
        state.uploadProjectDocuments.mockImplementationOnce(
            async (
                _projectId: string,
                files: Array<{ clientId: string }>,
                options: { onProgress: (progress: unknown) => void },
            ) => {
                // One file a frame: as many batches as files.
                for (const [index, file] of files.entries()) {
                    options.onProgress({
                        clientId: file.clientId,
                        status: "completed",
                        result: added[index],
                    });
                    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
                }
                return added.map((result) => ({ status: "completed", result }));
            },
        );
        await act(async () => watch.changed());
        expect(getProject).toHaveBeenCalledTimes(loads + 1);

        fireEvent.drop(screen.getByRole("region", { name: "Document viewer" }), {
            dataTransfer: {
                types: ["Files"],
                files: added.map((document) => new File(["data"], document.filename)),
                items: [],
                getData: () => "",
            },
        });
        expect(
            await screen.findByRole("button", { name: "Delete Added 5.xlsx from the list" }),
        ).toBeVisible();
        await frame();
        expect(getProject).toHaveBeenCalledTimes(loads + 1);

        await act(async () => {
            answerEarlier({ ...listed, documents: [draft] });
        });
        await waitFor(() => expect(getProject).toHaveBeenCalledTimes(loads + 2));
        await frame();
        const allListed = () => {
            for (const document of added) {
                expect(
                    screen.getByRole("button", { name: `Delete ${document.filename} from the list` }),
                ).toBeVisible();
            }
        };
        // The out-of-date answer took nothing off the list: the reload that
        // follows has not answered yet, so nothing has put a row back.
        allListed();

        await act(async () => {
            answerLater({ ...listed, documents: [draft, ...added] });
        });
        await frame();
        // And no batch asked again on its own.
        expect(getProject).toHaveBeenCalledTimes(loads + 2);
        allListed();
    });

    it("offers Show in Finder for the open document, not Download", async () => {
        state.getDocument.mockResolvedValue({
            id: "doc1",
            filename: "Draft.docx",
            can_edit: true,
            can_delete: true,
        });
        await renderWorkspace();
        fireEvent.click(screen.getByRole("button", { name: "Open draft" }));
        await act(async () => {});
        fireEvent.contextMenu(screen.getByRole("tab", { name: /Draft.docx/ }));
        expect(await screen.findByRole("menuitem", { name: "Show in Finder" })).toBeVisible();
        expect(screen.queryByRole("menuitem", { name: "Download" })).toBeNull();
    });
});
