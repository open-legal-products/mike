"use client";

import {
    useCallback,
    useEffect,
    useRef,
    useState,
    type CSSProperties,
    type KeyboardEvent,
} from "react";
import { useRouter } from "next/navigation";
import { Maximize2, Pencil, Trash2 } from "lucide-react";
import { MikeIcon } from "@mike/ui";
import { AssistantMessage } from "@/app/components/assistant/AssistantMessage";
import { ChatInput } from "@/app/components/assistant/ChatInput";
import { ChatInputPrompt } from "@/app/components/assistant/ChatInputPrompt";
import { UserMessage } from "@/app/components/assistant/UserMessage";
import { ApiKeyMissingPopup } from "@/app/components/popups/ApiKeyMissingPopup";
import { ChatPanelHeader } from "@/app/components/shared/ChatPanelHeader";
import { HeaderActionsMenu } from "@/app/components/shared/HeaderActionsMenu";
import type { Message } from "@/app/components/shared/types";
import { EmptyState } from "@/app/components/ui/empty-state";
import { LIQUID_GLASS_FLOAT_CLASS } from "@/app/components/ui/liquid-surface";
import { useAssistantPanel } from "@/app/contexts/AssistantPanelContext";
import { useChatHistoryContext } from "@/app/contexts/ChatHistoryContext";
import { useAssistantChat } from "@/app/hooks/useAssistantChat";
import { useAssistantMessageLayout } from "@/app/hooks/useAssistantMessageLayout";
import {
    ASSISTANT_PANEL_KEY_STEP,
    ASSISTANT_PANEL_MIN_WIDTH,
    assistantPanelMaxWidth,
} from "@/app/lib/assistantPanelLayout";
import { loadAssistantChat } from "@/app/lib/assistantTurns";
import { getModelProvider, providerLabel } from "@/app/lib/modelAvailability";
import { findPendingAskInput } from "@/app/lib/pendingAskInput";
import { can, roleFrom } from "@/app/lib/permissions";
import { notifyError } from "@/app/lib/userFacingError";
import { cn } from "@/app/lib/utils";

/** Room the overlaid header takes above the first message. */
const MESSAGE_TOP_INSET = 64;
const HEADER_HEIGHT = 48;
/** Between the last message and the composer. */
const COMPOSER_GAP = 16;

/**
 * The assistant, beside whatever page is on screen.
 *
 * It is the general assistant in a sheet of its own: the same chats, the same
 * turns and the same tools, so it can manage the workspace from any page (see
 * docs/workspace-tools.md) while the page it sits beside shows the result. The
 * sheet is the tabular review chat's: the sidebar's float glass, the window's
 * 12px above, below and to the right, its header and composer laid over the
 * thread.
 *
 * What needs the full page (the document viewer behind a citation, an edit's
 * tracked changes) opens the same chat in the Assistant, where those live.
 */
export function GlobalAssistantPanel() {
    const router = useRouter();
    const { setOpen, width, setWidth, chatId, openChat } = useAssistantPanel();
    const {
        chats,
        currentChatId: pageChatId,
        renameChat,
        deleteChat: deleteChatInHistory,
    } = useChatHistoryContext();

    const [chatTitle, setChatTitle] = useState<string | null>(null);
    const [titleDraft, setTitleDraft] = useState<string | null>(null);
    const [chatLoaded, setChatLoaded] = useState(!chatId);
    // Unknown until the chat says who is reading it: a chat shared for
    // viewing cannot be written to, and a new chat is the reader's own.
    const [canSend, setCanSend] = useState<boolean | null>(chatId ? null : true);
    const [canRename, setCanRename] = useState(false);
    const [canDelete, setCanDelete] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [composerResetKey, setComposerResetKey] = useState(0);
    const [composerHeight, setComposerHeight] = useState(96);
    const [isResizing, setIsResizing] = useState(false);
    const [chatModel, setChatModel] = useState<string | null | undefined>(
        undefined,
    );
    const [chatReasoningLevel, setChatReasoningLevel] = useState<
        NonNullable<Message["reasoning"]> | null | undefined
    >(undefined);

    const messagesContainerRef = useRef<HTMLDivElement>(null);
    const latestUserMessageRef = useRef<HTMLDivElement>(null);
    const composerRef = useRef<HTMLDivElement>(null);
    const resizeStartRef = useRef({ x: 0, width });
    const hasInitialScrolled = useRef(false);
    // The chat the first answer here created: its messages are already on
    // screen, so opening it must not clear and reload them.
    const createdChatIdRef = useRef<string | null>(null);

    const adoptChat = useCallback(
        (id: string) => {
            createdChatIdRef.current = id;
            openChat(id);
        },
        [openChat],
    );

    const {
        messages,
        rejectedApiKey,
        dismissInvalidApiKey,
        isResponseLoading,
        handleChat,
        setMessages,
        cancel,
        detach,
        resetChat,
    } = useAssistantChat({
        chatId: chatId || undefined,
        onChatCreated: adoptChat,
        // The page's own chat, if it has one, is what the sidebar highlights.
        tracksCurrentChat: false,
    });
    const rejectedKeyProvider = rejectedApiKey?.model
        ? getModelProvider(rejectedApiKey.model)
        : null;

    const composerSpace = Math.ceil(composerHeight + COMPOSER_GAP);
    const { minHeight, scrollLatestUserToTop } = useAssistantMessageLayout({
        containerRef: messagesContainerRef,
        userMessageRef: latestUserMessageRef,
        ready: chatLoaded,
        messageCount: messages.length,
        chatKey: chatId,
        bottomPadding: composerSpace,
        headerHeight: HEADER_HEIGHT,
    });

    useEffect(() => {
        if (chatId && createdChatIdRef.current === chatId) {
            createdChatIdRef.current = null;
            const firstUserMessage = messages.find(
                (message) => message.role === "user",
            );
            setChatModel(firstUserMessage?.model ?? null);
            setChatReasoningLevel(firstUserMessage?.reasoning ?? null);
            // Whoever starts a chat owns it.
            setCanSend(true);
            setCanRename(true);
            setCanDelete(true);
            setChatLoaded(true);
            return;
        }
        let cancelled = false;
        setTitleDraft(null);
        setChatTitle(null);
        setChatModel(undefined);
        setChatReasoningLevel(undefined);
        setMessages([]);
        hasInitialScrolled.current = false;
        setCanRename(false);
        setCanDelete(false);
        if (!chatId) {
            setCanSend(true);
            setChatLoaded(true);
            return;
        }
        setChatLoaded(false);
        setCanSend(null);
        loadAssistantChat(chatId)
            .then(({ chat, messages: loaded }) => {
                if (cancelled) return;
                const role = roleFrom(chat);
                setChatTitle(chat.title);
                setChatModel(chat.model ?? null);
                setChatReasoningLevel(chat.reasoning_level ?? null);
                setCanSend(can(role, "content.edit"));
                setCanRename(can(role, "access.manage"));
                setCanDelete(can(role, "container.delete"));
                setMessages(loaded);
                setChatLoaded(true);
            })
            .catch((error: unknown) => {
                if (cancelled) return;
                // A chat that cannot be shown gives way to a new one, here:
                // the page beside the panel is not the chat's to redirect.
                notifyError(error, {
                    action: "open this chat",
                    dedupeKey: `assistant-panel-chat:${chatId}`,
                });
                openChat("");
            });
        return () => {
            cancelled = true;
        };
        // Loads on the chat changing only; the rest are stable setters.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [chatId]);

    // A title the answer's stream or another surface gave the chat.
    useEffect(() => {
        const match = chats?.find((chat) => chat.id === chatId);
        if (match?.title) setChatTitle(match.title);
    }, [chatId, chats]);

    useEffect(() => {
        const composer = composerRef.current;
        if (!composer || typeof ResizeObserver === "undefined") return;
        const measure = () =>
            setComposerHeight(composer.getBoundingClientRect().height);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(composer);
        return () => observer.disconnect();
    }, [chatLoaded, canSend]);

    useEffect(() => {
        const last = messages[messages.length - 1];
        if (last?.role === "user") return scrollLatestUserToTop();
    }, [messages, scrollLatestUserToTop]);

    useEffect(() => {
        if (!chatLoaded || hasInitialScrolled.current || messages.length === 0)
            return;
        return scrollLatestUserToTop("auto", () => {
            hasInitialScrolled.current = true;
        });
    }, [chatId, chatLoaded, messages.length, scrollLatestUserToTop]);

    useEffect(() => {
        if (chatLoaded && isResponseLoading) return scrollLatestUserToTop();
    }, [chatLoaded, isResponseLoading, scrollLatestUserToTop]);

    useEffect(() => {
        if (!isResizing) return;
        const onMove = (event: MouseEvent) =>
            setWidth(
                resizeStartRef.current.width +
                    (resizeStartRef.current.x - event.clientX),
            );
        const onUp = () => setIsResizing(false);
        document.addEventListener("mousemove", onMove);
        document.addEventListener("mouseup", onUp);
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
        return () => {
            document.removeEventListener("mousemove", onMove);
            document.removeEventListener("mouseup", onUp);
            document.body.style.cursor = "";
            document.body.style.userSelect = "";
        };
    }, [isResizing, setWidth]);

    function resizeWithKeys(event: KeyboardEvent<HTMLDivElement>) {
        // The handle is the panel's left edge: left makes the panel wider.
        if (event.key === "ArrowLeft") setWidth(width + ASSISTANT_PANEL_KEY_STEP);
        else if (event.key === "ArrowRight")
            setWidth(width - ASSISTANT_PANEL_KEY_STEP);
        else return;
        event.preventDefault();
    }

    function showChat(nextChatId: string) {
        if (nextChatId === chatId) return;
        // Leaving a thread is not Stop: the answer still finishes and is
        // saved, instead of being cut short in the chat just left.
        detach();
        openChat(nextChatId);
    }

    function startNewChat() {
        resetChat();
        openChat("");
        setComposerResetKey((current) => current + 1);
    }

    /**
     * Carries this chat to its full page and steps aside: one chat, shown
     * once. The answer keeps running; the page picks it up where it is.
     */
    function openInAssistant() {
        if (!chatId) return;
        detach();
        setOpen(false);
        openChat("");
        router.push(`/assistant/chat/${chatId}`);
    }

    async function saveTitle() {
        const next = titleDraft?.trim();
        setTitleDraft(null);
        if (!chatId || !next || next === chatTitle) return;
        const previous = chatTitle;
        setChatTitle(next);
        try {
            await renameChat(chatId, next);
        } catch (error) {
            setChatTitle((current) => (current === next ? previous : current));
            notifyError(error, {
                action: "rename this chat",
                dedupeKey: `assistant-panel-rename:${chatId}`,
            });
        }
    }

    async function deleteChat() {
        if (!chatId || deleting) return;
        setDeleting(true);
        try {
            await deleteChatInHistory(chatId);
            startNewChat();
        } catch (error) {
            notifyError(error, {
                action: "delete this chat",
                dedupeKey: `assistant-panel-delete:${chatId}`,
            });
        } finally {
            setDeleting(false);
        }
    }

    const lastUserIndex = messages.map((m) => m.role).lastIndexOf("user");
    const lastAssistantIndex = messages
        .map((m) => m.role)
        .lastIndexOf("assistant");
    // The message still waiting on the user's input or approval, if any.
    const pendingAskInputIndex =
        findPendingAskInput(messages)?.messageIndex ?? -1;
    const busy = !chatLoaded || isResponseLoading;

    return (
        <>
            <aside
                aria-label="Assistant"
                data-slot="global-assistant-panel"
                style={
                    {
                        "--assistant-panel-width": `${width}px`,
                    } as CSSProperties
                }
                className={cn(
                    // Its own sheet beside the page's: the window's 12px
                    // above, below and to the right, the sidebar's material.
                    "my-3 mr-3 flex flex-none flex-col overflow-hidden rounded-2xl",
                    "h-[calc(var(--app-viewport-height)-1.5rem)]",
                    // Below lg there is no room beside the page, so it
                    // floats over the page's right side (all of a phone's
                    // width), under the sidebar's drawer; from lg up it is
                    // part of the row.
                    "absolute right-0 z-[97] w-[min(var(--assistant-panel-width),calc(100vw-1.5rem))] max-md:w-[calc(100vw-1.5rem)]",
                    "lg:relative lg:z-auto lg:w-[var(--assistant-panel-width)]",
                    LIQUID_GLASS_FLOAT_CLASS,
                )}
            >
                <div
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="Resize assistant panel"
                    aria-valuenow={width}
                    aria-valuemin={ASSISTANT_PANEL_MIN_WIDTH}
                    aria-valuemax={
                        typeof window === "undefined"
                            ? undefined
                            : assistantPanelMaxWidth(window.innerWidth)
                    }
                    tabIndex={0}
                    onKeyDown={resizeWithKeys}
                    onMouseDown={(event) => {
                        event.preventDefault();
                        resizeStartRef.current = { x: event.clientX, width };
                        setIsResizing(true);
                    }}
                    className={cn(
                        "absolute left-0 top-0 z-20 hidden h-full w-1 cursor-col-resize transition-colors focus-visible:bg-blue-600 focus-visible:outline-none lg:block",
                        isResizing
                            ? "bg-blue-600"
                            : "bg-transparent hover:bg-blue-600/60",
                    )}
                />

                {/* Header, laid over the top of the thread. */}
                <div className="absolute inset-x-0 top-0 z-10">
                    <ChatPanelHeader
                        chats={(chats ?? []).filter((chat) => !chat.project_id)}
                        currentChatId={chatId}
                        currentTitle={chatTitle}
                        // The chat on the page itself is already on screen.
                        hiddenChatId={pageChatId}
                        loading={chats === null}
                        onLoad={showChat}
                        onNewChat={startNewChat}
                        onClose={() => setOpen(false)}
                        titleEdit={
                            titleDraft !== null
                                ? {
                                      value: titleDraft,
                                      onChange: setTitleDraft,
                                      onSave: () => void saveTitle(),
                                      onCancel: () => setTitleDraft(null),
                                  }
                                : undefined
                        }
                        actions={
                            chatId ? (
                                <HeaderActionsMenu
                                    triggerClassName="h-6 w-6"
                                    // One header menu at a time: opening the
                                    // chat history closes this, and the reverse.
                                    modal={false}
                                    onCloseAutoFocus={(event) => {
                                        if (titleDraft !== null)
                                            event.preventDefault();
                                    }}
                                    items={[
                                        {
                                            label: "Open in Assistant",
                                            icon: Maximize2,
                                            onSelect: openInAssistant,
                                        },
                                        ...(canRename
                                            ? [
                                                  {
                                                      label: "Rename",
                                                      icon: Pencil,
                                                      onSelect: () =>
                                                          setTitleDraft(
                                                              chatTitle ??
                                                                  "New Chat",
                                                          ),
                                                      disabled: busy,
                                                  },
                                              ]
                                            : []),
                                        ...(canDelete
                                            ? [
                                                  {
                                                      label: deleting
                                                          ? "Deleting..."
                                                          : "Delete",
                                                      icon: Trash2,
                                                      onSelect: () =>
                                                          void deleteChat(),
                                                      disabled: busy || deleting,
                                                      variant: "danger" as const,
                                                  },
                                              ]
                                            : []),
                                    ]}
                                />
                            ) : null
                        }
                    />
                </div>

                {/* The thread, its loading state and the empty panel share
                    the header's inset and the composer's room. */}
                <div
                    ref={messagesContainerRef}
                    className="tr-chat-message-fades flex min-h-0 flex-1 flex-col overflow-y-auto px-4"
                    style={{
                        paddingTop: MESSAGE_TOP_INSET,
                        paddingBottom: composerSpace,
                    }}
                >
                    {!chatLoaded ? (
                        <div
                            role="status"
                            aria-label="Loading chat"
                            className="flex flex-col gap-4"
                        >
                            <div className="flex justify-end">
                                <div className="w-3/5 rounded-2xl bg-gray-100 p-3">
                                    <div className="theme-shimmer h-3 w-full animate-[shimmer_2s_ease-in-out_infinite] rounded bg-[length:200%_100%]" />
                                </div>
                            </div>
                            <div className="space-y-2">
                                {["w-full", "w-full", "w-5/6", "w-4/6"].map(
                                    (lineWidth, index) => (
                                        <div
                                            key={index}
                                            className={cn(
                                                "theme-shimmer h-3 animate-[shimmer_2s_ease-in-out_infinite] rounded bg-[length:200%_100%]",
                                                lineWidth,
                                            )}
                                        />
                                    ),
                                )}
                            </div>
                        </div>
                    ) : messages.length === 0 ? (
                        <div className="flex flex-1 flex-col justify-center px-1">
                            <EmptyState
                                icon={<MikeIcon size={32} />}
                                title="Ask Mike"
                                description="Ask about your work from any page, or have Mike list, create, rename and delete projects for you."
                            />
                        </div>
                    ) : (
                        <div className="flex flex-col gap-6">
                            {messages.map((message, index) =>
                                message.role === "user" ? (
                                    <div
                                        key={index}
                                        ref={
                                            index === lastUserIndex
                                                ? latestUserMessageRef
                                                : null
                                        }
                                    >
                                        <UserMessage
                                            content={message.content ?? ""}
                                            files={message.files}
                                            workflow={message.workflow}
                                            onFileClick={openInAssistant}
                                        />
                                    </div>
                                ) : (
                                    <AssistantMessage
                                        key={index}
                                        events={message.events}
                                        isStreaming={
                                            index === messages.length - 1 &&
                                            isResponseLoading
                                        }
                                        awaitingInput={
                                            index === pendingAskInputIndex
                                        }
                                        isError={!!message.error}
                                        citations={message.citations}
                                        onCitationClick={openInAssistant}
                                        onOpenCitationSource={openInAssistant}
                                        onCaseClick={openInAssistant}
                                        onOpenDocument={openInAssistant}
                                        onEditViewClick={openInAssistant}
                                        minHeight={
                                            index === lastAssistantIndex
                                                ? minHeight
                                                : "0px"
                                        }
                                    />
                                ),
                            )}
                        </div>
                    )}
                </div>

                {/* Composer, laid over the foot of the thread. */}
                <div
                    ref={composerRef}
                    className="absolute inset-x-0 bottom-0 z-10 px-3 pb-3"
                >
                    <ChatInputPrompt
                        messages={messages}
                        chatKey={chatId}
                        canSend={canSend}
                        chatLoading={!chatLoaded}
                        onSubmit={(response, content, files, onAccepted) =>
                            handleChat(
                                { role: "user", content, files },
                                { askInputsResponse: response, onAccepted },
                            )
                        }
                        onCancel={cancel}
                    >
                        <ChatInput
                            key={`${chatId || "new"}:${composerResetKey}`}
                            onSubmit={(message) => void handleChat(message)}
                            onCancel={cancel}
                            isLoading={isResponseLoading}
                            chatKey={chatId}
                            chatModel={chatModel}
                            chatReasoningLevel={chatReasoningLevel}
                            canSend={canSend}
                            chatLoading={!chatLoaded}
                            // A narrow sheet: attaching documents and
                            // starting workflows stay with the full page,
                            // and a file dropped on the page is the page's.
                            hideAddDocButton
                            hideWorkflowButton
                            enableGlobalFileDrop={false}
                        />
                    </ChatInputPrompt>
                </div>
            </aside>
            <ApiKeyMissingPopup
                open={rejectedApiKey !== null}
                title="API key rejected"
                message={`${
                    rejectedKeyProvider
                        ? `The ${providerLabel(rejectedKeyProvider)} API key`
                        : "That API key"
                } was rejected. If it is your own key, check it in Settings; otherwise contact your administrator.`}
                onClose={dismissInvalidApiKey}
            />
        </>
    );
}
