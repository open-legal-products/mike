"use client";

import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useState,
    type ReactNode,
} from "react";
import { useWorkspaceIdentity } from "@/app/hooks/useWorkspaceIdentity";
import {
    ASSISTANT_PANEL_DEFAULT_WIDTH,
    assistantPanelDocks,
    clampAssistantPanelWidth,
} from "@/app/lib/assistantPanelLayout";

interface AssistantPanelContextValue {
    /** Whether the assistant panel is on screen. */
    open: boolean;
    setOpen: (open: boolean) => void;
    toggle: () => void;
    /** The docked panel's width, in pixels. */
    width: number;
    setWidth: (width: number) => void;
    /** The chat the panel shows, or `""` for a new one. */
    chatId: string;
    openChat: (chatId: string) => void;
    /** Changes with the workspace: the panel starts over when it does. */
    workspaceKey: string;
}

// Outside the app shell (a test, a page with no shell) there is no panel:
// its toggles render and do nothing.
const AssistantPanelContext = createContext<AssistantPanelContextValue>({
    open: false,
    setOpen: () => {},
    toggle: () => {},
    width: ASSISTANT_PANEL_DEFAULT_WIDTH,
    setWidth: () => {},
    chatId: "",
    openChat: () => {},
    workspaceKey: "",
});

const OPEN_KEY = "assistantPanelOpen";
const WIDTH_KEY = "assistantPanelWidth";

function read(key: string): string | null {
    if (typeof window === "undefined") return null;
    try {
        return localStorage.getItem(key);
    } catch {
        return null;
    }
}

function write(key: string, value: string) {
    try {
        localStorage.setItem(key, value);
    } catch {
        // Storage refused (a private window): the choice lasts the visit.
    }
}

function viewportWidth(): number {
    return typeof window === "undefined" ? 1440 : window.innerWidth;
}

/**
 * The assistant panel every page shares: whether it is open, how wide it is
 * and which chat it shows. It lives in the app shell, so the panel keeps its
 * conversation while the page beside it changes.
 *
 * Open or closed and the width are remembered across visits. A panel left
 * open comes back open only where it docks beside the page: on a small
 * window it floats over the page, and a page that loads covered is a page
 * that looks broken.
 */
export function AssistantPanelProvider({ children }: { children: ReactNode }) {
    const workspaceKey = useWorkspaceIdentity();
    const [open, setOpenState] = useState(
        () => read(OPEN_KEY) === "true" && assistantPanelDocks(viewportWidth()),
    );
    const [width, setWidthState] = useState(() =>
        clampAssistantPanelWidth(
            Number(read(WIDTH_KEY) ?? ASSISTANT_PANEL_DEFAULT_WIDTH),
            viewportWidth(),
        ),
    );
    // A chat belongs to the workspace it was started in; another workspace
    // starts with a new one.
    const [chat, setChat] = useState({ workspaceKey, id: "" });
    const chatId = chat.workspaceKey === workspaceKey ? chat.id : "";

    const setOpen = useCallback((next: boolean) => {
        setOpenState(next);
        write(OPEN_KEY, String(next));
    }, []);
    const toggle = useCallback(() => setOpen(!open), [open, setOpen]);
    const setWidth = useCallback((next: number) => {
        const clamped = clampAssistantPanelWidth(next, viewportWidth());
        setWidthState(clamped);
        write(WIDTH_KEY, String(clamped));
    }, []);
    const openChat = useCallback(
        (id: string) => setChat({ workspaceKey, id }),
        [workspaceKey],
    );

    // A narrower window may no longer leave the page its room.
    useEffect(() => {
        const refit = () =>
            setWidthState((current) =>
                clampAssistantPanelWidth(current, window.innerWidth),
            );
        window.addEventListener("resize", refit);
        return () => window.removeEventListener("resize", refit);
    }, []);

    const value = useMemo(
        () => ({
            open,
            setOpen,
            toggle,
            width,
            setWidth,
            chatId,
            openChat,
            workspaceKey,
        }),
        [open, setOpen, toggle, width, setWidth, chatId, openChat, workspaceKey],
    );
    return (
        <AssistantPanelContext.Provider value={value}>
            {children}
        </AssistantPanelContext.Provider>
    );
}

export function useAssistantPanel() {
    return useContext(AssistantPanelContext);
}
