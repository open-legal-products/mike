// Waking a chat when remote agents' results come back (lib/a2a/remoteTasks.ts).
//
// Results are taken in by a run's turn, never in the middle of another turn
// and never past an unanswered question: they wait while a turn generates in
// the chat (the person's own, or a run's) and while its latest answer asks
// the person something, and are taken in together as soon as neither holds.
// The run whose chat waits for remote agents is the one woken; a chat with
// no open run (the person delegated in an ordinary chat) gets a new run.
//
// Every caller may race: the watcher when a result arrives, the end of every
// turn in the chat (the agent.wake_chat job), and the runs sweep. One open
// run per chat (a partial unique index) and conditional updates keep it to
// one turn.
import { hasReadyRemoteResults, readyRemoteResults } from "../../lib/a2a/remoteTasks";
import { chatActivity, settleRunsForChat } from "../../lib/agentRunChats";
import type { DbJob } from "../../lib/dbq/types";
import { enqueueDbJob } from "../../lib/dbq/enqueue";
import type { Db } from "../../lib/supabase";
import { AGENT_RUN_JOB, ACTIVE_RUN_STATUSES, runOwnerEmail, startAgentRun, type AgentRunRow } from "./runs.store";

export type WakeOutcome =
    /** No results wait in the chat. */
    | "nothing"
    /** A turn generates in the chat, or its latest answer waits for the person. */
    | "busy"
    /** The run that waited for the agents was queued again, or a new one started. */
    | "woken"
    /** The person cannot start a run now (limits, account deletion); retried by the sweep. */
    | "deferred";

function runTitle(names: string[]): string {
    const unique = [...new Set(names)];
    return `Results from ${unique.slice(0, 3).join(", ")}${unique.length > 3 ? " and others" : ""}`;
}

/** After a run in the chat failed, results wait this long before the next try. */
export const WAKE_RETRY_AFTER_FAILURE_MS = 15 * 60_000;

export async function wakeChatForRemoteResults(db: Db, chatId: string, now: number = Date.now()): Promise<WakeOutcome> {
    if (!(await hasReadyRemoteResults(db, chatId))) return "nothing";
    await settleRunsForChat(db, chatId);
    if ((await chatActivity(db, chatId, now)).state !== "idle") return "busy";

    const { data: latest, error } = await db
        .from("agent_runs")
        .select("*")
        .eq("chat_id", chatId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
    if (error) throw error;
    const newest = latest as AgentRunRow | null;
    // A run that just failed (no model chosen, a refused turn) would fail
    // again at once: the results wait, and the person's next turn or a
    // later sweep takes them in.
    if (newest?.status === "failed" && now - Date.parse(newest.updated_at) < WAKE_RETRY_AFTER_FAILURE_MS)
        return "deferred";
    const run = newest && ACTIVE_RUN_STATUSES.includes(newest.status) ? newest : null;
    const ready = await readyRemoteResults(db, chatId);
    if (run) {
        // A run takes in only what its own person delegated; the others'
        // results wait until the chat has no open run.
        if (run.status !== "waiting_for_agents" || !ready.some((row) => row.user_id === run.user_id)) return "busy";
        const now = new Date().toISOString();
        const { data: requeued, error: requeueError } = await db
            .from("agent_runs")
            .update({ status: "queued", updated_at: now })
            .eq("id", run.id)
            .eq("status", "waiting_for_agents")
            .select("id");
        if (requeueError) throw requeueError;
        if (!requeued?.length) return "busy";
        // One job per turn: the key names the requeue, since the job of the
        // run's previous turn may still be finishing and would swallow a key
        // naming only the run. The queued → running claim keeps it to one turn.
        try {
            await enqueueDbJob(db, {
                kind: AGENT_RUN_JOB,
                payload: { runId: run.id },
                dedupeKey: `agent.run:${run.id}:${now}`,
                maxAttempts: 3,
            });
        } catch (enqueueError) {
            // Without its job the run would hold the chat as queued: it waits
            // for the agents again, unless something claimed it meanwhile.
            await db
                .from("agent_runs")
                .update({ status: "waiting_for_agents", updated_at: new Date().toISOString() })
                .eq("id", run.id)
                .eq("status", "queued")
                .eq("updated_at", now)
                .then(
                    () => undefined,
                    () => undefined,
                );
            throw enqueueError;
        }
        return "woken";
    }

    // The person handed the tasks off in a chat no run owns.
    const first = ready[0];
    if (!first) return "nothing";
    const started = await startAgentRun(db, {
        owner: { userId: first.user_id, orgId: first.org_id },
        userEmail: await runOwnerEmail(db, first.user_id),
        prompt: runTitle(ready.map((row) => row.agent_name)),
        source: "remote_agents",
        title: "",
        projectId: null,
        chatId,
    });
    if (started.ok) return "woken";
    if (started.kind === "error") throw started.error;
    // Another start won the race (busy), or the person is at a limit.
    return started.code === "turn_in_progress" ? "busy" : "deferred";
}

/** The agent.wake_chat job: a turn in the chat finished while results waited. */
export async function handleWakeChat(db: Db, job: DbJob): Promise<Record<string, unknown>> {
    const chatId = typeof job.payload.chatId === "string" ? job.payload.chatId : null;
    if (!chatId) return { skipped: "no_chat" };
    return { outcome: await wakeChatForRemoteResults(db, chatId) };
}
