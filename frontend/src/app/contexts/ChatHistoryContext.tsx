"use client";

import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from "react";
import { useAuth } from "@/app/contexts/AuthContext";
import {
    useWorkspaceOrgId,
    useWorkspaceParam,
} from "@/app/contexts/WorkspaceContext";
import { workspaceIdentityKey } from "@mike/client";
import {
    createChat,
    deleteChat,
    leaveChat,
    listChats,
    renameChat,
} from "@/app/lib/mikeApi";
import { notifyError, reportFault } from "@/app/lib/userFacingError";
import type { Chat, Message } from "@/app/components/shared/types";
import type { ProjectRole } from "@/app/lib/permissions";
import { subscribeAssistantTurns } from "@/app/lib/assistantTurns";
import { subscribeOtherTabChanges } from "@/app/lib/crossTab";
import { sortChatsByActivity, touchChatActivity } from "@/app/lib/chatActivity";

interface ChatHistoryContextType {
    chats: Chat[] | null;
    hasMoreChats: boolean;
  loadingMoreChats: boolean;
    currentChatId: string | null;
    setCurrentChatId: (chatId: string | null) => void;
    /** The chat shown beside the current one, if a page shows two. */
    sideChatId: string | null;
    setSideChatId: (chatId: string | null) => void;
    /**
     * A chat the app shell asked the page on screen to show beside its
     * current one. The page opens it and clears the request.
     */
    sideChatRequest: string | null;
    requestSideChat: (chatId: string | null) => void;
    loadChats: () => Promise<void>;
  loadMoreChats: () => Promise<void>;
    saveChat: (
        projectId?: string,
        projectRole?: ProjectRole | null,
    ) => Promise<string | null>;
    renameChat: (chatId: string, title: string) => Promise<void>;
    updateChatTitle: (chatId: string, title: string) => void;
    newChatMessages: Message[] | null;
    setNewChatMessages: (messages: Message[] | null) => void;
    replaceChatId: (
        oldChatId: string,
        newChatId: string,
        title?: string,
    ) => void;
    deleteChat: (chatId: string) => Promise<void>;
    leaveChat: (chatId: string) => Promise<void>;
}

const ChatHistoryContext = createContext<ChatHistoryContextType | undefined>(
    undefined,
);

const INITIAL_CHAT_LIMIT = 20;
// The most chats one read returns (the server's own limit is 100, and one
// more row is asked for to learn whether there are more).
const MAX_CHATS_PER_READ = 99;
const CHAT_PAGE_SIZE = 10;

type ChatCursor = { updatedAt: string; id: string };

function cursorFor(chat: Chat | undefined): ChatCursor | null {
    const updatedAt = chat?.updated_at || chat?.created_at;
    return chat && updatedAt ? { updatedAt, id: chat.id } : null;
}

export function ChatHistoryProvider({ children }: { children: ReactNode }) {
    const { user } = useAuth();
    // The sidebar history follows the active workspace: switching re-reads
    // the first page, through loadChats's identity changing below.
    const workspace = useWorkspaceParam();
    const workspaceOrgId = useWorkspaceOrgId();
    const identity = workspaceIdentityKey(user?.id, workspace);
    const activeIdentity = useRef<string | null>(identity);
    useLayoutEffect(() => {
        activeIdentity.current = identity;
        return () => { activeIdentity.current = null; };
    }, [identity]);
    const [chats, setChats] = useState<Chat[] | null>(null);
    const [hasMoreChats, setHasMoreChats] = useState(false);
    const [loadingMoreChats, setLoadingMoreChats] = useState(false);
    const loadingMoreChatsRef = useRef(false);
    const nextChatCursorRef = useRef<ChatCursor | null>(null);
    // Which first-page read is current, and which workspace the list on
    // screen came from. A switch must not leave the previous workspace's
    // history showing, and its slower answer must not land on top of the new
    // one.
    const chatsRequestRef = useRef(0);
    const loadedScopeRef = useRef<string | undefined>(undefined);
    const scopeVersionRef = useRef(0);
    const scopeKey = JSON.stringify([user?.id, workspace]);
    const [currentChatId, setCurrentChatId] = useState<string | null>(null);
    const [sideChatId, setSideChatId] = useState<string | null>(null);
    // "Retry" re-enters the latest loader: a callback cannot reference
    // itself, and these are re-created as the chat list changes.
    const retryRef = useRef<{
        loadChats: () => void;
        loadMoreChats: () => void;
    }>({ loadChats: () => {}, loadMoreChats: () => {} });
    const [pendingSideChat, setPendingSideChat] = useState<{ identity: string; id: string | null } | null>(null);
    const sideChatRequest = pendingSideChat?.identity === identity ? pendingSideChat.id : null;
    const requestSideChat = useCallback((id: string | null) => {
        if (activeIdentity.current === identity) setPendingSideChat({ identity, id });
    }, [identity]);
    const [pendingMessages, setPendingMessages] = useState<{
        identity: string;
        messages: Message[] | null;
    } | null>(null);
    const newChatMessages = pendingMessages?.identity === identity
        ? pendingMessages.messages : null;
    const setNewChatMessages = useCallback((messages: Message[] | null) => {
        if (activeIdentity.current === identity) setPendingMessages({ identity, messages });
    }, [identity]);
    const invalidateScope = useCallback(() => {
        ++chatsRequestRef.current;
        ++scopeVersionRef.current;
    }, []);

    // Chats deleted here. A read of the list that was already on its way
    // when one was deleted still names it, and must not bring it back.
    const deletedChatIdsRef = useRef(new Set<string>());
    const withoutDeleted = useCallback(
        (rows: Chat[]) =>
            rows.filter((chat) => !deletedChatIdsRef.current.has(chat.id)),
        [],
    );
    // Titles given here. A read of the list that began before a rename was
    // saved may still carry the old title, and must not put it back. An
    // entry is dropped at the first read that begins after its save.
    const renamedChatsRef = useRef(new Map<string, { title: string; saved: boolean }>());
    const withRenamed = useCallback(
        (rows: Chat[]) =>
            rows.map((chat) => {
                const renamed = renamedChatsRef.current.get(chat.id);
                return renamed && renamed.title !== chat.title
                    ? { ...chat, title: renamed.title }
                    : chat;
            }),
        [],
    );
    // The refresh now on its way, by its request. "More" waits for it: the
    // refresh replaces the list, and would drop a page added meanwhile.
    const refreshingChatsRef = useRef<number | null>(null);
    const loadedChatCountRef = useRef<number | null>(null);
    // Another tab's change arrived before the first read of the list did.
    const refreshPendingRef = useRef(false);
    useEffect(() => {
        loadedChatCountRef.current = chats ? chats.length : null;
    }, [chats]);

    const loadChats = useCallback(async () => {
        // A detached turn may invoke the callback captured before navigation.
        if (loadedScopeRef.current !== scopeKey || activeIdentity.current !== identity) return;
        const request = ++chatsRequestRef.current;
        loadingMoreChatsRef.current = false;
        setLoadingMoreChats(false);
        if (!user) {
            setChats([]);
            setHasMoreChats(false);
            return;
        }

        try {
            const data = await listChats({
                limit: INITIAL_CHAT_LIMIT + 1,
                workspace,
            });
            if (request !== chatsRequestRef.current || activeIdentity.current !== identity) return;
            const page = data.slice(0, INITIAL_CHAT_LIMIT);
            setChats(sortChatsByActivity(withoutDeleted(page)));
            nextChatCursorRef.current = cursorFor(page.at(-1));
            setHasMoreChats(data.length > INITIAL_CHAT_LIMIT);
        } catch (error) {
            if (request !== chatsRequestRef.current || activeIdentity.current !== identity) return;
            setChats([]);
            nextChatCursorRef.current = null;
            setHasMoreChats(false);
            // An empty sidebar is how "you have no chats" looks, so a failed
            // load has to say that it failed.
            notifyError(error, {
                action: "load your chats",
                dedupeKey: "chat-history",
                onRetry: () => retryRef.current.loadChats(),
            });
        }
    }, [user, workspace, scopeKey, identity, withoutDeleted]);

    useEffect(() => {
        if (loadedScopeRef.current !== scopeKey) {
            loadedScopeRef.current = scopeKey;
            ++scopeVersionRef.current;
            refreshPendingRef.current = false;
            setChats(null);
            setHasMoreChats(false);
            nextChatCursorRef.current = null;
        }
        if (!user) setCurrentChatId(null);
        void loadChats();
        // Invalidate first pages, pagination and pending optimistic saves,
        // even when switching away and back before an old request finishes.
        return invalidateScope;
    }, [user, loadChats, scopeKey, invalidateScope]);

    // A chat renamed, deleted or started in another tab of the app: the
    // chats on screen are read again in place, as many as were loaded, so
    // older chats brought in with "more" do not drop off the list.
    const refreshChats = useCallback(async () => {
        if (loadedScopeRef.current !== scopeKey || activeIdentity.current !== identity) return;
        const loaded = loadedChatCountRef.current;
        if (!user) return;
        // The first read is still on its way and may have been answered
        // before the change was made: the list is read again once it lands.
        if (loaded === null) {
            refreshPendingRef.current = true;
            return;
        }
        const request = ++chatsRequestRef.current;
        loadingMoreChatsRef.current = false;
        setLoadingMoreChats(false);
        const wanted = Math.max(loaded, INITIAL_CHAT_LIMIT);
        refreshingChatsRef.current = request;
        for (const [id, renamed] of renamedChatsRef.current) {
            if (renamed.saved) renamedChatsRef.current.delete(id);
        }
        try {
            // A list longer than one read returns is read in pieces, each
            // from the last chat of the one before, and shown once whole.
            const read = new Map<string, Chat>();
            let last: Chat | undefined;
            let more = true;
            while (more && read.size < wanted) {
                const size = Math.min(wanted - read.size, MAX_CHATS_PER_READ);
                const cursor = cursorFor(last);
                const data = await listChats({
                    limit: size + 1,
                    ...(cursor ? { beforeUpdatedAt: cursor.updatedAt, beforeId: cursor.id } : {}),
                    workspace,
                });
                if (request !== chatsRequestRef.current || activeIdentity.current !== identity) return;
                const page = data.slice(0, size);
                for (const chat of page) read.set(chat.id, chat);
                last = page.at(-1);
                more = data.length > size;
            }
            setChats(sortChatsByActivity(withRenamed(withoutDeleted([...read.values()]))));
            nextChatCursorRef.current = cursorFor(last);
            setHasMoreChats(more);
        } catch (error) {
            if (request !== chatsRequestRef.current || activeIdentity.current !== identity) return;
            // The list on screen stays as it is; the other tab's change
            // shows at the next read that succeeds. Nothing is shown, so a
            // fault nobody else reported is reported here.
            reportFault(error, { operation: "chat.history" });
        } finally {
            if (refreshingChatsRef.current === request) refreshingChatsRef.current = null;
        }
    }, [user, workspace, scopeKey, identity, withoutDeleted, withRenamed]);
    useEffect(() => {
        if (chats === null || !refreshPendingRef.current) return;
        refreshPendingRef.current = false;
        void refreshChats();
    }, [chats, refreshChats]);
    useEffect(
        () => subscribeOtherTabChanges("chat", () => void refreshChats()),
        [refreshChats],
    );

    const loadMoreChats = useCallback(async () => {
        if (
            loadedScopeRef.current !== scopeKey ||
            activeIdentity.current !== identity ||
            !user ||
            !hasMoreChats ||
            loadingMoreChatsRef.current ||
            refreshingChatsRef.current !== null ||
            chats === null
        ) {
            return;
        }

        loadingMoreChatsRef.current = true;
        setLoadingMoreChats(true);
        const request = chatsRequestRef.current;
        try {
            const cursor = nextChatCursorRef.current;
            if (!cursor) {
                setHasMoreChats(false);
                return;
            }
            const data = await listChats({
                limit: CHAT_PAGE_SIZE + 1,
                beforeUpdatedAt: cursor.updatedAt,
                beforeId: cursor.id,
                workspace,
            });
            // The workspace changed while this page was in flight: it
            // belongs to a list that is no longer on screen.
            if (request !== chatsRequestRef.current || activeIdentity.current !== identity) return;
            const page = data.slice(0, CHAT_PAGE_SIZE);
            nextChatCursorRef.current = cursorFor(page.at(-1));
            setChats((current) => {
                const existing = new Set(
                    (current ?? []).map((chat) => chat.id),
                );
                // A chat deleted here while this page was on its way is
                // not brought back by it.
                return sortChatsByActivity([
                    ...(current ?? []),
                    ...withoutDeleted(page).filter((chat) => !existing.has(chat.id)),
                ]);
            });
            setHasMoreChats(data.length > CHAT_PAGE_SIZE);
        } catch (error) {
            // A page for a workspace no longer on screen failed: not news.
            if (request !== chatsRequestRef.current || activeIdentity.current !== identity) return;
            notifyError(error, {
                action: "load more chats",
                dedupeKey: "chat-history-more",
                onRetry: () => retryRef.current.loadMoreChats(),
            });
        } finally {
            if (request === chatsRequestRef.current && activeIdentity.current === identity) {
                loadingMoreChatsRef.current = false;
                setLoadingMoreChats(false);
            }
        }
    }, [chats, hasMoreChats, user, workspace, scopeKey, identity, withoutDeleted]);

    useEffect(
        () =>
            subscribeAssistantTurns((chatId) => {
                setChats((current) =>
                    current ? touchChatActivity(current, chatId) : current,
                );
            }),
        [],
    );

    useEffect(() => {
        retryRef.current = {
            loadChats: () => void loadChats(),
            loadMoreChats: () => void loadMoreChats(),
        };
    }, [loadChats, loadMoreChats]);

    const replaceChatId = useCallback(
        (oldChatId: string, newChatId: string, title?: string) => {
            if (!oldChatId || !newChatId || oldChatId === newChatId) {
                setCurrentChatId(newChatId || oldChatId || null);
                return;
            }

            setChats((prev) => {
                if (!prev) return prev;

                const nextChats = prev.map((chat) =>
                    chat.id === oldChatId
                        ? { ...chat, id: newChatId, title: title ?? chat.title }
                        : chat,
                );

                const seen = new Set<string>();
                return nextChats.filter((chat) => {
                    if (seen.has(chat.id)) return false;
                    seen.add(chat.id);
                    return true;
                });
            });
            setCurrentChatId(newChatId);
        },
        [],
    );

    const saveChat = useCallback(
        async (
            projectId?: string,
            projectRole?: ProjectRole | null,
        ): Promise<string | null> => {
            if (activeIdentity.current !== identity) return null;
            const scopeVersion = scopeVersionRef.current;
            try {
                // A chat started on its own belongs to the workspace it is
                // started in; inside a project, the project decides.
                const { id } = await createChat(
                    projectId
                        ? { project_id: projectId }
                        : workspaceOrgId
                          ? { org_id: workspaceOrgId }
                          : undefined,
                );
                if (scopeVersion !== scopeVersionRef.current || loadedScopeRef.current !== scopeKey || activeIdentity.current !== identity) return null;
                const now = new Date().toISOString();
                // The optimistic row must say what the server would say.
                // The overview RPC serves is_owner + access_role on every
                // row, and the sidebar's gates read them via roleFrom(),
                // which fails closed to viewer when both are absent — so
                // without a stamp the creator was refused rename and delete
                // on their own brand-new thread until a reload.
                //
                // What the stamp should SAY differs by chat kind. A
                // standalone chat belongs to its creator, so owner is what
                // the server serves back. A PROJECT chat does not: the
                // server derives its role from the caller's role on the
                // project (ensureSharedRowAccess), so an editor who starts a
                // thread there is an editor on it. Stamping owner offered
                // that editor a Delete which came back 403 — the sidebar
                // promised something the server refuses. Callers pass their
                // project role; absent one we fall back to editor, the
                // minimum the server requires to have created the chat at
                // all, rather than to the top of the ladder.
                const role: ProjectRole = projectId
                    ? (projectRole ?? "editor")
                    : "owner";
                const newChat: Chat = {
                    id,
                    project_id: projectId ?? null,
                    user_id: user?.id ?? "",
                    title: null,
                    created_at: now,
                    updated_at: now,
                    is_owner: role === "owner",
                    access_role: role,
                };
                setChats((prev) =>
                    sortChatsByActivity([newChat, ...(prev ?? [])]),
                );
                return id;
            } catch (error) {
                if (scopeVersion !== scopeVersionRef.current || loadedScopeRef.current !== scopeKey || activeIdentity.current !== identity) return null;
                // Callers only see `null`, and the ones that do simply stop —
                // so this is the last place that can tell the user their
                // chat was never created. No Retry: repeating the create
                // alone would strand an empty chat, and no caller re-runs
                // its whole submit (create + send) from here.
                notifyError(error, { action: "start a new chat" });
                return null;
            }
        },
        [user, workspaceOrgId, scopeKey, identity],
    );

    const renameChatFn = useCallback(
        async (chatId: string, title: string) => {
            const scopeVersion = scopeVersionRef.current;
            setChats((prev) =>
                touchChatActivity(
                    (prev ?? []).map((c) =>
                        c.id === chatId ? { ...c, title } : c,
                    ),
                    chatId,
                ),
            );
            const renamed = { title, saved: false };
            renamedChatsRef.current.set(chatId, renamed);
            try {
                await renameChat(chatId, title);
                renamed.saved = true;
            } catch (error) {
                if (renamedChatsRef.current.get(chatId) === renamed) {
                    renamedChatsRef.current.delete(chatId);
                }
                // Same contract as delete below: the optimistic write must
                // not become a silent success. The old bare catch let a
                // refused rename show the new title and then quietly revert
                // it on reload — the caller rethrows so the row's UI can say
                // why the title snapped back.
                if (scopeVersion === scopeVersionRef.current) void loadChats();
                throw error;
            }
        },
        [loadChats],
    );

    const updateChatTitle = useCallback((chatId: string, title: string) => {
        setChats((prev) =>
            touchChatActivity(
                (prev ?? []).map((chat) =>
                    chat.id === chatId ? { ...chat, title } : chat,
                ),
                chatId,
            ),
        );
    }, []);

    const deleteChatFn = useCallback(
        async (chatId: string) => {
            const scopeVersion = scopeVersionRef.current;
            deletedChatIdsRef.current.add(chatId);
            setChats((prev) => (prev ?? []).filter((c) => c.id !== chatId));
            if (currentChatId === chatId) setCurrentChatId(null);
            setSideChatId((current) => current === chatId ? null : current);
            try {
                await deleteChat(chatId);
            } catch (error) {
                deletedChatIdsRef.current.delete(chatId);
                // Optimistic removal must not become a silent success: put
                // the row back and let the caller tell the user why. The old
                // bare catch here was the client-side twin of the
                // filter-scoped 204 this stack removes on the server.
                if (scopeVersion === scopeVersionRef.current) void loadChats();
                throw error;
            }
        },
        [currentChatId, loadChats],
    );

    const leaveChatFn = useCallback(async (chatId: string) => {
        const scopeVersion = scopeVersionRef.current;
        await leaveChat(chatId);
        if (scopeVersion !== scopeVersionRef.current || loadedScopeRef.current !== scopeKey || activeIdentity.current !== identity) return;
        // Invalidate reads started before the grant was removed.
        chatsRequestRef.current += 1;
        loadingMoreChatsRef.current = false;
        setLoadingMoreChats(false);
        setChats((prev) => prev?.filter((chat) => chat.id !== chatId) ?? null);
        setCurrentChatId((current) => current === chatId ? null : current);
        setSideChatId((current) => current === chatId ? null : current);
        // A directly opened chat can be left before History finishes loading.
        // Replace that invalidated read so the list does not stay a skeleton.
        if (chats === null) void loadChats();
    }, [scopeKey, identity, chats, loadChats]);

    const value = useMemo(
        () => ({
            chats,
            hasMoreChats,
      loadingMoreChats,
            currentChatId,
            setCurrentChatId,
            sideChatId,
            setSideChatId,
            sideChatRequest,
            requestSideChat,
            loadChats,
            loadMoreChats,
            saveChat,
            renameChat: renameChatFn,
            updateChatTitle,
            newChatMessages,
            setNewChatMessages,
            replaceChatId,
            deleteChat: deleteChatFn,
            leaveChat: leaveChatFn,
        }),
        [
            chats,
            hasMoreChats,
      loadingMoreChats,
            currentChatId,
            sideChatId,
            sideChatRequest,
            requestSideChat,
            loadChats,
            loadMoreChats,
            saveChat,
            renameChatFn,
            updateChatTitle,
            newChatMessages,
            setNewChatMessages,
            replaceChatId,
            deleteChatFn,
            leaveChatFn,
        ],
    );

    return (
        <ChatHistoryContext.Provider value={value}>
            {children}
        </ChatHistoryContext.Provider>
    );
}

export function useChatHistoryContext() {
    const context = useContext(ChatHistoryContext);
    if (!context) {
        throw new Error(
            "useChatHistoryContext must be used within a ChatHistoryProvider",
        );
    }
    return context;
}
