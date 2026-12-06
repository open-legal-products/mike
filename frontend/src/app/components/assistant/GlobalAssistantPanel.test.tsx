import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Chat, Message } from "@/app/components/shared/types";
import {
    AssistantPanelProvider,
    useAssistantPanel,
} from "@/app/contexts/AssistantPanelContext";
import { loadAssistantChat } from "@/app/lib/assistantTurns";
import { notifyError } from "@/app/lib/userFacingError";
import { GlobalAssistantPanel } from "./GlobalAssistantPanel";

const router = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));
vi.mock("@/app/hooks/useWorkspaceIdentity", () => ({
    useWorkspaceIdentity: () => "user-1:personal",
}));

const history = vi.hoisted(() => ({
    chats: [] as unknown[] | null,
    currentChatId: null as string | null,
    renameChat: vi.fn(),
    deleteChat: vi.fn(),
}));
vi.mock("@/app/contexts/ChatHistoryContext", () => ({
    useChatHistoryContext: () => history,
}));

const chatHook = vi.hoisted(() => ({
    options: null as null | {
        chatId?: string;
        onChatCreated?: (id: string) => void;
        tracksCurrentChat?: boolean;
    },
    isResponseLoading: false,
    handleChat: vi.fn(),
    cancel: vi.fn(),
    detach: vi.fn(),
    resetChat: vi.fn(),
}));
vi.mock("@/app/hooks/useAssistantChat", async () => {
    const { useState } = await import("react");
    return {
        useAssistantChat: (options: typeof chatHook.options) => {
            chatHook.options = options;
            const [messages, setMessages] = useState<Message[]>([]);
            return {
                messages,
                setMessages,
                rejectedApiKey: null,
                dismissInvalidApiKey: vi.fn(),
                isResponseLoading: chatHook.isResponseLoading,
                handleChat: chatHook.handleChat,
                cancel: chatHook.cancel,
                detach: chatHook.detach,
                resetChat: chatHook.resetChat,
            };
        },
    };
});
vi.mock("@/app/lib/assistantTurns", () => ({ loadAssistantChat: vi.fn() }));
vi.mock("@/app/lib/userFacingError", () => ({ notifyError: vi.fn() }));
vi.mock("@/app/components/popups/ApiKeyMissingPopup", () => ({
    ApiKeyMissingPopup: () => null,
}));
vi.mock("./ChatInputPrompt", () => ({
    ChatInputPrompt: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("./ChatInput", () => ({
    ChatInput: ({
        onSubmit,
        canSend,
        chatLoading,
        hideAddDocButton,
        hideWorkflowButton,
        enableGlobalFileDrop,
    }: {
        onSubmit: (message: Message) => void;
        canSend: boolean | null;
        chatLoading: boolean;
        hideAddDocButton?: boolean;
        hideWorkflowButton?: boolean;
        enableGlobalFileDrop?: boolean;
    }) => (
        <button
            type="button"
            disabled={canSend !== true || chatLoading}
            data-compact={String(
                !!hideAddDocButton &&
                    !!hideWorkflowButton &&
                    enableGlobalFileDrop === false,
            )}
            onClick={() => onSubmit({ role: "user", content: "List projects" })}
        >
            Send test message
        </button>
    ),
}));
vi.mock("./UserMessage", () => ({
    UserMessage: ({ content }: { content: string }) => <p>{content}</p>,
}));
vi.mock("./AssistantMessage", () => ({
    AssistantMessage: ({
        events,
        onOpenDocument,
    }: {
        events?: { type: string; text?: string }[];
        onOpenDocument?: (target: { documentId: string }) => void;
    }) => (
        <div>
            {events?.map((event, index) => (
                <p key={index}>{event.text ?? event.type}</p>
            ))}
            <button
                type="button"
                onClick={() => onOpenDocument?.({ documentId: "doc-1" })}
            >
                Open cited document
            </button>
        </div>
    ),
}));

const savedChat = {
    id: "chat-1",
    title: "Project housekeeping",
    user_id: "user-1",
    project_id: null,
    model: "test-model",
    created_at: "2026-12-01T10:00:00Z",
    access_role: "owner",
} as unknown as Chat;

const savedMessages: Message[] = [
    { role: "user", content: "Create a project called Zenith" },
    {
        role: "assistant",
        content: "",
        events: [{ type: "content", text: "Created Zenith." }],
    } as Message,
];

function Harness({ chat }: { chat?: string }) {
    const panel = useAssistantPanel();
    return (
        <>
            {panel.open ? <GlobalAssistantPanel /> : <p>Panel closed</p>}
            <output data-testid="chat-id">{panel.chatId}</output>
            <output data-testid="width">{panel.width}</output>
            {chat && (
                <button type="button" onClick={() => panel.openChat(chat)}>
                    Show saved chat
                </button>
            )}
        </>
    );
}

function renderPanel(props: { chat?: string } = {}) {
    return render(
        <AssistantPanelProvider>
            <Harness {...props} />
        </AssistantPanelProvider>,
    );
}

async function showSavedChat(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: "Show saved chat" }));
}

beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    localStorage.setItem("assistantPanelOpen", "true");
    Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 1440,
    });
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            disconnect() {}
        },
    );
    // jsdom has no layout: the thread's scroll positioning is a no-op here.
    Element.prototype.scrollTo = vi.fn() as typeof Element.prototype.scrollTo;
    history.chats = [savedChat];
    history.currentChatId = null;
    history.renameChat.mockResolvedValue(undefined);
    history.deleteChat.mockResolvedValue(undefined);
    chatHook.options = null;
    chatHook.isResponseLoading = false;
    vi.mocked(loadAssistantChat).mockResolvedValue({
        chat: savedChat,
        messages: savedMessages,
    } as Awaited<ReturnType<typeof loadAssistantChat>>);
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("GlobalAssistantPanel", () => {
    it("opens on a new chat that can be written to", async () => {
        const user = userEvent.setup();
        renderPanel();

        expect(
            screen.getByRole("complementary", { name: "Assistant" }),
        ).toBeInTheDocument();
        expect(
            screen.getByText("Ask Mike"),
        ).toBeInTheDocument();
        expect(loadAssistantChat).not.toHaveBeenCalled();
        // The page's own chat is what the sidebar marks as current.
        expect(chatHook.options).toMatchObject({
            chatId: undefined,
            tracksCurrentChat: false,
        });

        const send = screen.getByRole("button", { name: "Send test message" });
        // A narrow sheet: no document picker, no workflows, no page-wide drop.
        expect(send).toHaveAttribute("data-compact", "true");
        await user.click(send);

        expect(chatHook.handleChat).toHaveBeenCalledWith({
            role: "user",
            content: "List projects",
        });
    });

    it("shows a saved chat once it has loaded", async () => {
        let resolve!: (
            value: Awaited<ReturnType<typeof loadAssistantChat>>,
        ) => void;
        vi.mocked(loadAssistantChat).mockReturnValue(
            new Promise((done) => {
                resolve = done;
            }),
        );
        const user = userEvent.setup();
        renderPanel({ chat: "chat-1" });
        await showSavedChat(user);

        expect(
            screen.getByRole("status", { name: "Loading chat" }),
        ).toBeInTheDocument();
        // Who may write to it is not known yet.
        expect(
            screen.getByRole("button", { name: "Send test message" }),
        ).toBeDisabled();

        await act(async () =>
            resolve({ chat: savedChat, messages: savedMessages } as Awaited<
                ReturnType<typeof loadAssistantChat>
            >),
        );

        expect(screen.getByText("Created Zenith.")).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "Project housekeeping" }),
        ).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "Send test message" }),
        ).toBeEnabled();
        expect(
            screen.queryByRole("status", { name: "Loading chat" }),
        ).not.toBeInTheDocument();
    });

    it("lets a viewer read a shared chat but not write to, rename or delete it", async () => {
        vi.mocked(loadAssistantChat).mockResolvedValue({
            chat: { ...savedChat, access_role: "viewer" },
            messages: savedMessages,
        } as Awaited<ReturnType<typeof loadAssistantChat>>);
        const user = userEvent.setup();
        renderPanel({ chat: "chat-1" });
        await showSavedChat(user);

        expect(await screen.findByText("Created Zenith.")).toBeInTheDocument();
        expect(
            screen.getByRole("button", { name: "Send test message" }),
        ).toBeDisabled();

        await user.click(screen.getByRole("button", { name: "Actions" }));
        expect(
            screen.getByRole("menuitem", { name: "Open in Assistant" }),
        ).toBeInTheDocument();
        expect(
            screen.queryByRole("menuitem", { name: "Rename" }),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByRole("menuitem", { name: "Delete" }),
        ).not.toBeInTheDocument();
    });

    it("gives way to a new chat when the chosen one cannot be loaded", async () => {
        const failure = new Error("gone");
        vi.mocked(loadAssistantChat).mockRejectedValue(failure);
        const user = userEvent.setup();
        renderPanel({ chat: "chat-1" });
        await showSavedChat(user);

        await waitFor(() =>
            expect(notifyError).toHaveBeenCalledWith(
                failure,
                expect.objectContaining({ action: "open this chat" }),
            ),
        );
        expect(screen.getByTestId("chat-id")).toHaveTextContent("");
        expect(
            await screen.findByText("Ask Mike"),
        ).toBeInTheDocument();
        // The page beside the panel is left where it was.
        expect(router.push).not.toHaveBeenCalled();
    });

    it("keeps the first answer on screen when its chat is created", async () => {
        renderPanel();

        act(() => chatHook.options?.onChatCreated?.("chat-new"));

        expect(screen.getByTestId("chat-id")).toHaveTextContent("chat-new");
        expect(chatHook.options?.chatId).toBe("chat-new");
        // Its messages are the ones already streaming here.
        expect(loadAssistantChat).not.toHaveBeenCalled();
        expect(
            screen.getByRole("button", { name: "Send test message" }),
        ).toBeEnabled();
    });

    it("carries the chat to its full page and steps aside", async () => {
        const user = userEvent.setup();
        renderPanel({ chat: "chat-1" });
        await showSavedChat(user);
        await screen.findByText("Created Zenith.");

        await user.click(screen.getByRole("button", { name: "Actions" }));
        await user.click(
            screen.getByRole("menuitem", { name: "Open in Assistant" }),
        );

        // Not Stop: an answer in flight finishes on the page.
        expect(chatHook.detach).toHaveBeenCalled();
        expect(chatHook.cancel).not.toHaveBeenCalled();
        expect(router.push).toHaveBeenCalledWith("/assistant/chat/chat-1");
        expect(screen.getByText("Panel closed")).toBeInTheDocument();
        expect(screen.getByTestId("chat-id")).toHaveTextContent("");
    });

    it("opens what needs the full page, such as a cited document, there", async () => {
        const user = userEvent.setup();
        renderPanel({ chat: "chat-1" });
        await showSavedChat(user);
        await screen.findByText("Created Zenith.");

        await user.click(
            screen.getByRole("button", { name: "Open cited document" }),
        );

        expect(router.push).toHaveBeenCalledWith("/assistant/chat/chat-1");
    });

    it("renames the chat, and puts the title back if that fails", async () => {
        const user = userEvent.setup();
        renderPanel({ chat: "chat-1" });
        await showSavedChat(user);
        await screen.findByText("Created Zenith.");

        await user.click(screen.getByRole("button", { name: "Actions" }));
        await user.click(screen.getByRole("menuitem", { name: "Rename" }));
        const input = await screen.findByRole("textbox", { name: "Chat title" });
        await user.clear(input);
        await user.type(input, "Zenith set-up{Enter}");

        expect(history.renameChat).toHaveBeenCalledWith(
            "chat-1",
            "Zenith set-up",
        );
        expect(
            await screen.findByRole("button", { name: "Zenith set-up" }),
        ).toBeInTheDocument();

        const failure = new Error("refused");
        history.renameChat.mockRejectedValueOnce(failure);
        await user.click(screen.getByRole("button", { name: "Actions" }));
        await user.click(screen.getByRole("menuitem", { name: "Rename" }));
        const again = await screen.findByRole("textbox", { name: "Chat title" });
        await user.clear(again);
        await user.type(again, "Another title{Enter}");

        await waitFor(() =>
            expect(notifyError).toHaveBeenCalledWith(
                failure,
                expect.objectContaining({ action: "rename this chat" }),
            ),
        );
        expect(
            await screen.findByRole("button", { name: "Zenith set-up" }),
        ).toBeInTheDocument();
    });

    it("deletes the chat and starts a new one", async () => {
        const user = userEvent.setup();
        renderPanel({ chat: "chat-1" });
        await showSavedChat(user);
        await screen.findByText("Created Zenith.");

        await user.click(screen.getByRole("button", { name: "Actions" }));
        await user.click(screen.getByRole("menuitem", { name: "Delete" }));

        await waitFor(() =>
            expect(history.deleteChat).toHaveBeenCalledWith("chat-1"),
        );
        await waitFor(() =>
            expect(screen.getByTestId("chat-id")).toHaveTextContent(""),
        );
        expect(chatHook.resetChat).toHaveBeenCalled();
        expect(
            await screen.findByText("Ask Mike"),
        ).toBeInTheDocument();
    });

    it("says so when the chat could not be deleted, and keeps it", async () => {
        const failure = new Error("refused");
        history.deleteChat.mockRejectedValue(failure);
        const user = userEvent.setup();
        renderPanel({ chat: "chat-1" });
        await showSavedChat(user);
        await screen.findByText("Created Zenith.");

        await user.click(screen.getByRole("button", { name: "Actions" }));
        await user.click(screen.getByRole("menuitem", { name: "Delete" }));

        await waitFor(() =>
            expect(notifyError).toHaveBeenCalledWith(
                failure,
                expect.objectContaining({ action: "delete this chat" }),
            ),
        );
        expect(screen.getByTestId("chat-id")).toHaveTextContent("chat-1");
        expect(screen.getByText("Created Zenith.")).toBeInTheDocument();
    });

    it("lists the workspace's own chats, without the one on the page", async () => {
        history.chats = [
            savedChat,
            { ...savedChat, id: "chat-2", title: "On the page" },
            {
                ...savedChat,
                id: "chat-3",
                title: "A project's chat",
                project_id: "project-1",
            },
        ];
        history.currentChatId = "chat-2";
        const user = userEvent.setup();
        renderPanel();

        await user.click(screen.getByRole("button", { name: "New Chat" }));

        expect(
            await screen.findByRole("menuitem", { name: /Project housekeeping/ }),
        ).toBeInTheDocument();
        expect(
            screen.queryByRole("menuitem", { name: /On the page/ }),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByRole("menuitem", { name: /A project's chat/ }),
        ).not.toBeInTheDocument();

        await user.click(
            screen.getByRole("menuitem", { name: /Project housekeeping/ }),
        );

        // Leaving a thread is not Stop.
        expect(chatHook.detach).toHaveBeenCalled();
        expect(screen.getByTestId("chat-id")).toHaveTextContent("chat-1");
    });

    it("closes from its header and stays closed", async () => {
        const user = userEvent.setup();
        renderPanel();

        await user.click(
            screen.getByRole("button", { name: "Close chat panel" }),
        );

        expect(screen.getByText("Panel closed")).toBeInTheDocument();
        expect(localStorage.getItem("assistantPanelOpen")).toBe("false");
    });

    it("resizes from the keyboard by its left edge", async () => {
        const user = userEvent.setup();
        renderPanel();

        const handle = screen.getByRole("separator", {
            name: "Resize assistant panel",
        });
        expect(handle).toHaveAttribute("aria-orientation", "vertical");
        expect(handle).toHaveAttribute("aria-valuenow", "380");
        expect(handle).toHaveAttribute("aria-valuemin", "320");
        expect(handle).toHaveAttribute("aria-valuemax", "720");

        handle.focus();
        await user.keyboard("{ArrowLeft}");
        expect(screen.getByTestId("width")).toHaveTextContent("404");

        await user.keyboard("{ArrowRight}{ArrowRight}");
        expect(screen.getByTestId("width")).toHaveTextContent("356");
        expect(localStorage.getItem("assistantPanelWidth")).toBe("356");
    });

    it("is the sidebar's sheet: float glass, rounded, with the window's margins", () => {
        renderPanel();

        const panel = screen.getByRole("complementary", { name: "Assistant" });
        expect(panel).toHaveClass(
            "liquid-glass-float",
            "rounded-2xl",
            "my-3",
            "mr-3",
            "flex-none",
        );
        // Docked beside the page from lg; floating over it below.
        expect(panel).toHaveClass("absolute", "lg:relative");
        expect(panel.style.getPropertyValue("--assistant-panel-width")).toBe(
            "380px",
        );
    });
});
