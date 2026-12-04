import type { Response } from "express";
import { streamRunDeadlines } from "./runtimeConfig";

/**
 * Server-owned streaming runs.
 *
 * A *run* is a unit of generation the server owns rather than the HTTP
 * response that asked for it. Before this module existed, generation lived
 * inside its request: the SSE socket closing (a refresh, a closed tab, a
 * dropped connection) aborted the work. Now the route registers a run, writes
 * frames into the run's buffer instead of the socket, and any number of
 * responses attach to it: the original request, a reload, a second tab. A
 * response attaching late gets the buffered frames replayed from the sequence
 * number it last saw, then tails the live ones. Closing a response detaches it
 * and nothing else; only `stop()` (an explicit Stop endpoint) aborts the work.
 *
 * Frames keep their wire form (`data: <json>\n\n`) and gain an SSE `id:` line
 * carrying the sequence number, which is what a client sends back as `from`
 * when it reconnects.
 *
 * A run is identified two ways: by `id` (what a client resumes) and by `key`
 * (what may only have one run at a time — `chat:<chatId>` for an assistant
 * turn, `review:<reviewId>` for a tabular generation). The surface that owns
 * the run keeps its own state in the opaque `meta` object.
 *
 * Scope: one process. A run lives in this process's memory, so a resume has to
 * reach the replica that is generating (single replica, or sticky routing). A
 * finished run is kept for a short grace period so a client that reconnects
 * just after the end still receives the terminal frames.
 */

export const FINISHED_RUN_RETENTION_MS = 60_000;
export const MAX_REPLAY_BYTES = 2 * 1024 * 1024;
export const MAX_REPLAY_FRAMES = 10_000;
export const MAX_STREAM_FRAME_BYTES = 256 * 1024;
export const MAX_STREAM_REGISTRY_BYTES = 128 * 1024 * 1024;
export const MAX_STREAM_RUNS = 256;
export const MAX_STREAM_SUBSCRIBERS = 8;
/**
 * What may pile up live behind one reader that does not keep up. The replay
 * a reader is sent on attaching is not counted: it is bounded by the run's own
 * MAX_REPLAY_BYTES.
 */
export const MAX_SUBSCRIBER_QUEUE_BYTES = 256 * 1024;
let registryBytes = 0;
/**
 * Defaults for the two run deadlines (see `streamRunDeadlines` in
 * runtimeConfig.ts for the env overrides). The idle deadline catches a hung
 * provider or tool: useful model progress and data frames re-arm it, while
 * transport keep-alives do not. The lifetime is a backstop for a
 * run that emits forever.
 */
export const MAX_RUN_LIFETIME_MS = 4 * 60 * 60_000;
export const IDLE_RUN_TIMEOUT_MS = 5 * 60_000;

/** Why a run was stopped. Only "user" is an explicit cancel. */
export type StreamStopReason = "user" | "idle" | "max_lifetime" | "capacity";

/** The terminal SSE records for a run that hit one of its deadlines. */
export function deadlineMessage(reason: Exclude<StreamStopReason, "user">): string {
    return reason === "capacity"
        ? "The stream reached its resource limit. Reload the saved result or try a smaller request."
        : reason === "idle"
        ? "The request timed out because it stopped responding. Please try again."
        : "The request ran longer than the maximum allowed time and was stopped.";
}

export function deadlineFrames(reason: Exclude<StreamStopReason, "user">): string[] {
    return [
        `data: ${JSON.stringify({
            type: "error",
            message: deadlineMessage(reason),
            safe_to_display: true,
        })}\n\n`,
        "data: [DONE]\n\n",
    ];
}

/**
 * The outcome record a route writes after it unwinds from an abort: `cancelled`
 * for an explicit Stop, an error for a deadline. (A route writes `[DONE]`
 * itself.)
 */
export function stopOutcomeFrame(
    run: { readonly stopReason: StreamStopReason | null } | null | undefined,
): string {
    return !run || run.stopReason === null || run.stopReason === "user"
        ? `data: ${JSON.stringify({ type: "cancelled" })}\n\n`
        : deadlineFrames(run.stopReason)[0];
}
/**
 * How long a STOPPED run may take to finish on its own before the registry
 * finishes it. `stop()` only aborts the signal; the route is expected to unwind,
 * persist its partial and call `finish()`. A route that never does (a provider
 * or tool call that ignores the abort, a throw before the route's try/finally)
 * would otherwise hold the key forever, and every later send into that chat or
 * review would answer 409 until the process restarted.
 */
export const STOPPED_RUN_GRACE_MS = 30_000;

/**
 * Whether a buffered frame is still worth replaying to a client that attaches
 * later. Always true unless the writer said otherwise.
 */
type ReplayPredicate = () => boolean;

type Frame = { seq: number; line: string; replay: ReplayPredicate; bytes: number };

export type StreamRunSubscriber = {
    write: (chunk: string) => void | boolean;
    end: () => void;
};

export type StreamRunWriteOptions = {
    /**
     * Replay this frame to a late subscriber only while the predicate holds.
     * The frame still fans out LIVE to everyone attached when it is written —
     * this only governs the replay a later `subscribe` performs. Transient
     * state (a spinner, a "generating" cell that has since gone terminal) is
     * worth announcing as it happens and misleading to replay afterwards.
     */
    replay?: ReplayPredicate;
};

export type StreamRun<Meta = Record<string, unknown>> = {
    readonly id: string;
    /** What may only have one run at a time, e.g. `chat:<id>`, `review:<id>`. */
    readonly key: string;
    readonly userId: string;
    /** Surface-owned state. Opaque here. */
    readonly meta: Meta;
    readonly startedAt: number;
    /** Aborted by `stop()` only. Hand this to the model call. */
    readonly signal: AbortSignal;
    readonly seq: number;
    readonly finished: boolean;
    readonly stopped: boolean;
    /** Why `stop()` was called; null while the run has not been stopped. */
    readonly stopReason: StreamStopReason | null;
    /**
     * Append one SSE record (`data: ...\n\n`) and fan it out. A COMMENT line
     * (one starting with `:`) is fanned out live but neither buffered nor
     * numbered — it is a keep-alive, not content.
     */
    write: (line: string, opts?: StreamRunWriteOptions) => boolean;
    /** Mark useful progress which does not need a client-facing frame. */
    touch: () => void;
    /** The work is over: end every attached response and start the retention clock. */
    finish: () => void;
    /**
     * Abort the work. The route decides what to persist. `reason` defaults to
     * an explicit user cancel; the registry's own deadlines pass theirs.
     */
    stop: (reason?: StreamStopReason) => void;
    /**
     * Replay frames with `seq >= from` (skipping any whose replay predicate no
     * longer holds), then tail. The subscriber is ended when the run finishes.
     * Returns the detach function.
     */
    subscribe: (from: number, subscriber: StreamRunSubscriber) => () => void;
};

type RunRecord<Meta> = StreamRun<Meta> & {
    frames: Map<number, Frame>;
    replayBytes: number;
    subscribers: Set<StreamRunSubscriber>;
    controller: AbortController;
    retention: ReturnType<typeof setTimeout> | null;
    lifetime: ReturnType<typeof setTimeout> | null;
    idle: ReturnType<typeof setTimeout> | null;
    grace: ReturnType<typeof setTimeout> | null;
};

/** The registry is meta-agnostic; each caller casts back to its own shape. */
type StoredRun = RunRecord<unknown>;

const runs = new Map<string, StoredRun>();
const runsByKey = new Map<string, StoredRun>();

const alwaysReplay: ReplayPredicate = () => true;

function frameChunk(frame: Frame): string {
    return `id: ${frame.seq}\n${frame.line}`;
}

function remove(run: StoredRun) {
    registryBytes -= run.replayBytes;
    run.replayBytes = 0;
    run.frames.clear();
    if (run.retention) clearTimeout(run.retention);
    if (run.lifetime) clearTimeout(run.lifetime);
    if (run.grace) clearTimeout(run.grace);
    if (run.idle) clearTimeout(run.idle);
    runs.delete(run.id);
    if (runsByKey.get(run.key) === run) runsByKey.delete(run.key);
}

/**
 * Register a run under `key`. Returns null when a run is still generating
 * under that key: two concurrent writers on one chat thread interleave their
 * rows, and two concurrent generations on one review fight over its cells, so
 * the server refuses the one that did not know. Also returns null when the
 * registry is full; `streamRunRefusal` tells the two apart.
 *
 * A FINISHED run keeps its key entry until the retention window closes (that
 * is how a client reconnecting just after the end still finds the terminal
 * frames), but it never blocks a successor.
 */
export function startStreamRun<Meta = Record<string, unknown>>(args: {
    id: string;
    key: string;
    userId: string;
    meta?: Meta;
    /**
     * Terminal SSE records to emit when a stopped route does not unwind during
     * the grace period. The owning surface supplies its own wire contract; the
     * registry only guarantees that readers see those records before EOF.
     */
    forcedStopFrames: readonly string[];
}): StreamRun<Meta> | null {
    if (streamRunRefusal(args.key) === "in_progress") return null;
    for (const retained of runs.values()) {
        if (retained.finished && registryFull()) remove(retained);
    }
    if (registryFull()) return null;
    const controller = new AbortController();
    let seq = 0;
    let finished = false;
    let stopped = false;
    let stopReason: StreamStopReason | null = null;
    const deadlines = streamRunDeadlines();
    const armIdle = () => {
        if (run.idle) clearTimeout(run.idle);
        run.idle = setTimeout(() => run.stop("idle"), deadlines.idleMs);
        run.idle.unref?.();
    };
    const run: RunRecord<Meta> = {
        id: args.id,
        key: args.key,
        userId: args.userId,
        meta: (args.meta ?? ({} as Meta)) as Meta,
        startedAt: Date.now(),
        signal: controller.signal,
        get seq() {
            return seq;
        },
        get finished() {
            return finished;
        },
        get stopped() {
            return stopped;
        },
        get stopReason() {
            return stopReason;
        },
        frames: new Map(),
        replayBytes: 0,
        subscribers: new Set(),
        controller,
        retention: null,
        lifetime: null,
        idle: null,
        grace: null,
        touch() {
            if (!finished && !stopped) armIdle();
        },
        write(line: string, opts?: StreamRunWriteOptions) {
            if (finished) return false;
            const bytes = Buffer.byteLength(line) + 32;
            if (bytes > MAX_STREAM_FRAME_BYTES) {
                run.stop("capacity");
                return false;
            }
            // Transport keep-alives do not prove useful work is progressing.
            if (!line.startsWith(":")) run.touch();
            // SSE COMMENT lines (`: tool-wait`) are not records: they carry
            // no payload, exist only to stop an intermediary idling the
            // connection out, and mean nothing to a client that arrives
            // later. Fan them out live, but never buffer or number them —
            // otherwise a Word turn waiting on a client tool call would
            // replay hundreds of comments to a reattaching pane and push
            // every real frame's sequence number along with them.
            if (line.startsWith(":")) {
                for (const subscriber of [...run.subscribers]) {
                    try {
                        if (subscriber.write(line) === false) run.subscribers.delete(subscriber);
                    } catch {
                        run.subscribers.delete(subscriber);
                    }
                }
                return true;
            }
            seq += 1;
            const frame = { seq, line, replay: opts?.replay ?? alwaysReplay, bytes };
            while (run.frames.size && (run.replayBytes + bytes > MAX_REPLAY_BYTES || run.frames.size >= MAX_REPLAY_FRAMES || registryBytes + bytes > MAX_STREAM_REGISTRY_BYTES)) {
                const removed = run.frames.values().next().value!;
                run.frames.delete(removed.seq);
                run.replayBytes -= removed.bytes;
                registryBytes -= removed.bytes;
            }
            if (registryBytes + bytes > MAX_STREAM_REGISTRY_BYTES) {
                run.stop("capacity");
                return false;
            }
            run.frames.set(frame.seq, frame);
            run.replayBytes += bytes;
            registryBytes += bytes;
            const chunk = frameChunk(frame);
            for (const subscriber of [...run.subscribers]) {
                try {
                    if (subscriber.write(chunk) === false) run.subscribers.delete(subscriber);
                } catch {
                    run.subscribers.delete(subscriber);
                }
            }
            return true;
        },
        finish() {
            if (finished) return;
            finished = true;
            for (const subscriber of [...run.subscribers]) {
                try {
                    subscriber.end();
                } catch {
                    /* the response is gone either way */
                }
            }
            run.subscribers.clear();
            if (run.lifetime) clearTimeout(run.lifetime);
            run.lifetime = null;
            if (run.idle) clearTimeout(run.idle);
            run.idle = null;
            if (run.grace) clearTimeout(run.grace);
            run.grace = null;
            run.retention = setTimeout(() => remove(run), FINISHED_RUN_RETENTION_MS);
            run.retention.unref?.();
        },
        stop(reason: StreamStopReason = "user") {
            if (finished || stopped) return;
            stopped = true;
            stopReason = reason;
            if (run.lifetime) clearTimeout(run.lifetime);
            run.lifetime = null;
            if (run.idle) clearTimeout(run.idle);
            run.idle = null;
            controller.abort();
            if (finished) return;
            // The route owns the orderly ending; this is the disorderly one.
            // Whatever it is still awaiting, the key is free again after the
            // grace period and attached readers get their terminal frame.
            run.grace = setTimeout(() => {
                const frames =
                    reason === "user"
                        ? args.forcedStopFrames
                        : deadlineFrames(reason);
                for (const frame of frames) run.write(frame);
                run.finish();
            }, STOPPED_RUN_GRACE_MS);
            run.grace.unref?.();
        },
        subscribe(from: number, subscriber: StreamRunSubscriber) {
            if (run.subscribers.size >= MAX_STREAM_SUBSCRIBERS || (run.frames.size && run.frames.values().next().value!.seq > 1 && from < run.frames.values().next().value!.seq)) {
                subscriber.write(`data: ${JSON.stringify({ type: "error", code: "stream_replay_unavailable", message: "This stream can no longer be replayed. Reload the saved result.", safe_to_display: true })}\n\n`);
                subscriber.end();
                return () => {};
            }
            for (const frame of run.frames.values()) {
                if (frame.seq >= from && frame.replay() && subscriber.write(frameChunk(frame)) === false) {
                    subscriber.end();
                    return () => {};
                }
            }
            if (finished) {
                subscriber.end();
                return () => {};
            }
            run.subscribers.add(subscriber);
            return () => {
                run.subscribers.delete(subscriber);
            };
        },
    };
    run.lifetime = setTimeout(() => run.stop("max_lifetime"), deadlines.maxMs);
    run.lifetime.unref?.();
    armIdle();
    runs.set(run.id, run as StoredRun);
    runsByKey.set(run.key, run as StoredRun);
    return run;
}

function registryFull() {
    return runs.size >= MAX_STREAM_RUNS || registryBytes >= MAX_STREAM_REGISTRY_BYTES;
}

/**
 * Why `startStreamRun` would refuse a run under `key` now: another run is
 * still generating under it, or this process holds as many runs as it can.
 * Ask straight after the refusal, before awaiting anything.
 */
export function streamRunRefusal(key: string): "in_progress" | "capacity" | null {
    const current = runsByKey.get(key);
    if (current && !current.finished) return "in_progress";
    return registryFull() ? "capacity" : null;
}

/**
 * The answer for a run refused because this process holds as many runs as it
 * can. Nothing was generated, so the client may send it again shortly.
 */
export const STREAM_CAPACITY_REFUSAL = {
    status: 429,
    code: "server_busy",
    detail: "Mike is answering too many requests right now. Try again in a minute.",
} as const;

/** The run with this id, generating or retained. */
export function getStreamRun<Meta = Record<string, unknown>>(
    id: string,
): StreamRun<Meta> | undefined {
    return runs.get(id) as StreamRun<Meta> | undefined;
}

/**
 * The run registered under this key: the one generating, or — within the
 * retention window — the one that just ended. Callers that must distinguish
 * the two (a "is something running right now" report) check `finished`.
 */
export function getActiveStreamRun<Meta = Record<string, unknown>>(
    key: string,
): StreamRun<Meta> | null {
    return (runsByKey.get(key) as StreamRun<Meta> | undefined) ?? null;
}

/**
 * Stream a run into an Express response as SSE, from `from` onwards, and end
 * the response when the run finishes. Closing the response only detaches.
 *
 * Returns the same `{ signal, write, finish }` shape `openAssistantSse` gives
 * the streaming routes, so a route that starts a run drives the generation
 * through the run without changing anything else: `write` buffers and fans
 * out, `signal` is the run's (Stop, not socket close), `finish` ends the run.
 *
 * `include`, when given, is asked about every chunk this response would
 * receive (replayed and live) and a chunk it rejects is not sent to THIS
 * response. A run's frames are written for the user who started it; an
 * observer whose access is narrower passes the surface's own filter here.
 * Sequence numbers are untouched, so a filtered reader resumes with `from`
 * exactly as an unfiltered one does.
 */
export function attachStreamRunSse(
    res: Response,
    run: StreamRun<unknown>,
    from = 1,
    include?: (chunk: string) => boolean,
): {
    signal: AbortSignal;
    write: (line: string, opts?: StreamRunWriteOptions) => boolean;
    finish: () => void;
} {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    let ended = false;
    let blocked = false;
    let finishing = false;
    // Live chunks waiting, counted against MAX_SUBSCRIBER_QUEUE_BYTES.
    let queuedBytes = 0;
    // The replay sent on attaching, queued ahead of every live chunk. It is
    // bounded by the run's MAX_REPLAY_BYTES, so it is not counted above: a
    // reader that reattaches to a long answer must not be dropped for it.
    let replayQueuedBytes = 0;
    let replaying = true;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const queue: string[] = [];
    let detach = () => {};
    const close = () => {
        if (ended) return;
        ended = true;
        queue.length = 0;
        queuedBytes = 0;
        replayQueuedBytes = 0;
        clearTimeout(stallTimer);
        res.off("drain", drain);
        detach();
    };
    const watchStall = () => {
        if (stallTimer) return;
        stallTimer = setTimeout(() => { close(); res.destroy(); }, 30_000);
        stallTimer.unref?.();
    };
    const drain = () => {
        if (ended) return;
        blocked = false;
        clearTimeout(stallTimer);
        stallTimer = undefined;
        while (queue.length && !blocked) {
            const chunk = queue.shift()!;
            if (replayQueuedBytes > 0) replayQueuedBytes -= Buffer.byteLength(chunk);
            else queuedBytes -= Buffer.byteLength(chunk);
            blocked = res.write(chunk) === false;
        }
        if (blocked) watchStall();
        if (!blocked && !queue.length && finishing) { close(); res.end(); }
    };
    res.on("drain", drain);
    res.on("close", close);
    detach = run.subscribe(from, {
        write: (chunk) => {
            if (ended || res.writableEnded) return false;
            if (include && !include(chunk)) return true;
            if (!blocked) {
                blocked = res.write(chunk) === false;
                if (blocked) watchStall();
                return true;
            }
            const bytes = Buffer.byteLength(chunk);
            if (replaying) {
                queue.push(chunk);
                replayQueuedBytes += bytes;
                return true;
            }
            if (queuedBytes + bytes > MAX_SUBSCRIBER_QUEUE_BYTES) {
                close();
                res.destroy();
                return false;
            }
            queue.push(chunk);
            queuedBytes += bytes;
            return true;
        },
        end: () => {
            finishing = true;
            if (!blocked && !queue.length && !ended) { close(); res.end(); }
        },
    });
    replaying = false;
    // subscribe can close synchronously while replaying.
    if (ended) detach();

    return {
        signal: run.signal,
        write: run.write,
        finish: run.finish,
    };
}

/** Test hook: forget every run. */
export function resetStreamRunsForTests() {
    for (const run of [...runs.values()]) remove(run);
    runsByKey.clear();
}
