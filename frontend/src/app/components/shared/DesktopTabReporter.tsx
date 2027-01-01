"use client";

import { useEffect, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { useChatHistoryContext } from "@/app/contexts/ChatHistoryContext";
import {
    hasAnyAssistantTurn,
    subscribeAnyAssistantTurn,
} from "@/app/lib/assistantTurns";
import {
    chatIdOfPath,
    describeDesktopTab,
    desktopBridge,
    getDesktopTabName,
    subscribeDesktopTabName,
} from "@/app/lib/desktopTab";

const noName = () => null;

/**
 * Keeps the desktop app's tab for this page up to date: its name and icon,
 * whether an answer is being written, where the page beside the sidebar
 * starts (the tabs line up with it) and whether the page is dark. Renders
 * nothing, and in a browser does nothing.
 */
export function DesktopTabReporter() {
    const pathname = usePathname();
    const { chats } = useChatHistoryContext();
    const pageName = useSyncExternalStore(
        subscribeDesktopTabName,
        getDesktopTabName,
        noName,
    );
    const { title: sectionTitle, icon } = describeDesktopTab(pathname);
    const chatId = chatIdOfPath(pathname);
    const chatTitle = chatId
        ? (chats?.find((chat) => chat.id === chatId)?.title ?? null)
        : null;
    // A chat's name comes from the chat list, which hears of a rename at
    // once; a chat too old to be in the list is named by its own page.
    const title = (chatId ? chatTitle : null) ?? pageName ?? sectionTitle;

    useEffect(() => {
        desktopBridge()?.updateTab?.({ title, icon });
    }, [title, icon]);

    useEffect(() => {
        const bridge = desktopBridge();
        if (!bridge?.updateTab) return;
        const update = bridge.updateTab;

        const reportBusy = () => update({ busy: hasAnyAssistantTurn() });
        reportBusy();
        const stopTurns = subscribeAnyAssistantTurn(reportBusy);

        const root = document.documentElement;
        const reportDark = () => update({ dark: root.classList.contains("dark") });
        reportDark();
        const theme = new MutationObserver(reportDark);
        theme.observe(root, { attributes: true, attributeFilter: ["class"] });

        const area = document.querySelector<HTMLElement>('[data-slot="content-area"]');
        let lastStart = -1;
        const reportStart = () => {
            if (!area) return;
            const start = Math.max(0, Math.round(area.getBoundingClientRect().left));
            if (start === lastStart) return;
            lastStart = start;
            update({ contentStart: start });
        };
        reportStart();
        window.addEventListener("resize", reportStart);
        const size =
            area && typeof ResizeObserver !== "undefined"
                ? new ResizeObserver(reportStart)
                : null;
        if (area) size?.observe(area);

        return () => {
            stopTurns();
            // Nobody is left to say when the answer finishes (signing out
            // removes this reporter), so the tab must not keep its spinner.
            update({ busy: false });
            theme.disconnect();
            window.removeEventListener("resize", reportStart);
            size?.disconnect();
        };
    }, []);

    return null;
}
