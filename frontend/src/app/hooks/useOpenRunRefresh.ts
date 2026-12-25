"use client";

import { useEffect, useRef } from "react";
import { loadAssistantChat } from "@/app/lib/assistantTurns";
import { notifyError } from "@/app/lib/userFacingError";
import type {
    ChatDetailOut,
    Message,
    OpenRunStatus,
} from "@/app/components/shared/types";

/** How often an open chat is reloaded while a run generates in it. */
export const OPEN_RUN_REFRESH_MS = 4_000;
/**
 * How often while only remote agents are awaited, which can take hours: the
 * worker itself checks on them no more often than every few seconds.
 */
export const REMOTE_WAIT_REFRESH_MS = 20_000;
/** Wait after a turn ends before asking what it left behind. */
export const TURN_END_RECHECK_MS = 1_500;

/**
 * A run in these states can add messages to the chat without this tab: a
 * worker generates the turn, or remote agents' results wake it later.
 * `waiting_for_user` is left out: nothing changes until the person acts.
 */
export function runMayWriteChat(
    status: OpenRunStatus | null | undefined,
): boolean {
    return (
        status === "queued" ||
        status === "running" ||
        status === "waiting_for_agents"
    );
}

/**
 * What the composer and the chat say while something elsewhere works in the
 * chat: `busy` closes the composer (the server would refuse a turn), `note`
 * only informs. `remoteAnswersHeld`: remote agents answered, and their
 * answers wait for the person's reply.
 */
export function backgroundWorkText(
    status: OpenRunStatus | null | undefined,
    remoteAnswersHeld = false,
): {
    busy: string | null;
    note: string | null;
} {
    if (status === "queued" || status === "running")
        return { busy: "Mike is answering in the background…", note: null };
    if (remoteAnswersHeld)
        return {
            busy: null,
            note: "Remote agents answered. Their answers come into this chat once you have replied to Mike above.",
        };
    if (status === "waiting_for_agents")
        return {
            busy: null,
            note: "Waiting for remote agents. Their answers come into this chat when they are ready.",
        };
    return { busy: null, note: null };
}

/**
 * A cheap fingerprint of what the chat shows, to skip no-op updates. The
 * last event of each message is included whole, so a decision taken in
 * another tab (which changes an event in place) counts as a change.
 */
export function messagesFingerprint(messages: Message[]): string {
    return messages
        .map((message) => {
            const content =
                typeof message.content === "string"
                    ? message.content.length
                    : JSON.stringify(message.content ?? null).length;
            const lastEvent = message.events?.length
                ? JSON.stringify(message.events[message.events.length - 1])
                : "";
            return `${message.id ?? ""}:${content}:${message.events?.length ?? 0}:${lastEvent}`;
        })
        .join("|");
}

/**
 * Reload the chat and hand it on, unless the caller has moved on. A failed
 * reload leaves the chat on screen as it was and is passed to `onFailure`
 * (by default it is retried on the next tick).
 */
function reloadChat(
    id: string,
    isCancelled: () => boolean,
    messagesRef: { current: Message[] },
    onLoadedRef: { current: (detail: ChatDetailOut, messagesChanged: boolean) => void },
    onFailure: (error: unknown) => void = () => undefined,
) {
    return loadAssistantChat(id)
        .then((detail) => {
            if (isCancelled()) return;
            const changed =
                messagesFingerprint(detail.messages) !==
                messagesFingerprint(messagesRef.current);
            onLoadedRef.current(detail, changed);
        })
        .catch((error: unknown) => {
            if (!isCancelled()) onFailure(error);
        });
}

/**
 * When the check after this tab's turn is tried again if it fails: until it
 * succeeds, nothing else polls the chat (its status is not known to say
 * anything may write).
 */
export const TURN_END_RETRY_MS = [5_000, 15_000] as const;

/**
 * Keeps an open chat current while an agent run or a remote agent works in
 * it elsewhere. Reloads the chat while the status says something may write,
 * the page is visible and this tab is not streaming a turn itself, and hands
 * the result to `onLoaded`. A worker's answer is not streamed to the tab: it
 * appears whole on the reload after it is stored.
 */
export function useOpenRunRefresh({
    chatId,
    status,
    paused,
    loading = false,
    currentMessages,
    onLoaded,
}: {
    chatId: string | null | undefined;
    status: OpenRunStatus | null | undefined;
    /** This tab is streaming a turn of its own. */
    paused: boolean;
    /** The chat is still loading; nothing to compare with yet. */
    loading?: boolean;
    currentMessages: Message[];
    onLoaded: (detail: ChatDetailOut, messagesChanged: boolean) => void;
}) {
    const messagesRef = useRef(currentMessages);
    const onLoadedRef = useRef(onLoaded);
    useEffect(() => {
        messagesRef.current = currentMessages;
        onLoadedRef.current = onLoaded;
    });

    const active = !!chatId && !paused && !loading && runMayWriteChat(status);
    const interval =
        status === "waiting_for_agents" ? REMOTE_WAIT_REFRESH_MS : OPEN_RUN_REFRESH_MS;

    // A turn this tab streamed can leave work behind (an approved hand-off
    // to a remote agent), so the status is read again once it ends.
    const wasPaused = useRef(paused);
    useEffect(() => {
        const ended = wasPaused.current && !paused;
        wasPaused.current = paused;
        if (!ended || !chatId || runMayWriteChat(status)) return;
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout>;
        const check = (attempt: number) => {
            void reloadChat(chatId, () => cancelled, messagesRef, onLoadedRef, (error) => {
                const retryIn = TURN_END_RETRY_MS[attempt];
                if (retryIn !== undefined) {
                    timer = setTimeout(() => check(attempt + 1), retryIn);
                    return;
                }
                // Answers remote agents send back would not show without a
                // reload: say so rather than wait silently.
                notifyError(error, {
                    action: "check this chat for new answers",
                    operation: "chat.open_run_refresh",
                });
            });
        };
        timer = setTimeout(() => check(0), TURN_END_RECHECK_MS);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [paused, chatId]); // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (!active || !chatId) return;
        let cancelled = false;
        let inFlight = false;
        const tick = () => {
            if (cancelled || inFlight) return;
            if (document.visibilityState === "hidden") return;
            inFlight = true;
            void reloadChat(chatId, () => cancelled, messagesRef, onLoadedRef).finally(() => {
                inFlight = false;
            });
        };
        const timer = setInterval(tick, interval);
        const onVisible = () => {
            if (document.visibilityState === "visible") tick();
        };
        document.addEventListener("visibilitychange", onVisible);
        return () => {
            cancelled = true;
            clearInterval(timer);
            document.removeEventListener("visibilitychange", onVisible);
        };
    }, [active, chatId, interval]);
}
