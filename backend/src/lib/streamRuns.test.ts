import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Response } from "express";
import {
    FINISHED_RUN_RETENTION_MS,
    IDLE_RUN_TIMEOUT_MS,
    MAX_RUN_LIFETIME_MS,
    MAX_REPLAY_BYTES,
    MAX_REPLAY_FRAMES,
    MAX_STREAM_FRAME_BYTES,
    MAX_STREAM_RUNS,
    MAX_STREAM_SUBSCRIBERS,
    MAX_SUBSCRIBER_QUEUE_BYTES,
    STOPPED_RUN_GRACE_MS,
    attachStreamRunSse,
    getActiveStreamRun,
    getStreamRun,
    resetStreamRunsForTests,
    startStreamRun,
    stopOutcomeFrame,
    streamRunRefusal,
} from "./streamRuns";

/** An Express response reduced to what SSE streaming touches. */
function fakeResponse() {
    const emitter = new EventEmitter();
    const chunks: string[] = [];
    const res = {
        headers: {} as Record<string, string>,
        writableEnded: false,
        setHeader(name: string, value: string) {
            res.headers[name] = value;
        },
        flushHeaders: vi.fn(),
        write(chunk: string) {
            chunks.push(chunk);
            return true;
        },
        end() {
            res.writableEnded = true;
        },
        on: emitter.on.bind(emitter),
        off: emitter.off.bind(emitter),
        destroy() { emitter.emit("close"); },
        close() {
            emitter.emit("close");
        },
        chunks,
    };
    return res;
}

const forcedStopFrames = [
    'data: {"type":"cancelled"}\n\n',
    "data: [DONE]\n\n",
];

const start = (id = "run-1", key = "review:r1") =>
    startStreamRun({
        id,
        key,
        userId: "u1",
        meta: { label: id },
        forcedStopFrames,
    })!;

afterEach(() => {
    resetStreamRunsForTests();
    vi.useRealTimers();
});

describe("stream runs", () => {
    it("survives the requesting response closing and only stops on stop()", () => {
        const run = start();
        const res = fakeResponse();
        const stream = attachStreamRunSse(res as unknown as Response, run);
        expect(res.headers["Content-Type"]).toBe("text/event-stream");
        expect(res.flushHeaders).toHaveBeenCalled();

        stream.write('data: {"type":"cell_update","status":"done"}\n\n');
        expect(res.chunks).toEqual([
            'id: 1\ndata: {"type":"cell_update","status":"done"}\n\n',
        ]);

        // The refresh: the socket goes away. The generation must not.
        res.close();
        expect(stream.signal.aborted).toBe(false);
        expect(stream.write("data: second\n\n")).toBe(true);
        expect(res.chunks).toHaveLength(1);
        expect(run.seq).toBe(2);
        expect(getActiveStreamRun("review:r1")).toBe(run);
        expect(getStreamRun("run-1")).toBe(run);
        expect(run.meta).toEqual({ label: "run-1" });

        run.stop();
        expect(stream.signal.aborted).toBe(true);
        expect(run.stopped).toBe(true);
        // Stopping twice is a no-op, and a finished run cannot be stopped.
        run.stop();
        run.finish();
        expect(run.finished).toBe(true);
    });

    it("replays buffered frames from a sequence number, then tails, then ends", () => {
        const run = start();
        run.write("data: 1\n\n");
        run.write("data: 2\n\n");
        run.write("data: 3\n\n");

        const late = fakeResponse();
        attachStreamRunSse(late as unknown as Response, run, 2);
        expect(late.chunks).toEqual(["id: 2\ndata: 2\n\n", "id: 3\ndata: 3\n\n"]);

        run.write("data: 4\n\n");
        expect(late.chunks).toHaveLength(3);
        expect(late.writableEnded).toBe(false);

        run.finish();
        expect(late.writableEnded).toBe(true);
        expect(run.write("data: late\n\n")).toBe(false);
        // Finishing twice is a no-op.
        run.finish();

        // Within the retention window a reconnect still gets the tail and an end.
        const after = fakeResponse();
        attachStreamRunSse(after as unknown as Response, run, 4);
        expect(after.chunks).toEqual(["id: 4\ndata: 4\n\n"]);
        expect(after.writableEnded).toBe(true);
    });

    it("replays a conditional frame only while its predicate holds", () => {
        const run = start();
        // A "generating" spinner is worth announcing live and misleading to
        // replay once the cell has gone terminal — which is exactly what a
        // client reconnecting mid-run would otherwise be told.
        let stillGenerating = true;
        run.write('data: {"status":"generating"}\n\n', {
            replay: () => stillGenerating,
        });
        run.write('data: {"status":"done"}\n\n');

        const early = fakeResponse();
        attachStreamRunSse(early as unknown as Response, run, 1);
        expect(early.chunks).toEqual([
            'id: 1\ndata: {"status":"generating"}\n\n',
            'id: 2\ndata: {"status":"done"}\n\n',
        ]);

        stillGenerating = false;
        const late = fakeResponse();
        attachStreamRunSse(late as unknown as Response, run, 1);
        expect(late.chunks).toEqual(['id: 2\ndata: {"status":"done"}\n\n']);

        // Live fan-out is unconditional: everyone attached sees the frame as
        // it is written, predicate or not.
        run.write('data: {"status":"generating"}\n\n', { replay: () => false });
        expect(late.chunks).toHaveLength(2);
    });

    it("fans out keep-alive comments live but never buffers or numbers them", () => {
        const run = start();
        const watching = fakeResponse();
        attachStreamRunSse(watching as unknown as Response, run, 1);

        run.write('data: {"type":"client_tool_call"}\n\n');
        // The adapter writes one of these every few seconds while a Word tool
        // call is outstanding. They keep an intermediary from idling the
        // connection out and mean nothing to anyone who was not there.
        run.write(": tool-wait\n\n");
        run.write(": tool-wait\n\n");
        run.write('data: {"type":"content_delta"}\n\n');

        expect(watching.chunks).toEqual([
            'id: 1\ndata: {"type":"client_tool_call"}\n\n',
            ": tool-wait\n\n",
            ": tool-wait\n\n",
            'id: 2\ndata: {"type":"content_delta"}\n\n',
        ]);
        // Two real frames, so two sequence numbers: a comment must not shift
        // the cursor a reconnecting client sends back as `from`.
        expect(run.seq).toBe(2);

        const late = fakeResponse();
        attachStreamRunSse(late as unknown as Response, run, 1);
        expect(late.chunks).toEqual([
            'id: 1\ndata: {"type":"client_tool_call"}\n\n',
            'id: 2\ndata: {"type":"content_delta"}\n\n',
        ]);
    });

    it("refuses a second concurrent run for the same key, and frees the slot on finish", () => {
        const first = start("run-1");
        expect(
            startStreamRun({
                id: "run-2",
                key: "review:r1",
                userId: "u1",
                forcedStopFrames,
            }),
        ).toBeNull();
        const other = start("other", "review:r2");
        expect(other.key).toBe("review:r2");
        expect(other.meta).toEqual({ label: "other" });
        first.finish();
        // The finished run still answers a lookup by key (a late reconnect
        // needs its terminal frames) but no longer blocks a successor.
        expect(getActiveStreamRun("review:r1")).toBe(first);
        const second = start("run-2");
        expect(getActiveStreamRun("review:r1")).toBe(second);
        expect(getActiveStreamRun("review:nothing")).toBeNull();
    });

    it("defaults meta to an empty object when the caller keeps no state", () => {
        const run = startStreamRun({
            id: "bare",
            key: "k",
            userId: "u1",
            forcedStopFrames,
        })!;
        expect(run.meta).toEqual({});
        expect(run.userId).toBe("u1");
        expect(run.startedAt).toBeLessThanOrEqual(Date.now());
    });

    it("forgets a finished run after the retention window and stops a run that outlives its lifetime", () => {
        vi.useFakeTimers();
        const run = start();
        run.finish();
        expect(getStreamRun("run-1")).toBe(run);
        vi.advanceTimersByTime(FINISHED_RUN_RETENTION_MS + 1);
        expect(getStreamRun("run-1")).toBeUndefined();
        expect(getActiveStreamRun("review:r1")).toBeNull();

        const hung = start("run-hung", "review:hung");
        vi.advanceTimersByTime(MAX_RUN_LIFETIME_MS + 1);
        expect(hung.signal.aborted).toBe(true);
    });

    it("frees the key of a stopped run its route never finishes, after the grace period", () => {
        // A provider that ignores the abort, or a route that threw before its
        // try/finally, never calls finish(). Without the grace timer the key
        // would stay claimed and every later send would 409 until restart.
        vi.useFakeTimers();
        const hung = start("run-hung", "review:hung");
        const events: string[] = [];
        hung.subscribe(1, {
            write: (chunk) => { events.push(chunk); },
            end: () => events.push("end"),
        });

        hung.stop();
        expect(hung.signal.aborted).toBe(true);
        expect(hung.finished).toBe(false);
        expect(
            startStreamRun({
                id: "run-next",
                key: "review:hung",
                userId: "u1",
                forcedStopFrames,
            }),
        ).toBeNull();

        vi.advanceTimersByTime(STOPPED_RUN_GRACE_MS + 1);
        expect(hung.finished).toBe(true);
        expect(events).toEqual([
            'id: 1\ndata: {"type":"cancelled"}\n\n',
            "id: 2\ndata: [DONE]\n\n",
            "end",
        ]);
        // Retained for late readers like any finished run, but no longer a
        // writer: the key accepts a successor.
        expect(getActiveStreamRun("review:hung")?.finished).toBe(true);
        const next = startStreamRun({
            id: "run-next",
            key: "review:hung",
            userId: "u1",
            forcedStopFrames,
        });
        expect(next).not.toBeNull();
        next!.finish();
    });

    it("lets a stopped route finish on its own inside the grace period, once", () => {
        vi.useFakeTimers();
        const run = start("run-stop", "review:stop");
        run.stop();
        expect(run.finished).toBe(false);
        run.finish();
        expect(run.finished).toBe(true);
        // The grace timer must not fire a second, spurious finish (which would
        // restart the retention clock) once the route has ended the run.
        vi.advanceTimersByTime(STOPPED_RUN_GRACE_MS + FINISHED_RUN_RETENTION_MS + 2);
        expect(getStreamRun("run-stop")).toBeUndefined();
    });

    it("drops a subscriber whose response throws and keeps serving the others", () => {
        const run = start();
        const healthy = fakeResponse();
        attachStreamRunSse(healthy as unknown as Response, run);
        const broken = {
            write: () => {
                throw new Error("EPIPE");
            },
            end: vi.fn(),
        };
        run.subscribe(1, broken);
        run.write("data: x\n\n");
        expect(healthy.chunks).toHaveLength(1);
        run.finish();
        expect(broken.end).not.toHaveBeenCalled();
        expect(healthy.writableEnded).toBe(true);
    });

    it("stops writing to a response that has already ended", () => {
        const run = start();
        const res = fakeResponse();
        attachStreamRunSse(res as unknown as Response, run);
        res.writableEnded = true;
        run.write("data: ignored\n\n");
        expect(res.chunks).toEqual([]);
    });

    describe("deadlines", () => {
        it("aborts a run that goes silent and ends readers with one error then DONE", () => {
            vi.useFakeTimers();
            const run = start("run-idle", "review:idle");
            const reader = fakeResponse();
            attachStreamRunSse(reader as unknown as Response, run);

            vi.advanceTimersByTime(IDLE_RUN_TIMEOUT_MS + 1);
            expect(run.signal.aborted).toBe(true);
            expect(run.stopReason).toBe("idle");

            // The route never unwinds: the grace timer ends it.
            vi.advanceTimersByTime(STOPPED_RUN_GRACE_MS + 1);
            expect(run.finished).toBe(true);
            expect(reader.chunks).toHaveLength(2);
            expect(reader.chunks[0]).toContain('"type":"error"');
            expect(reader.chunks[0]).toContain('"safe_to_display":true');
            expect(reader.chunks[0]).not.toContain("cancelled");
            expect(reader.chunks[1]).toContain("[DONE]");
        });

        it("keeps a run alive for as long as it keeps producing output", () => {
            vi.useFakeTimers();
            const run = start("run-busy", "review:busy");
            // Three times the idle window, but never silent for a full one.
            for (let i = 0; i < 6; i++) {
                vi.advanceTimersByTime(IDLE_RUN_TIMEOUT_MS / 2);
                run.write(`data: {"n":${i}}\n\n`);
            }
            expect(run.signal.aborted).toBe(false);
            expect(run.stopReason).toBeNull();
        });

        it("does not let transport keep-alives mask a stalled run", () => {
            vi.useFakeTimers();
            const run = start("run-wait", "review:wait");
            for (let i = 0; i < 4; i++) {
                vi.advanceTimersByTime(IDLE_RUN_TIMEOUT_MS - 1000);
                run.write(": tool-wait\n\n");
            }
            expect(run.signal.aborted).toBe(true);
            expect(run.stopReason).toBe("idle");
        });

        it("stops a run that outlives the lifetime cap even while it keeps emitting", () => {
            vi.useFakeTimers();
            vi.stubEnv("STREAM_MAX_LIFETIME_MS", String(10 * 60_000));
            const run = start("run-cap", "review:cap");
            for (let i = 0; i < 20; i++) {
                vi.advanceTimersByTime(60_000);
                run.write(`data: {"n":${i}}\n\n`);
            }
            expect(run.signal.aborted).toBe(true);
            expect(run.stopReason).toBe("max_lifetime");
            vi.unstubAllEnvs();
        });

        it("honours the env overrides", () => {
            vi.useFakeTimers();
            vi.stubEnv("STREAM_IDLE_TIMEOUT_MS", "60000");
            const run = start("run-env", "review:env");
            vi.advanceTimersByTime(59_000);
            expect(run.signal.aborted).toBe(false);
            vi.advanceTimersByTime(2_000);
            expect(run.signal.aborted).toBe(true);
            vi.unstubAllEnvs();
        });

        it("an explicit stop keeps the cancelled outcome and clears the deadline timers", () => {
            vi.useFakeTimers();
            const run = start("run-user", "review:user");
            run.stop();
            expect(run.stopReason).toBe("user");
            expect(stopOutcomeFrame(run)).toContain('"type":"cancelled"');
            // A later deadline must not re-stop or change the reason.
            vi.advanceTimersByTime(IDLE_RUN_TIMEOUT_MS * 2);
            expect(run.stopReason).toBe("user");
        });

        it("clears the deadline timers when the run finishes", () => {
            vi.useFakeTimers();
            const run = start("run-done", "review:done");
            run.finish();
            expect(vi.getTimerCount()).toBe(1); // only the retention timer
            vi.advanceTimersByTime(IDLE_RUN_TIMEOUT_MS * 2);
            expect(run.signal.aborted).toBe(false);
        });

        it("clears every timer when the registry resets an active run", () => {
            vi.useFakeTimers();
            start("run-reset", "review:reset");
            resetStreamRunsForTests();
            expect(vi.getTimerCount()).toBe(0);
        });

        it("does not arm a grace timer after a synchronous abort handler finishes", () => {
            vi.useFakeTimers();
            const run = start("run-sync", "review:sync");
            run.signal.addEventListener("abort", () => run.finish(), { once: true });
            run.stop();
            expect(vi.getTimerCount()).toBe(1); // retention only
        });

        it("a deadline outcome frame is an error, not cancelled", () => {
            vi.useFakeTimers();
            const run = start("run-frame", "review:frame");
            vi.advanceTimersByTime(IDLE_RUN_TIMEOUT_MS + 1);
            expect(stopOutcomeFrame(run)).toContain('"type":"error"');
        });
    });
});


describe("bounded stream resources", () => {
    it("refuses a replay gap instead of silently delivering an incomplete answer", () => {
        const run = start();
        for (let i = 0; i < 40; i++) run.write(`data: ${"x".repeat(64 * 1024)}\n\n`);
        const stale = fakeResponse();
        attachStreamRunSse(stale as unknown as Response, run, 1);
        expect(stale.writableEnded).toBe(true);
        expect(stale.chunks.join("")).toContain("stream_replay_unavailable");
        const recent: string[] = [];
        run.subscribe(run.seq - 10, { write: line => { recent.push(line); }, end() {} });
        expect(recent.length).toBe(11);
        expect(Buffer.byteLength(recent.join(""))).toBeLessThan(MAX_REPLAY_BYTES);
    });

    it("waits for drain, then delivers queued chunks in order", () => {
        const run = start();
        const res = new EventEmitter() as EventEmitter & Record<string, any>;
        const chunks: string[] = [];
        res.setHeader = res.flushHeaders = () => {};
        res.end = vi.fn(); res.destroy = vi.fn();
        res.write = vi.fn((line: string) => { chunks.push(line); return chunks.length > 1; });
        attachStreamRunSse(res as unknown as Response, run);
        run.write("data: first\n\n"); run.write("data: second\n\n");
        run.finish();
        expect(chunks).toHaveLength(1); expect(res.end).not.toHaveBeenCalled();
        res.emit("drain");
        expect(chunks).toHaveLength(2); expect(chunks[1]).toContain("second");
        expect(res.end).toHaveBeenCalledOnce();
        expect(res.listenerCount("drain")).toBe(0);
    });

    it("disconnects a slow reader within a bounded queue without aborting the run", () => {
        const run = start();
        const res = new EventEmitter() as EventEmitter & Record<string, any>;
        res.setHeader = res.flushHeaders = res.end = () => {};
        res.write = vi.fn(() => false); res.destroy = vi.fn();
        attachStreamRunSse(res as unknown as Response, run);
        for (let i = 0; i < 10; i++) run.write(`data: ${"x".repeat(MAX_SUBSCRIBER_QUEUE_BYTES / 4)}\n\n`);
        expect(res.write).toHaveBeenCalledOnce();
        expect(res.destroy).toHaveBeenCalledOnce();
        expect(run.signal.aborted).toBe(false);
        expect(res.listenerCount("drain")).toBe(0);
    });

    describe("a reader reattaching to a long answer", () => {
        // A socket as Node gives one: write() returns false once 16 KiB are
        // buffered, and "drain" fires when the client has read them.
        function socketResponse() {
            const res = new EventEmitter() as EventEmitter & Record<string, any>;
            const chunks: string[] = [];
            let buffered = 0;
            res.chunks = chunks;
            res.setHeader = res.flushHeaders = () => {};
            res.end = vi.fn(); res.destroy = vi.fn();
            res.write = vi.fn((chunk: string) => {
                chunks.push(chunk);
                buffered += Buffer.byteLength(chunk);
                return buffered < 16 * 1024;
            });
            res.read = () => {
                while (buffered > 0) {
                    buffered = 0;
                    res.emit("drain");
                }
            };
            return res;
        }
        const frame = (i: number) => `data: ${String(i).padStart(8, "0")}${"x".repeat(8 * 1024 - 16)}\n\n`;
        const ids = (chunks: string[]) => chunks.map((chunk) => Number(/^id: (\d+)/.exec(chunk)?.[1]));

        it("receives the whole replay past 320 KiB, then the live answer", () => {
            const run = start();
            for (let i = 1; i <= 50; i++) run.write(frame(i));
            expect(50 * 8 * 1024).toBeGreaterThan(320 * 1024);

            const res = socketResponse();
            attachStreamRunSse(res as unknown as Response, run, 1);
            expect(res.destroy).not.toHaveBeenCalled();
            res.read();
            expect(ids(res.chunks)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));

            run.write(frame(51));
            run.finish();
            res.read();
            expect(ids(res.chunks).at(-1)).toBe(51);
            expect(res.end).toHaveBeenCalledOnce();
            expect(res.destroy).not.toHaveBeenCalled();
        });

        it("receives the full 2 MiB replay", () => {
            const run = start();
            for (let i = 1; i <= 400; i++) run.write(frame(i));
            const retained = Math.floor(MAX_REPLAY_BYTES / (Buffer.byteLength(frame(1)) + 32));
            const first = run.seq - retained + 1;

            const res = socketResponse();
            attachStreamRunSse(res as unknown as Response, run, first);
            res.read();
            expect(res.destroy).not.toHaveBeenCalled();
            expect(res.chunks.join("")).not.toContain("stream_replay_unavailable");
            expect(ids(res.chunks)).toEqual(Array.from({ length: retained }, (_, i) => first + i));
            expect(Buffer.byteLength(res.chunks.join(""))).toBeGreaterThan(MAX_REPLAY_BYTES - 16 * 1024);
        });

        it("still drops a reader that stops reading once the live queue is full", () => {
            const run = start();
            for (let i = 1; i <= 50; i++) run.write(frame(i));
            const res = socketResponse();
            attachStreamRunSse(res as unknown as Response, run, 1);
            // The reader never drains: the replay waits, and live frames pile
            // up behind it until they pass the per-reader ceiling.
            const live = Math.ceil(MAX_SUBSCRIBER_QUEUE_BYTES / (8 * 1024)) + 1;
            for (let i = 0; i < live; i++) run.write(frame(51 + i));
            expect(res.destroy).toHaveBeenCalledOnce();
            expect(run.signal.aborted).toBe(false);
            expect(res.listenerCount("drain")).toBe(0);
        });
    });

    it("evicts the oldest frames once a run holds its frame-count ceiling", () => {
        const run = start();
        for (let i = 0; i < MAX_REPLAY_FRAMES + 5; i++) run.write(`data: ${i}\n\n`);
        const seen: string[] = [];
        run.subscribe(6, { write: (line) => { seen.push(line); }, end() {} });
        expect(seen).toHaveLength(MAX_REPLAY_FRAMES);
        expect(seen[0]).toMatch(/^id: 6\n/);
        const stale = fakeResponse();
        attachStreamRunSse(stale as unknown as Response, run, 5);
        expect(stale.chunks.join("")).toContain("stream_replay_unavailable");
    });

    it("stops a run with reason capacity when one frame is over the per-frame ceiling", () => {
        const run = start();
        expect(run.write(`data: ${"x".repeat(MAX_STREAM_FRAME_BYTES)}\n\n`)).toBe(false);
        expect(run.stopReason).toBe("capacity");
        expect(run.signal.aborted).toBe(true);
    });

    it("tells a subscriber past the per-run ceiling that the replay is unavailable", () => {
        const run = start();
        run.write("data: one\n\n");
        for (let i = 0; i < MAX_STREAM_SUBSCRIBERS; i++) {
            run.subscribe(1, { write: () => {}, end() {} });
        }
        const extra = fakeResponse();
        attachStreamRunSse(extra as unknown as Response, run, 1);
        expect(extra.chunks.join("")).toContain("stream_replay_unavailable");
        expect(extra.writableEnded).toBe(true);
    });

    it("disconnects a reader whose socket stays blocked for 30 seconds", () => {
        vi.useFakeTimers();
        const run = start();
        const res = new EventEmitter() as EventEmitter & Record<string, any>;
        res.setHeader = res.flushHeaders = res.end = () => {};
        res.write = vi.fn(() => false); res.destroy = vi.fn();
        attachStreamRunSse(res as unknown as Response, run);
        run.write("data: one\n\n");
        vi.advanceTimersByTime(29_999);
        expect(res.destroy).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(res.destroy).toHaveBeenCalledOnce();
        expect(run.signal.aborted).toBe(false);
    });

    it("tells a full registry apart from a run already generating under the key", () => {
        const first = start("run-a", "chat:a");
        expect(startStreamRun({ id: "run-a2", key: "chat:a", userId: "u1", forcedStopFrames })).toBeNull();
        expect(streamRunRefusal("chat:a")).toBe("in_progress");
        for (let i = 1; i < MAX_STREAM_RUNS; i++) start(`run-${i}`, `chat:${i}`);
        expect(startStreamRun({ id: "run-x", key: "chat:x", userId: "u1", forcedStopFrames })).toBeNull();
        expect(streamRunRefusal("chat:x")).toBe("capacity");
        expect(streamRunRefusal("chat:a")).toBe("in_progress");
        first.finish();
        expect(startStreamRun({ id: "run-y", key: "chat:y", userId: "u1", forcedStopFrames })).not.toBeNull();
    });
});
