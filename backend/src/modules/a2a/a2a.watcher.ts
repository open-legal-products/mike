// The remote task watcher: runs in the worker and waits, for every chat, on
// the tasks the assistant handed to remote agents (lib/a2a/remoteTasks.ts).
//
// It hears about a task the way the agent offers:
//
//   push    the agent POSTs to Mike's webhook (a2a.routes.ts), which makes
//           the row due; the watcher then reads the task. A pushed task is
//           still read every ten minutes, in case a push was lost.
//   stream  the watcher holds the agent's task stream (SubscribeToTask) open
//           and reads the task when the stream reports a change, opening it
//           again when it ends.
//   poll    neither offered: the task is read with a growing interval.
//
// What a stream event or a push says is never used as the result: the task
// is read with GetTask, through the agent's own endpoint and credential.
// When the task is final or asks for something, its row is ready and the
// chat is woken (runs.wake.ts). Every row is claimed with a lease, so each
// is watched by one process, and a process that dies lets go of its rows
// when the lease runs out: waiting survives restarts and deploys.
import { agentForRemoteTask, a2aAuthHeaders, withA2aCredentials } from "../../lib/a2a/agents";
import { A2aRemoteError, awaitA2aTaskChange, cancelA2aTask, getA2aTask, isSettledState } from "../../lib/a2a/client";
import { A2aSignInRequiredError } from "../../lib/a2a/oauth";
import {
    PUSH_SAFETY_CHECK_MS,
    claimDueRemoteTasks,
    markRemoteTaskReady,
    pollDelayMs,
    recordRemoteTaskCheck,
    releaseRemoteTaskLeases,
    renewRemoteTaskLease,
    type RemoteTaskRow,
} from "../../lib/a2a/remoteTasks";
import { AppError } from "../../lib/appError";
import { asReportableError } from "../../lib/httpError";
import { log } from "../../lib/log";
import { createPollFailureGate } from "../../lib/observability/pollFailureGate";
import { reportError } from "../../lib/observability/sentry";
import type { Db } from "../../lib/supabase";
import { wakeChatForRemoteResults } from "../runs/runs.service";

/** How often the watcher looks for due rows. */
export const WATCH_TICK_MS = 5_000;
/** Rows one process watches at once (each stream holds a connection). */
const MAX_WATCHED = 50;
/** How long a claim holds; renewed while a stream is open. */
const LEASE_MS = 2 * 60_000;
/** A stream is opened again after this, so a silently dead one is noticed. */
const STREAM_HOLD_MS = 9 * 60_000;
/** A stream that ends sooner than this was cut, not done: wait before the next. */
const SHORT_STREAM_MS = 10_000;

const iso = (ms: number) => new Date(ms).toISOString();

async function ready(db: Db, row: RemoteTaskRow, state: string, text: string): Promise<void> {
    if (!(await markRemoteTaskReady(db, row.id, { state, text }))) return;
    log.info("a2a", "remote task ready", { rowId: row.id, state });
    await wakeChatForRemoteResults(db, row.chat_id);
}

/** Look at one claimed row until it is ready or handed back with its next check. */
export async function watchRemoteTask(
    db: Db,
    row: RemoteTaskRow,
    signal: AbortSignal,
    now: number = Date.now(),
): Promise<void> {
    const agent = await agentForRemoteTask(db, row);
    if (!agent) {
        // Removed, or moved to another endpoint: its credential may no longer
        // be sent where the task is.
        await ready(
            db,
            row,
            "canceled",
            "The agent was removed or changed in Mike, so Mike stopped waiting for this task.",
        );
        return;
    }
    if (Date.parse(row.expires_at) <= now) {
        const expiredHeaders = await a2aAuthHeaders(db, agent).catch(() => null);
        if (expiredHeaders)
            await cancelA2aTask(row.endpoint_url, expiredHeaders, row.remote_task_id).catch(() => undefined);
        await ready(db, row, "expired", "");
        return;
    }
    try {
        const headers = await a2aAuthHeaders(db, agent);
        let shortStream = false;
        if (row.delivery === "stream") {
            const opened = Date.now();
            const hold = AbortSignal.any([signal, AbortSignal.timeout(STREAM_HOLD_MS)]);
            const renew = setInterval(() => {
                void renewRemoteTaskLease(db, row.id, LEASE_MS).catch(() => undefined);
            }, LEASE_MS / 2);
            try {
                await awaitA2aTaskChange(row.endpoint_url, headers, row.remote_task_id, hold);
            } catch (error) {
                // A stream the agent refuses or drops: the task is read below.
                if (signal.aborted) throw error;
            } finally {
                clearInterval(renew);
            }
            if (signal.aborted) return;
            shortStream = Date.now() - opened < SHORT_STREAM_MS;
        }
        const outcome = await withA2aCredentials(
            db,
            agent,
            (current) => getA2aTask(row.endpoint_url, current, row.remote_task_id, signal),
            headers,
        );
        if (isSettledState(outcome.state)) {
            await ready(db, row, outcome.state, outcome.text);
            return;
        }
        const delay =
            row.delivery === "push"
                ? PUSH_SAFETY_CHECK_MS
                : row.delivery === "stream" && !shortStream
                  ? 0
                  : pollDelayMs(row.check_count);
        await recordRemoteTaskCheck(db, row, {
            state: outcome.state,
            nextCheckAt: iso(Date.now() + delay),
        });
    } catch (error) {
        if (signal.aborted) return;
        if (error instanceof A2aSignInRequiredError) {
            await ready(
                db,
                row,
                "auth-required",
                `Mike is no longer signed in to ${agent.name}. Sign in to it again in Settings > Automation, then ask about this task again.`,
            );
            return;
        }
        if (error instanceof A2aRemoteError && (error.rpcCode === 401 || error.rpcCode === 403)) {
            await ready(db, row, "auth-required", "The agent refused Mike's credentials.");
            return;
        }
        if (error instanceof A2aRemoteError && error.rpcCode === -32001) {
            await ready(db, row, "failed", "The agent no longer knows this task.");
            return;
        }
        // Unreachable for now: try again later; the task expires eventually.
        log.warn("a2a", "remote task check failed", { rowId: row.id });
        await recordRemoteTaskCheck(db, row, {
            nextCheckAt: iso(Date.now() + pollDelayMs(row.check_count)),
        });
    }
}

export type RemoteTaskWatcher = { stop(): Promise<void> };

/** One report per failure class: an unreachable database fails every tick alike. */
const claimFailures = createPollFailureGate({
    label: "[a2a-watcher]",
    baseDelayMs: WATCH_TICK_MS,
    maxDelayMs: 60_000,
});

/** Start watching due rows in this process; `stop` lets go of them. */
export function startRemoteTaskWatcher(db: Db): RemoteTaskWatcher {
    const controller = new AbortController();
    const watching = new Map<string, Promise<void>>();
    let ticking = false;
    const tick = async () => {
        if (ticking || controller.signal.aborted || !claimFailures.ready()) return;
        ticking = true;
        try {
            const rows = await claimDueRemoteTasks(db, Math.min(MAX_WATCHED - watching.size, 20), LEASE_MS);
            claimFailures.success();
            for (const row of rows) {
                if (watching.has(row.id)) continue;
                const work = watchRemoteTask(db, row, controller.signal)
                    .catch((thrown) => {
                        const error = new AppError("a2a.remote_task_watch_failed", "Watching a remote task failed", {
                            cause: thrown,
                        });
                        reportError(error, { tags: { component: "a2a-watcher" } });
                    })
                    .finally(() => watching.delete(row.id));
                watching.set(row.id, work);
            }
        } catch (thrown) {
            const error = asReportableError(thrown);
            if (claimFailures.failure(error).report) reportError(error, { tags: { component: "a2a-watcher" } });
        } finally {
            ticking = false;
        }
    };
    const timer = setInterval(() => void tick(), WATCH_TICK_MS);
    timer.unref();
    void tick();
    return {
        async stop() {
            clearInterval(timer);
            controller.abort();
            const held = [...watching.keys()];
            await Promise.allSettled([...watching.values()]);
            await releaseRemoteTaskLeases(db, held).catch(() => undefined);
        },
    };
}
