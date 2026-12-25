// The worker half of runs: the `agent.run` job that generates a run's turns
// (its first, and each that takes remote agents' results in), and the sweep
// that starts due schedules and keeps run states honest.
import {
    chatsWithReadyRemoteResults,
    countOpenRemoteTasks,
    purgeDeliveredRemoteTasks,
    remoteResultsMessage,
    returnTakenRemoteResults,
    takeReadyRemoteResults,
    touchReadyRemoteResults,
    type RemoteTaskRow,
} from "../../lib/a2a/remoteTasks";
import { answerExcerptOf, settleRunsForChat } from "../../lib/agentRunChats";
import { AppError } from "../../lib/appError";
import { ID_FILTER_BATCH_SIZE } from "../../lib/batchedQuery";
import type { DbJob } from "../../lib/dbq/types";
import { log } from "../../lib/log";
import { reportError } from "../../lib/observability/sentry";
import type { Db } from "../../lib/supabase";
import { runUnattendedChatTurn } from "../chat/chat.service";
import { startDueSchedules } from "./runs.schedules";
import { RUN_WAIT_TTL_MS, expireRun, runOwnerEmail, type AgentRunRow } from "./runs.store";
import { wakeChatForRemoteResults } from "./runs.wake";

/**
 * The longest a run's turn may generate. Shorter than the job queue's stale
 * threshold (lib/dbq/runner.ts STALE_SECONDS, 10 minutes), so a live turn is
 * never handed to a second worker.
 */
export const RUN_TURN_DEADLINE_MS = 9 * 60_000;

/** How often a generating run checks whether it was cancelled. */
const CANCEL_POLL_MS = 5_000;

/** A run still marked running this long after it started lost its worker. */
const STALE_RUNNING_MS = 20 * 60_000;

/** A run still queued this long after it was queued (made or woken) lost its job. */
const STALE_QUEUED_MS = 60 * 60_000;

async function finishRun(
    db: Db,
    runId: string,
    update: Partial<AgentRunRow> & { status: AgentRunRow["status"] },
): Promise<void> {
    const now = new Date().toISOString();
    // Keep the start of the answer on the run, so lists need not read it.
    const answer_excerpt = update.assistant_message_id
        ? await answerExcerptOf(db, update.assistant_message_id).catch(() => {
              log.warn("runs", "reading a run's answer for its excerpt failed", { runId });
              return null;
          })
        : undefined;
    const { error } = await db
        .from("agent_runs")
        .update({
            ...(update.status === "waiting_for_user" || update.status === "waiting_for_agents" ? {} : { finished_at: now }),
            ...(answer_excerpt === undefined ? {} : { answer_excerpt }),
            ...update,
            updated_at: now,
        })
        // Cancelled while generating: the person's decision stands.
        .eq("id", runId)
        .eq("status", "running");
    if (error) throw error;
}

/**
 * Generate a run's next turn: its first, from its prompt, or one that takes
 * in the results remote agents sent back to its chat. Claims the run (queued
 * → running) first, so a duplicate delivery, or a retry after the turn
 * began, does nothing: a turn that may have written into the chat is never
 * generated twice. Any failure after the claim fails the run instead of
 * retrying it.
 */
export async function handleAgentRun(db: Db, job: DbJob): Promise<Record<string, unknown>> {
    const runId = typeof job.payload.runId === "string" ? job.payload.runId : null;
    if (!runId) return { skipped: "no_run" };
    const startedAt = new Date().toISOString();
    const { data, error } = await db
        .from("agent_runs")
        .update({ status: "running", started_at: startedAt, updated_at: startedAt })
        .eq("id", runId)
        .eq("status", "queued")
        .select("*");
    if (error) throw error;
    const run = (data ?? [])[0] as AgentRunRow | undefined;
    if (!run) return { skipped: "not_queued" };

    // A run that has answered before (or was started for results) is woken
    // by results: they are taken now, each by one run only.
    const firstTurn = !run.assistant_message_id && run.source !== "remote_agents";
    let taken: RemoteTaskRow[] = [];
    let cancelled = false;
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), RUN_TURN_DEADLINE_MS);
    const cancelPoll = setInterval(() => {
        void db
            .from("agent_runs")
            .select("status")
            .eq("id", runId)
            .maybeSingle()
            .then(
                ({ data: current }) => {
                    if (current && current.status !== "running") {
                        cancelled = true;
                        controller.abort();
                    }
                },
                // A missed poll is retried in five seconds.
                () => undefined,
            );
    }, CANCEL_POLL_MS);
    // Results this turn took but did not bring into the chat go back for a
    // later turn, unless the person cancelled the run.
    const giveBack = async () => {
        if (!taken.length || cancelled) return;
        await returnTakenRemoteResults(
            db,
            runId,
            taken.map((row) => row.id),
        );
        taken = [];
    };
    try {
        let prompt = run.prompt;
        let source: AgentRunRow["source"] = run.source;
        if (!firstTurn) {
            taken = await takeReadyRemoteResults(db, run.chat_id, run.id, run.user_id);
            if (!taken.length) {
                // Another run took them: go back to waiting, as the chat says.
                await finishRun(db, runId, { status: "waiting_for_agents" });
                await settleRunsForChat(db, run.chat_id);
                return { skipped: "no_results" };
            }
            prompt = remoteResultsMessage(taken);
            source = "remote_agents";
        }

        const outcome = await runUnattendedChatTurn(db, {
            userId: run.user_id,
            userEmail: await runOwnerEmail(db, run.user_id),
            chatId: run.chat_id,
            prompt,
            model: run.schedule_id ? await scheduleModel(db, run.schedule_id) : null,
            timeZone: run.schedule_id ? await scheduleTimeZone(db, run.schedule_id) : null,
            source,
            signal: controller.signal,
            turnStartedAt: startedAt,
        });
        // A turn refused before it stored anything leaves the results it
        // took for a later turn.
        const storedNothing = (outcome.status === "failed" || outcome.status === "stopped") && !outcome.assistantMessageId;
        if (storedNothing) await giveBack();
        taken = [];
        switch (outcome.status) {
            case "completed":
                // Done, unless its chat still waits for remote agents.
                await finishRun(db, runId, {
                    status: (await countOpenRemoteTasks(db, run.chat_id)) > 0 ? "waiting_for_agents" : "completed",
                    assistant_message_id: outcome.assistantMessageId,
                });
                break;
            case "waiting_for_user": {
                const now = Date.now();
                await finishRun(db, runId, {
                    status: "waiting_for_user",
                    assistant_message_id: outcome.assistantMessageId,
                    waiting_since: new Date(now).toISOString(),
                    expires_at: new Date(now + RUN_WAIT_TTL_MS).toISOString(),
                });
                break;
            }
            case "failed":
                if (!firstTurn && BUSY_CODES.has(outcome.code)) {
                    // The person started a turn first: the run waits on, and
                    // the end of that turn wakes it again.
                    await finishRun(db, runId, { status: "waiting_for_agents" });
                    break;
                }
                await finishRun(db, runId, {
                    status: "failed",
                    error_code: outcome.code,
                    assistant_message_id: outcome.assistantMessageId,
                });
                break;
            case "stopped":
                if (!cancelled)
                    await finishRun(db, runId, {
                        status: "failed",
                        error_code: "deadline",
                        assistant_message_id: outcome.assistantMessageId,
                    });
                break;
        }
        // Results that came back while this turn generated are taken in now.
        await wakeChatForRemoteResults(db, run.chat_id).catch(() =>
            log.warn("runs", "wake after run turn failed", { runId }),
        );
        return { status: outcome.status };
    } catch (thrown) {
        const failureError = new AppError("runs.turn_failed", "A run's turn failed", { cause: thrown });
        reportError(failureError, { tags: { component: "agent-runs", stage: "turn" } });
        log.warn("runs", "run turn failed", { runId });
        // Taken results are returned unless the turn stored its message.
        // When that cannot be read now, they stay delivered and the sweep
        // returns them once it can (recoverResultsOfFailedRuns).
        if (taken.length && !(await resultsMessageStored(db, run.chat_id, startedAt).catch(() => true)))
            await giveBack().catch(() => log.warn("runs", "returning taken results failed", { runId }));
        await finishRun(db, runId, { status: "failed", error_code: "internal_error" });
        return { status: "failed" };
    } finally {
        clearTimeout(deadline);
        clearInterval(cancelPoll);
    }
}

/** Refusals that only mean another turn got to the chat first. */
const BUSY_CODES: ReadonlySet<string> = new Set(["chat_busy", "turn_in_progress"]);

/** How long after a run failed the sweep still looks for results it lost. */
const RECOVER_RESULTS_WINDOW_MS = 24 * 60 * 60_000;

/** Failures after which the run may hold results it never stored in its chat. */
const UNCERTAIN_FAILURE_CODES = ["internal_error", "worker_lost"];

/**
 * Results a failed run took but never stored in its chat (its worker was
 * lost, or its turn threw and the check whether it stored them failed too)
 * go back for a later turn. Whether they were stored is read from the chat,
 * so results that reached it are never taken in twice. Returns how many
 * results went back.
 */
async function recoverResultsOfFailedRuns(db: Db, now: Date): Promise<number> {
    const since = new Date(now.getTime() - RECOVER_RESULTS_WINDOW_MS).toISOString();
    let recovered = 0;
    // Every failure in the window is looked at, a page at a time: a run whose
    // results went back stays a failure, so a sweep that read only the newest
    // would never reach an older one before it left the window.
    for (let offset = 0; ; offset += ID_FILTER_BATCH_SIZE) {
        const { data: runs, error } = await db
            .from("agent_runs")
            .select("id, chat_id, started_at")
            .eq("status", "failed")
            .in("error_code", UNCERTAIN_FAILURE_CODES)
            .gte("finished_at", since)
            .order("finished_at", { ascending: false })
            .order("id", { ascending: true })
            .range(offset, offset + ID_FILTER_BATCH_SIZE - 1);
        if (error) throw error;
        if (!runs?.length) break;
        recovered += await recoverResultsOfRuns(db, runs);
        if (runs.length < ID_FILTER_BATCH_SIZE) break;
    }
    return recovered;
}

async function recoverResultsOfRuns(
    db: Db,
    runs: { id: unknown; chat_id: unknown; started_at: unknown }[],
): Promise<number> {
    const { data: rows, error: rowsError } = await db
        .from("a2a_remote_tasks")
        .select("id, delivered_run_id, delivered_at")
        .eq("status", "delivered")
        .in(
            "delivered_run_id",
            runs.map((run) => run.id as string),
        );
    if (rowsError) throw rowsError;
    let recovered = 0;
    for (const run of runs) {
        if (typeof run.started_at !== "string") continue;
        const startedAt = Date.parse(run.started_at);
        // Only the rows the failed turn took: an earlier turn of the run
        // delivered its own (and stored them) before this turn started.
        const ids = (rows ?? [])
            .filter(
                (row) =>
                    row.delivered_run_id === run.id &&
                    typeof row.delivered_at === "string" &&
                    Date.parse(row.delivered_at) >= startedAt,
            )
            .map((row) => row.id as string);
        if (!ids.length) continue;
        if (await resultsMessageStored(db, run.chat_id as string, run.started_at)) continue;
        await returnTakenRemoteResults(db, run.id as string, ids);
        recovered += ids.length;
    }
    return recovered;
}

/** Whether a turn since `since` stored remote agents' results in the chat. */
async function resultsMessageStored(db: Db, chatId: string, since: string): Promise<boolean> {
    const { data, error } = await db
        .from("chat_messages")
        .select("id")
        .eq("chat_id", chatId)
        .eq("origin", "remote_results")
        .gte("created_at", since)
        .limit(1);
    if (error) throw error;
    return (data ?? []).length > 0;
}

async function scheduleColumn(db: Db, scheduleId: string, column: "model" | "time_zone"): Promise<string | null> {
    const { data, error } = await db.from("agent_run_schedules").select(column).eq("id", scheduleId).maybeSingle();
    if (error) throw error;
    const value = (data as Record<string, unknown> | null)?.[column];
    return typeof value === "string" ? value : null;
}
const scheduleModel = (db: Db, id: string) => scheduleColumn(db, id, "model");
const scheduleTimeZone = (db: Db, id: string) => scheduleColumn(db, id, "time_zone");

/** The job ran out of attempts before it could claim its run. */
export async function markAgentRunFailed(db: Db, job: DbJob): Promise<void> {
    const runId = typeof job.payload.runId === "string" ? job.payload.runId : null;
    if (!runId) return;
    const now = new Date().toISOString();
    await db
        .from("agent_runs")
        .update({ status: "failed", error_code: "job_failed", finished_at: now, updated_at: now })
        .eq("id", runId)
        .eq("status", "queued");
}

/**
 * Once a minute: start due schedules, expire runs that waited too long,
 * settle waiting runs whose chat no longer waits, wake chats whose remote
 * agents' results were not taken in yet, and fail runs whose worker or job
 * was lost.
 */
export async function runAgentRunSweep(db: Db, now: Date = new Date()): Promise<Record<string, number>> {
    const schedules = await startDueSchedules(db, now);

    const { data: expiring, error: expiringError } = await db
        .from("agent_runs")
        .select("id")
        .eq("status", "waiting_for_user")
        .lte("expires_at", now.toISOString())
        .limit(200);
    if (expiringError) throw expiringError;
    for (const run of expiring ?? []) await expireRun(db, run.id as string);

    const { data: waiting, error: waitingError } = await db
        .from("agent_runs")
        .select("chat_id")
        .in("status", ["waiting_for_user", "waiting_for_agents"])
        .order("updated_at", { ascending: true })
        .limit(200);
    if (waitingError) throw waitingError;
    let settled = 0;
    for (const chatId of new Set((waiting ?? []).map((run) => run.chat_id as string))) {
        settled += await settleRunsForChat(db, chatId);
    }

    // A missed wake (a process that died between a result and its run) is
    // caught here; each chat is woken at most once per sweep.
    let woken = 0;
    for (const chatId of await chatsWithReadyRemoteResults(db, 50)) {
        if ((await wakeChatForRemoteResults(db, chatId)) === "woken") woken += 1;
        // Not now (the chat waits for its person, say): other chats first next time.
        else await touchReadyRemoteResults(db, chatId);
    }
    const purgedRemoteTasks = await purgeDeliveredRemoteTasks(db, now.getTime());

    const stale = async (status: "running" | "queued", column: "started_at" | "updated_at", ageMs: number, code: string) => {
        const nowIso = now.toISOString();
        const { data, error } = await db
            .from("agent_runs")
            .update({ status: "failed", error_code: code, finished_at: nowIso, updated_at: nowIso })
            .eq("status", status)
            .lt(column, new Date(now.getTime() - ageMs).toISOString())
            .select("id");
        if (error) throw error;
        return data?.length ?? 0;
    };
    const lostRunning = await stale("running", "started_at", STALE_RUNNING_MS, "worker_lost");
    const lostQueued = await stale("queued", "updated_at", STALE_QUEUED_MS, "job_lost");
    const recoveredResults = await recoverResultsOfFailedRuns(db, now);

    return {
        schedulesStarted: schedules.started,
        schedulesSkipped: schedules.skipped,
        schedulesFailed: schedules.failed,
        expired: expiring?.length ?? 0,
        settled,
        woken,
        purgedRemoteTasks,
        lostRunning,
        lostQueued,
        recoveredResults,
    };
}
