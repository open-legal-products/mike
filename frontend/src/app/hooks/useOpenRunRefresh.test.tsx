import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAssistantChat } from "../lib/assistantTurns";
import { notifyError } from "../lib/userFacingError";
import type {
    ChatDetailOut,
    Message,
    OpenRunStatus,
} from "../components/shared/types";
import {
    OPEN_RUN_REFRESH_MS,
    REMOTE_WAIT_REFRESH_MS,
    backgroundWorkText,
    TURN_END_RECHECK_MS,
    TURN_END_RETRY_MS,
    messagesFingerprint,
    runMayWriteChat,
    useOpenRunRefresh,
} from "./useOpenRunRefresh";

vi.mock("../lib/assistantTurns", () => ({ loadAssistantChat: vi.fn() }));
vi.mock("../lib/userFacingError", () => ({ notifyError: vi.fn() }));

const message = (id: string, content = "hi"): Message => ({
    id,
    role: "assistant",
    content,
});
const detail = (
    messages: Message[],
    status: OpenRunStatus | null = "running",
): ChatDetailOut => ({
    chat: { id: "c1" } as ChatDetailOut["chat"],
    messages,
    open_run_status: status,
});

function setVisibility(state: "visible" | "hidden") {
    Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => state,
    });
}

beforeEach(() => {
    vi.useFakeTimers();
    setVisibility("visible");
});
afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
});

describe("runMayWriteChat", () => {
    it("polls only while something elsewhere may write", () => {
        expect(runMayWriteChat("queued")).toBe(true);
        expect(runMayWriteChat("running")).toBe(true);
        expect(runMayWriteChat("waiting_for_agents")).toBe(true);
        expect(runMayWriteChat("waiting_for_user")).toBe(false);
        expect(runMayWriteChat(null)).toBe(false);
    });
});

describe("backgroundWorkText", () => {
    it("closes the composer only while a run answers, and only notes a remote wait", () => {
        expect(backgroundWorkText("running").busy).toMatch(/background/);
        expect(backgroundWorkText("queued").busy).toBeTruthy();
        expect(backgroundWorkText("waiting_for_agents")).toEqual({ busy: null, note: expect.stringMatching(/remote agents/) });
        expect(backgroundWorkText("waiting_for_user")).toEqual({ busy: null, note: null });
        expect(backgroundWorkText(null)).toEqual({ busy: null, note: null });
    });

    it("says when remote agents' answers wait for the person's reply, unless a run answers", () => {
        for (const status of ["waiting_for_user", "waiting_for_agents", null] as const) {
            expect(backgroundWorkText(status, true)).toEqual({
                busy: null,
                note: expect.stringMatching(/answered.*once you have replied/),
            });
        }
        expect(backgroundWorkText("running", true).note).toBeNull();
    });
});

describe("messagesFingerprint", () => {
    it("notices an event changed in place", () => {
        const before: Message = { id: "a", role: "assistant", content: "", events: [{ type: "content", text: "x" } as never] };
        const after: Message = { ...before, events: [{ type: "content", text: "y" } as never] };
        expect(messagesFingerprint([before])).not.toBe(messagesFingerprint([after]));
    });

    it("changes when a message is added or its content grows", () => {
        const one = [message("a")];
        expect(messagesFingerprint(one)).toBe(messagesFingerprint([message("a")]));
        expect(messagesFingerprint(one)).not.toBe(
            messagesFingerprint([message("a", "hi there")]),
        );
        expect(messagesFingerprint(one)).not.toBe(
            messagesFingerprint([message("a"), message("b")]),
        );
    });
});

describe("useOpenRunRefresh", () => {
    it("reloads on an interval while a run may write, and says whether messages changed", async () => {
        vi.mocked(loadAssistantChat)
            .mockResolvedValueOnce(detail([message("a")]))
            .mockResolvedValueOnce(detail([message("a"), message("b")], "waiting_for_agents"));
        const onLoaded = vi.fn();
        renderHook(() =>
            useOpenRunRefresh({
                chatId: "c1",
                status: "running",
                paused: false,
                currentMessages: [message("a")],
                onLoaded,
            }),
        );
        await act(async () => {
            await vi.advanceTimersByTimeAsync(OPEN_RUN_REFRESH_MS);
        });
        expect(onLoaded).toHaveBeenLastCalledWith(expect.anything(), false);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(OPEN_RUN_REFRESH_MS);
        });
        expect(onLoaded).toHaveBeenCalledTimes(2);
        expect(onLoaded.mock.calls[1][0].open_run_status).toBe("waiting_for_agents");
        expect(onLoaded.mock.calls[1][1]).toBe(true);
    });

    it("does not poll while paused, hidden, or with nothing open", async () => {
        vi.mocked(loadAssistantChat).mockResolvedValue(detail([]));
        const { rerender } = renderHook(
            (props: { status: OpenRunStatus | null; paused: boolean }) =>
                useOpenRunRefresh({
                    chatId: "c1",
                    status: props.status,
                    paused: props.paused,
                    currentMessages: [],
                    onLoaded: vi.fn(),
                }),
            { initialProps: { status: "running" as OpenRunStatus | null, paused: true } },
        );
        await act(async () => {
            await vi.advanceTimersByTimeAsync(OPEN_RUN_REFRESH_MS * 3);
        });
        rerender({ status: "waiting_for_user", paused: false });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(OPEN_RUN_REFRESH_MS * 3);
        });
        // The pause ending asked once what the turn left behind.
        expect(loadAssistantChat).toHaveBeenCalledTimes(1);
        setVisibility("hidden");
        rerender({ status: "running", paused: false });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(OPEN_RUN_REFRESH_MS * 3);
        });
        expect(loadAssistantChat).toHaveBeenCalledTimes(1);
    });

    it("reloads less often while only remote agents are awaited, and not while loading", async () => {
        vi.mocked(loadAssistantChat).mockResolvedValue(detail([], "waiting_for_agents"));
        const { rerender } = renderHook(
            (props: { loading: boolean }) =>
                useOpenRunRefresh({
                    chatId: "c1",
                    status: "waiting_for_agents",
                    paused: false,
                    loading: props.loading,
                    currentMessages: [],
                    onLoaded: vi.fn(),
                }),
            { initialProps: { loading: true } },
        );
        await act(async () => {
            await vi.advanceTimersByTimeAsync(REMOTE_WAIT_REFRESH_MS * 2);
        });
        expect(loadAssistantChat).not.toHaveBeenCalled();
        rerender({ loading: false });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(OPEN_RUN_REFRESH_MS * 3);
        });
        expect(loadAssistantChat).not.toHaveBeenCalled();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(REMOTE_WAIT_REFRESH_MS);
        });
        expect(loadAssistantChat).toHaveBeenCalledTimes(1);
    });

    it("checks once after this tab's own turn ends", async () => {
        vi.mocked(loadAssistantChat).mockResolvedValue(
            detail([message("a")], "waiting_for_agents"),
        );
        const onLoaded = vi.fn();
        const { rerender } = renderHook(
            (props: { paused: boolean }) =>
                useOpenRunRefresh({
                    chatId: "c1",
                    status: null,
                    paused: props.paused,
                    currentMessages: [message("a")],
                    onLoaded,
                }),
            { initialProps: { paused: true } },
        );
        rerender({ paused: false });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(TURN_END_RECHECK_MS);
        });
        expect(loadAssistantChat).toHaveBeenCalledTimes(1);
        expect(onLoaded.mock.calls[0][0].open_run_status).toBe("waiting_for_agents");
    });

    it("tries the check after this tab's turn again when it fails, and says so when it keeps failing", async () => {
        vi.mocked(loadAssistantChat)
            .mockRejectedValueOnce(new Error("offline"))
            .mockResolvedValueOnce(detail([message("a")], "waiting_for_agents"));
        const onLoaded = vi.fn();
        const { rerender } = renderHook(
            (props: { paused: boolean }) =>
                useOpenRunRefresh({ chatId: "c1", status: null, paused: props.paused, currentMessages: [message("a")], onLoaded }),
            { initialProps: { paused: true } },
        );
        rerender({ paused: false });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(TURN_END_RECHECK_MS);
        });
        expect(onLoaded).not.toHaveBeenCalled();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(TURN_END_RETRY_MS[0]);
        });
        expect(onLoaded.mock.calls[0][0].open_run_status).toBe("waiting_for_agents");
        expect(notifyError).not.toHaveBeenCalled();

        vi.mocked(loadAssistantChat).mockRejectedValue(new Error("offline"));
        rerender({ paused: true });
        rerender({ paused: false });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(TURN_END_RECHECK_MS + TURN_END_RETRY_MS[0] + TURN_END_RETRY_MS[1]);
        });
        expect(loadAssistantChat).toHaveBeenCalledTimes(5);
        expect(notifyError).toHaveBeenCalledTimes(1);
    });

    it("ignores a reload that lands after the chat closed", async () => {
        let finish!: (value: ChatDetailOut) => void;
        vi.mocked(loadAssistantChat).mockImplementation(
            () => new Promise((resolve) => (finish = resolve)),
        );
        const onLoaded = vi.fn();
        const { unmount } = renderHook(() =>
            useOpenRunRefresh({
                chatId: "c1",
                status: "running",
                paused: false,
                currentMessages: [],
                onLoaded,
            }),
        );
        await act(async () => {
            await vi.advanceTimersByTimeAsync(OPEN_RUN_REFRESH_MS);
        });
        unmount();
        await act(async () => {
            finish(detail([message("a")]));
        });
        expect(onLoaded).not.toHaveBeenCalled();
    });
});
