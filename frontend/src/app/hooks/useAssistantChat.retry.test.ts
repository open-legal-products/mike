/**
 * Retry contract for useAssistantChat.
 *
 * An error toast that carries actions never auto-dismisses, so its "Retry"
 * can fire long after the turn that raised it: the chat may have been given
 * an id mid-stream, the host may have swapped threads underneath it, or a
 * newer turn may already be streaming. These tests pin that a Retry replays
 * the turn it was raised for — into the chat that turn landed in — or
 * refuses visibly, never destructively.
 *
 * Same harness as useAssistantChat.sse.test.ts: the real hook, a mocked
 * global fetch returning genuine ReadableStream SSE bodies, and `useToasts`
 * to read the toast and click its action.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@/app/components/shared/types";

const { routerReplaceMock, reportErrorMock, reportGatewayLimitMock, reported } = vi.hoisted(() => ({
    routerReplaceMock: vi.fn(),
    reportErrorMock: vi.fn(),
    reportGatewayLimitMock: vi.fn(),
    reported: new WeakSet<object>(),
}));
vi.mock("next/navigation", () => ({
    useRouter: () => ({ replace: routerReplaceMock, push: vi.fn() }),
}));
// The real module's contract, minus Sentry: every report or deliberate
// non-report marks the error, and isReported (which notifyError consults
// before filing a fault itself) reads the same registry.
vi.mock("@/app/lib/errorReporting", () => {
    const mark = (error: unknown) => {
        if (error && typeof error === "object") reported.add(error);
    };
    return {
        reportError: (error: unknown, ...rest: unknown[]) => {
            mark(error);
            reportErrorMock(error, ...rest);
            return null;
        },
        markErrorHandled: mark,
        trackPendingRequest: () => () => {},
        reportNetworkFailure: (error: unknown) => mark(error),
        reportApiFailure: vi.fn(),
        // Some fixtures end after terminal error frames; truncation reporting is
        // covered in assistantTurnStream.test.ts.
        reportGatewayLimit: reportGatewayLimitMock,
        isReported: (error: unknown) => {
            let current = error;
            for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
                if (reported.has(current)) return true;
                current = (current as { cause?: unknown }).cause;
            }
            return false;
        },
    };
});
vi.mock("@/app/contexts/ChatHistoryContext", () => ({
    useChatHistoryContext: () => ({
        replaceChatId: vi.fn(),
        loadChats: vi.fn().mockResolvedValue(undefined),
        setCurrentChatId: vi.fn(),
        saveChat: vi.fn().mockResolvedValue("new-chat"),
        setNewChatMessages: vi.fn(),
        updateChatTitle: vi.fn(),
    }),
}));
import { useAssistantChat } from "./useAssistantChat";
import { clearToasts, useToasts, type ToastRecord } from "@mike/ui";

const fetchMock = vi.fn();

/** A streaming SSE Response emitting exactly the given chunks, then EOF. */
const sseResponse = (chunks: string[]) => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            for (const chunk of chunks) {
                controller.enqueue(encoder.encode(chunk));
            }
            controller.close();
        },
    });
    return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
    });
};

const userMessage = (content = "why?"): Message => ({
    role: "user",
    content,
});

const requestBody = (call: number) =>
    JSON.parse(
        (fetchMock.mock.calls[call]?.[1] as RequestInit).body as string,
    ) as { chat_id?: string; messages: { role: string; content: string }[] };

const retryAction = (toast?: ToastRecord) =>
    toast?.actions?.find((action) => action.label === "Retry");

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    // notifyError logs the cause in dev; the failures here are deliberate.
    errorSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    clearToasts();
});

afterEach(() => {
    errorSpy.mockRestore();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    clearToasts();
});

describe("useAssistantChat retry", () => {
    it("does not resend from a toast after its chat view unmounts", async () => {
        fetchMock.mockResolvedValueOnce(sseResponse([
            'data: {"type":"chat_id","chatId":"left-chat"}\n\n',
            'data: {"type":"error","message":"failed"}\n\n',
        ]));
        const { result, unmount } = renderHook(() => ({ chat: useAssistantChat(), toasts: useToasts() }));
        await act(async () => { await result.current.chat.handleChat(userMessage()); });
        const retry = retryAction(result.current.toasts[0]);
        expect(retry).toBeDefined();
        unmount();
        const toasts = renderHook(() => useToasts());
        await act(async () => { await retry?.onClick(); });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        // Leaving the chat says nothing about an answer still running.
        const notice = toasts.result.current.find((toast) => toast.tone === "info");
        expect(notice?.title).toBe("Chat closed");
        expect(notice?.message).toBe("Open this chat again to retry.");
    });

    it("re-sends a failed first turn into the chat the stream created", async () => {
        // The first attempt is given an id and then dies. Retry must continue
        // that chat; sending no id would have the backend create a second one
        // and navigate away from the failed turn.
        fetchMock.mockResolvedValueOnce(
            sseResponse([
                // A named server turn that FAILED (error frame) is over on
                // the server too, so this one is re-sent, unlike a dropped
                // connection (see "re-reads a dropped turn" below).
                'data: {"type":"chat_id","chatId":"created-chat","turnId":"t1"}\n\n',
                'data: {"type":"error","message":"provider exploded: stack"}\n\n',
            ]),
        );
        // Stands in for the backend: continue the chat whose id was sent,
        // create a new one when none was.
        fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => {
            const sent = JSON.parse(init.body as string) as {
                chat_id?: string;
            };
            return Promise.resolve(
                sseResponse([
                    `data: {"type":"chat_id","chatId":"${sent.chat_id ?? "second-chat"}"}\n\n`,
                    'data: {"type":"content_delta","text":"Second go."}\n\n',
                ]),
            );
        });
        const { result } = renderHook(() => ({
            chat: useAssistantChat(),
            toasts: useToasts(),
        }));

        await act(async () => {
            await result.current.chat.handleChat(userMessage());
        });
        expect(requestBody(0).chat_id).toBeUndefined();

        const retry = retryAction(result.current.toasts[0]);
        expect(retry).toBeDefined();
        await act(async () => {
            await retry?.onClick();
        });

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(requestBody(1).chat_id).toBe("created-chat");
        expect(requestBody(1).messages).toEqual([
            { role: "user", content: "why?" },
        ]);
        expect(
            result.current.chat.messages.filter((m) => m.role === "user"),
        ).toHaveLength(1);
        expect(routerReplaceMock).not.toHaveBeenCalledWith(
            "/assistant/chat/second-chat",
        );
    });

    it("refuses a retry raised in a thread the host has since switched away from", async () => {
        fetchMock.mockResolvedValueOnce(
            sseResponse(['data: {"type":"error","message":"boom"}\n\n']),
        );
        const { result, rerender } = renderHook(
            ({ chatId }: { chatId: string }) => ({
                chat: useAssistantChat({ chatId, projectId: "project-1" }),
                toasts: useToasts(),
            }),
            { initialProps: { chatId: "chat-a" } },
        );
        await act(async () => {
            await result.current.chat.handleChat(userMessage("question A"));
        });
        const retry = retryAction(result.current.toasts[0]);
        expect(retry).toBeDefined();

        // The project chat page swaps threads by writing straight through the
        // setters, so the hook now shows chat B's transcript.
        rerender({ chatId: "chat-b" });
        act(() =>
            result.current.chat.setMessages([userMessage("question B")]),
        );

        await act(async () => {
            await retry?.onClick();
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(result.current.chat.messages).toEqual([
            userMessage("question B"),
        ]);
        expect(result.current.toasts.at(-1)).toMatchObject({
            title: "This chat has changed",
            message: "Send the message again from the chat it belongs to.",
        });
    });

    it("ignores a stale retry while a newer turn is streaming", async () => {
        fetchMock.mockResolvedValueOnce(
            sseResponse(['data: {"type":"error","message":"boom"}\n\n']),
        );
        let liveStream!: ReadableStreamDefaultController<Uint8Array>;
        fetchMock.mockResolvedValueOnce(
            new Response(
                new ReadableStream<Uint8Array>({
                    start(controller) {
                        liveStream = controller;
                    },
                }),
            ),
        );
        const { result } = renderHook(() => ({
            chat: useAssistantChat({ chatId: "chat-1" }),
            toasts: useToasts(),
        }));
        await act(async () => {
            await result.current.chat.handleChat(userMessage("first"));
        });
        const staleRetry = retryAction(result.current.toasts[0]);
        expect(staleRetry).toBeDefined();

        let secondTurn!: Promise<string | null>;
        act(() => {
            secondTurn = result.current.chat.handleChat(userMessage("second"));
        });
        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
        const liveSignal = (fetchMock.mock.calls[1]?.[1] as RequestInit)
            .signal as AbortSignal;

        await act(async () => {
            await staleRetry?.onClick();
        });

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(liveSignal.aborted).toBe(false);
        expect(result.current.toasts.at(-1)).toMatchObject({
            title: "Message replaced",
            message:
                "A newer message has replaced this one. Send it again if you still need an answer.",
        });

        // The healthy turn keeps streaming into its own bubble.
        await act(async () => {
            liveStream.enqueue(
                new TextEncoder().encode(
                    'data: {"type":"content_delta","text":"Still here."}\n\ndata: [DONE]\n\n',
                ),
            );
            liveStream.close();
            await secondTurn;
        });
        expect(result.current.chat.messages.at(-1)?.events).toEqual([
            { type: "content", text: "Still here.", isStreaming: true },
        ]);
    });

    it("re-reads a dropped turn from the server instead of re-sending it", async () => {
        // The server named the turn (chat_id + turnId), streamed part of the
        // answer, and then the connection died and both resume attempts
        // failed. The run is server-owned: it is still generating, or has
        // already stored the answer. Re-POSTing the question would make the
        // backend store the user message a second time and, while the first
        // run is alive, refuse with 409 turn_in_progress after that insert.
        // Retry must re-read the thread instead.
        const encoder = new TextEncoder();
        // Pull-based so the frames are read before the error: erroring in
        // `start` would discard the queued chunks.
        let pulls = 0;
        const dropped = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (pulls++ > 0) {
                    controller.error(new TypeError("network error"));
                    return;
                }
                controller.enqueue(
                    encoder.encode(
                        'id: 1\ndata: {"type":"chat_id","chatId":"chat-1","turnId":"turn-1","assistantMessageId":"a1"}\n\n' +
                            'id: 2\ndata: {"type":"content_delta","text":"Part"}\n\n',
                    ),
                );
            },
        });
        const posts: string[] = [];
        fetchMock.mockImplementation((url: string, init?: RequestInit) => {
            const method = init?.method ?? "GET";
            if (method === "POST") {
                posts.push(url);
                return Promise.resolve(
                    posts.length === 1
                        ? new Response(dropped, {
                              status: 200,
                              headers: { "Content-Type": "text/event-stream" },
                          })
                        : sseResponse([
                              'data: {"type":"chat_id","chatId":"chat-1","turnId":"turn-2"}\n\n',
                              'data: {"type":"content_delta","text":"Again."}\n\n',
                          ]),
                );
            }
            if (url.includes("/turn/turn-1/stream")) {
                // Resume attempts while the network is down.
                return Promise.reject(new TypeError("network error"));
            }
            if (/\/chat\/chat-1$/.test(url)) {
                // The server's copy: the question once, the whole answer.
                return Promise.resolve(
                    new Response(
                        JSON.stringify({
                            chat: { id: "chat-1", title: "t" },
                            messages: [
                                { id: "u1", role: "user", content: "why?" },
                                {
                                    id: "a1",
                                    role: "assistant",
                                    content: [{ type: "content", text: "Partial and finished." }],
                                    annotations: [],
                                },
                            ],
                            active_turn: null,
                        }),
                        { status: 200, headers: { "Content-Type": "application/json" } },
                    ),
                );
            }
            return Promise.reject(new Error(`unexpected ${method} ${url}`));
        });
        const { result } = renderHook(() => ({
            chat: useAssistantChat({ chatId: "chat-1" }),
            toasts: useToasts(),
        }));
        await act(async () => {
            await result.current.chat.handleChat(userMessage());
        });
        expect(posts).toHaveLength(1);
        const retry = retryAction(result.current.toasts.at(-1));
        expect(retry).toBeDefined();

        await act(async () => {
            await retry?.onClick();
        });

        // No second POST: the question is not stored twice.
        expect(posts).toHaveLength(1);
        const shown = result.current.chat.messages;
        expect(shown.filter((m) => m.role === "user")).toHaveLength(1);
        expect(shown.at(-1)?.id).toBe("a1");
        expect(shown.at(-1)?.error).toBeUndefined();
    }, 10_000);

    it("raises no toast, and so no Retry, when the user presses Stop", async () => {
        // Stop is a choice, not a failure: offering to re-send the answer
        // the user just cancelled would be noise at best.
        let rejectRequest!: (error: Error) => void;
        fetchMock.mockImplementation(
            () =>
                new Promise((_resolve, reject) => {
                    rejectRequest = reject;
                }),
        );
        const { result } = renderHook(() => ({
            chat: useAssistantChat(),
            toasts: useToasts(),
        }));
        let pending!: Promise<string | null>;
        act(() => {
            pending = result.current.chat.handleChat(userMessage());
        });
        await waitFor(() => expect(fetchMock).toHaveBeenCalled());
        act(() => result.current.chat.cancel());
        await act(async () => {
            rejectRequest(new DOMException("Aborted", "AbortError"));
            await pending;
        });
        expect(result.current.toasts).toHaveLength(0);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("offers support but no retry for a configuration refusal", async () => {
        fetchMock.mockResolvedValueOnce(
            sseResponse([
                'data: {"type":"error","message":"Add an API key in Settings to use this model.","safe_to_display":true}\n\n',
            ]),
        );
        const { result } = renderHook(() => ({
            chat: useAssistantChat(),
            toasts: useToasts(),
        }));
        await act(async () => {
            await result.current.chat.handleChat(userMessage());
        });

        const toast = result.current.toasts[0];
        expect(toast?.message).toBe(
            "Add an API key in Settings to use this model.",
        );
        // Re-sending a refusal fails identically, so Retry would be dishonest.
        expect(retryAction(toast)).toBeUndefined();
        expect(toast?.supportHref).toMatch(/^mailto:/);
    });

    it("offers neither retry nor support when the user's own provider account refused", async () => {
        fetchMock.mockResolvedValueOnce(
            sseResponse([
                'data: {"type":"error","message":"Your Claude account is out of credits.","safe_to_display":true,"code":"provider_account_refused"}\n\n',
            ]),
        );
        const { result } = renderHook(() => ({
            chat: useAssistantChat(),
            toasts: useToasts(),
        }));
        await act(async () => {
            await result.current.chat.handleChat(userMessage());
        });

        const toast = result.current.toasts[0];
        expect(toast?.message).toBe("Your Claude account is out of credits.");
        expect(retryAction(toast)).toBeUndefined();
        // Only the key's owner can add credits; support cannot.
        expect(toast?.supportHref).toBeUndefined();
    });

    it("leaves a rejected API key to the key notice alone", async () => {
        fetchMock.mockResolvedValueOnce(
            sseResponse([
                'data: {"type":"error","message":"The OpenAI API key was rejected.","safe_to_display":true,"code":"invalid_api_key"}\n\n',
            ]),
        );
        const { result } = renderHook(() => ({
            chat: useAssistantChat(),
            toasts: useToasts(),
        }));
        await act(async () => {
            await result.current.chat.handleChat(userMessage());
        });

        // The surface draws this as "API key rejected"; a toast beside it
        // would say the same thing twice.
        expect(result.current.chat.rejectedApiKey).not.toBeNull();
        expect(result.current.toasts).toHaveLength(0);
    });

    it("still offers a retry for an unsafe server failure", async () => {
        fetchMock.mockResolvedValueOnce(
            sseResponse([
                'data: {"type":"error","message":"provider exploded: stack"}\n\n',
            ]),
        );
        const { result } = renderHook(() => ({
            chat: useAssistantChat(),
            toasts: useToasts(),
        }));
        await act(async () => {
            await result.current.chat.handleChat(userMessage());
        });

        const toast = result.current.toasts[0];
        expect(toast?.message).toBe(
            "Mike couldn't finish this answer. Try again.",
        );
        expect(retryAction(toast)).toBeDefined();
        expect(toast?.supportHref).toMatch(/^mailto:/);
    });

    it("shows the backend's 4xx detail and carries its request id", async () => {
        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    code: "rate_limited",
                    detail: "Too many chat requests.",
                    request_id: "r1",
                }),
                {
                    status: 429,
                    headers: { "Content-Type": "application/json" },
                },
            ),
        );
        const { result } = renderHook(() => ({
            chat: useAssistantChat(),
            toasts: useToasts(),
        }));
        await act(async () => {
            await result.current.chat.handleChat(userMessage());
        });

        const assistant = result.current.chat.messages.findLast(
            (m) => m.role === "assistant",
        );
        expect(assistant?.error).toBe("Too many chat requests.");
        expect(result.current.toasts[0]?.message).toBe(
            "Too many chat requests.",
        );
    });
});

/**
 * Which turn failures reach Sentry. A refusal is the server's deliberate
 * answer (MIKE-FRONTEND-12: 409 turn_in_progress; 3V, 2A: 403/404), a
 * connection that never got a response was already reported by the API
 * client, and a fault already on file must not be filed twice. A server
 * fault nothing has reported yet is sent exactly once. A 400, 401 or 422
 * means this client sent something the server could not take (1X is still
 * undiagnosed; 401 is #779's refresh race), so it is sent at warning level.
 */
describe("useAssistantChat turn-failure reporting", () => {
    const refusal = (status: number, code?: string) =>
        new Response(JSON.stringify({ code, detail: "Refused.", request_id: "r1", ...(code === "upstream_unavailable" ? { reporting_owner: "backend" } : {}) }), {
            status,
            headers: { "Content-Type": "application/json" },
        });

    const failTurn = async () => {
        const { result } = renderHook(() => useAssistantChat({ chatId: "chat-1" }));
        await act(async () => {
            await result.current.handleChat(userMessage());
        });
    };

    it.each([
        [403, undefined],
        [404, undefined],
        [404, "turn_not_found"],
        [409, "turn_in_progress"],
        [413, "payload_too_large"],
        [429, "rate_limited"],
    ])("does not report a %i refusal", async (status, code) => {
        fetchMock.mockResolvedValueOnce(refusal(status, code));
        await failTurn();
        expect(reportErrorMock).not.toHaveBeenCalled();
    });

    it("does not report a connection that never got a response", async () => {
        fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
        await failTurn();
        expect(reportErrorMock).not.toHaveBeenCalled();
    });

    // This boundary displays the server's actual 4xx response, even when
    // it has no machine code. Transport failures are tested separately.
    it.each([
        [400, "validation_failed"],
        [401, "session_expired"],
        [422, "missing_api_key"],
    ])("handles a %i refusal without filing an issue", async (status, code) => {
        fetchMock.mockResolvedValueOnce(refusal(status, code));
        await failTurn();
        expect(reportErrorMock).not.toHaveBeenCalled();
    });

    it("reports an unreported 500 exactly once, with its request id", async () => {
        fetchMock.mockResolvedValueOnce(refusal(500, "internal_error"));
        await failTurn();
        expect(reportErrorMock).toHaveBeenCalledTimes(1);
        expect(reportErrorMock.mock.calls[0]?.[0]).toMatchObject({ status: 500, requestId: "r1" });
        expect(reportErrorMock.mock.calls[0]?.[1]).toMatchObject({
            tags: { component: "assistant-chat", operation: "chat.turn", project: false },
        });
        expect(reportErrorMock.mock.calls[0]?.[1]?.level).toBeUndefined();
    });

    it("tags a project chat's fault with project: true", async () => {
        fetchMock.mockResolvedValueOnce(refusal(500, "internal_error"));
        const { result } = renderHook(() => useAssistantChat({ chatId: "chat-1", projectId: "project-1" }));
        await act(async () => {
            await result.current.handleChat(userMessage());
        });
        expect(reportErrorMock).toHaveBeenCalledTimes(1);
        expect(reportErrorMock.mock.calls[0]?.[1]).toMatchObject({
            tags: { component: "assistant-chat", project: true },
        });
    });

    // Review of #775: in an existing chat, a 5xx before the server named the
    // turn is an uncertain delivery, and the toast wraps the error in a
    // UserVisibleError (kind "unknown"). That wrapper must not be filed as a
    // second, "unknown" fault: the 500 goes out once, and a 503 (the
    // backend's own report) not at all.
    it.each([
        [500, "internal_error", 1],
        [503, "upstream_unavailable", 0],
    ])("files an uncertain-delivery %i at most once, not its toast wrapper", async (status, code, reports) => {
        fetchMock.mockResolvedValueOnce(refusal(status, code));
        const { result } = renderHook(() => ({ chat: useAssistantChat({ chatId: "chat-1" }), toasts: useToasts() }));
        await act(async () => {
            await result.current.chat.handleChat(userMessage());
        });
        const toast = result.current.toasts.at(-1);
        expect(toast?.message).toContain("may still be running");
        expect(toast?.actions?.map((a) => a.label)).toContain("Check chat");
        expect(reportErrorMock).toHaveBeenCalledTimes(reports);
        if (reports) expect(reportErrorMock.mock.calls[0]?.[0]).toMatchObject({ status });
    });

    it("does not re-report a failure that is already on file", async () => {
        const filed = Object.assign(new Error("API error: 500"), { status: 500 });
        reported.add(filed);
        fetchMock.mockRejectedValueOnce(filed);
        await failTurn();
        expect(reportErrorMock).not.toHaveBeenCalled();
    });
});

it.each([undefined, "chat-existing"])("does not repost an uncertain delivery before metadata (%s)", async (chatId) => {
    fetchMock.mockReset();
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { result } = renderHook(() => ({ chat: useAssistantChat({ chatId }), toasts: useToasts() }));
    await act(async () => { await result.current.chat.handleChat(userMessage()); });
    const toast = result.current.toasts.at(-1);
    expect(retryAction(toast)).toBeUndefined();
    expect(toast?.message).toContain("may still be running");
    expect(toast?.actions?.map(a => a.label)).toContain(chatId ? "Check chat" : "Refresh history");
    if (chatId) {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ chat: {id:chatId}, messages: [], active_turn: null }), {status:200}));
        await act(async () => { await toast?.actions?.find(a => a.label === "Check chat")?.onClick(); });
        expect(fetchMock.mock.calls.filter(c => c[1]?.method === "POST")).toHaveLength(1);
    }
});


describe("terminal transport ownership", () => {
    it.each([undefined, "project-1"])("recovers clean EOF without reposting or reporting a terminal failure (project: %s)", async (projectId) => {
        vi.useFakeTimers();
        fetchMock.mockReset();
        fetchMock
            .mockResolvedValueOnce(sseResponse([
                'id: 1\ndata: {"type":"chat_id","chatId":"chat-1","turnId":"turn-1"}\n\n',
                'id: 2\ndata: {"type":"content_delta","text":"Hello"}\n\n',
            ]))
            .mockResolvedValueOnce(sseResponse([
                'id: 3\ndata: {"type":"content_delta","text":" world"}\n\n',
                'id: 4\ndata: [DONE]\n\n',
            ]));
        const { result, unmount } = renderHook(() => ({ chat: useAssistantChat({ chatId: "chat-1", projectId }), toasts: useToasts() }));
        try {
            await act(async () => {
                const pending = result.current.chat.handleChat(userMessage());
                await vi.advanceTimersByTimeAsync(1000);
                expect(await pending).toBe("chat-1");
            });
            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
            expect(fetchMock.mock.calls[1][0]).toBe("/api/chat/chat-1/turn/turn-1/stream?from=3");
            expect(result.current.chat.messages.at(-1)).toMatchObject({
                events: [{ type: "content", text: "Hello world" }],
            });
            expect(result.current.chat.messages.at(-1)?.error).toBeUndefined();
            expect(result.current.chat.isResponseLoading).toBe(false);
            expect(result.current.toasts).toHaveLength(0);
            expect(reportErrorMock).not.toHaveBeenCalled();
            expect(reportGatewayLimitMock).toHaveBeenCalledExactlyOnceWith("stream-incomplete");
        } finally {
            unmount();
            vi.useRealTimers();
        }
    });

    it("reports exhausted clean EOF recovery once and offers history, never a new POST", async () => {
        vi.useFakeTimers();
        fetchMock.mockReset();
        fetchMock.mockResolvedValueOnce(sseResponse([
            'id: 1\ndata: {"type":"chat_id","chatId":"chat-1","turnId":"turn-1"}\n\n',
            'id: 2\ndata: {"type":"content_delta","text":"Partial"}\n\n',
        ])).mockImplementation(async () => sseResponse([]));
        const { result, unmount } = renderHook(() => ({ chat: useAssistantChat({ chatId: "chat-1" }), toasts: useToasts() }));
        try {
            await act(async () => {
                const pending = result.current.chat.handleChat(userMessage());
                await vi.advanceTimersByTimeAsync(2000);
                expect(await pending).toBeNull();
            });
            expect(fetchMock).toHaveBeenCalledTimes(3);
            expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
            expect(fetchMock.mock.calls.slice(1).map(([url]) => url)).toEqual([
                "/api/chat/chat-1/turn/turn-1/stream?from=3", "/api/chat/chat-1/turn/turn-1/stream?from=3",
            ]);
            expect(result.current.chat.messages.at(-1)?.events).toEqual([{ type: "content", text: "Partial" }]);
            expect(result.current.chat.messages.at(-1)?.error).toBe("Mike couldn't finish this answer. Try again.");
            expect(result.current.chat.isResponseLoading).toBe(false);
            expect(result.current.toasts).toHaveLength(1);
            const retry = retryAction(result.current.toasts[0]);
            expect(retry).toBeDefined();
            fetchMock.mockResolvedValueOnce(Response.json({
                chat: { id: "chat-1" },
                messages: [{ id: "u1", role: "user", content: "why?" }, { id: "a1", role: "assistant", content: [{ type: "content", text: "Complete answer" }] }],
                active_turn: null,
            }));
            await act(async () => { await retry?.onClick(); });
            expect(fetchMock).toHaveBeenCalledTimes(4);
            expect(fetchMock.mock.calls[3][0]).toBe("/api/chat/chat-1");
            expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
            expect(result.current.chat.messages.at(-1)?.content).toBe("Complete answer");
            expect(reportGatewayLimitMock).toHaveBeenCalledTimes(3);
            expect(reportErrorMock).toHaveBeenCalledTimes(1);
            expect(reportErrorMock.mock.calls[0][0]).toMatchObject({ message: "Chat stream ended before the completion marker." });
            expect(reportErrorMock.mock.calls[0][1]).toMatchObject({ tags: { component: "assistant-chat", stage: "chat-stream" } });
        } finally {
            unmount();
            vi.useRealTimers();
        }
    });

    it("reports a body network failure after fetch has resolved, before turn metadata", async () => {
        fetchMock.mockReset();
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) { controller.error(new TypeError("network error")); },
        });
        fetchMock.mockResolvedValueOnce(new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
        }));
        const { result } = renderHook(() => ({ chat: useAssistantChat({ chatId: "chat-1" }), toasts: useToasts() }));
        await act(async () => { await result.current.chat.handleChat(userMessage()); });
        expect(result.current.toasts.length).toBeGreaterThan(0);
        expect(reportErrorMock).toHaveBeenCalledTimes(1);
    });
    it.each([502, 503, 504])("reports an unowned proxy %i without a Mike error code", async (status) => {
        fetchMock.mockReset();
        fetchMock.mockResolvedValueOnce(new Response("proxy failed", {
            status, headers: { "Content-Type": "text/html" },
        }));
        const { result } = renderHook(() => useAssistantChat({ chatId: "chat-1" }));
        await act(async () => { await result.current.handleChat(userMessage()); });
        expect(reportErrorMock).toHaveBeenCalledTimes(1);
    });
});

it("reports an unowned code and an unexpected abort name", async () => {
    for (const response of [
        new Response(JSON.stringify({ code: "upstream_unavailable" }), { status: 503, headers: { "Content-Type": "application/json" } }),
        new Response(new ReadableStream({ pull(controller) { controller.error(new DOMException("transport aborted", "AbortError")); } })),
    ]) {
        reportErrorMock.mockClear(); fetchMock.mockReset();
        fetchMock.mockResolvedValueOnce(response);
        const { result, unmount } = renderHook(() => useAssistantChat({ chatId: "chat-1" }));
        await act(async () => { await result.current.handleChat(userMessage()); });
        expect(reportErrorMock).toHaveBeenCalledTimes(1);
        unmount();
    }
});
