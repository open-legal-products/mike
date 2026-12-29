import type { AgentRun, AgentRunStatus } from "@/app/lib/mikeApi";

const STATUS_LABELS: Record<AgentRunStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting_for_user: "Waiting for you",
  waiting_for_agents: "Waiting for remote agents",
  completed: "Completed",
  failed: "Failed",
  canceled: "Cancelled",
  expired: "Expired",
};

/** Plain words for why a run failed; codes the server sends are static. */
const FAILURE_REASONS: Record<string, string> = {
  deadline: "It took too long and was stopped.",
  empty_response: "The model returned nothing.",
  chat_unavailable: "Its chat is no longer available to you.",
  worker_lost: "It stopped unexpectedly.",
  job_lost: "It never started.",
  job_failed: "It could not start.",
  enqueue_failed: "It could not start.",
  model_required: "No model is chosen. Pick one in a chat, or on the schedule in Settings > Automation.",
  model_unavailable: "Its model is no longer available.",
  missing_api_key: "Its model has no API key in this workspace.",
  turn_failed: "The answer could not be completed.",
  internal_error: "Something went wrong.",
  chat_busy: "Its chat was busy with another answer.",
  turn_in_progress: "Its chat was busy with another answer.",
  turn_refused: "Mike could not start its answer.",
};

export function runStatusLabel(status: AgentRunStatus): string {
  return STATUS_LABELS[status];
}

export function runFailureReason(run: Pick<AgentRun, "status" | "error_code">): string | null {
  if (run.status === "expired") return "Nothing in it will run any more.";
  if (run.status !== "failed") return null;
  return (run.error_code && FAILURE_REASONS[run.error_code]) || "Something went wrong.";
}

/** Not finished yet: it can still be cancelled. */
export function isRunActive(status: AgentRunStatus): boolean {
  return isRunMoving(status) || status === "waiting_for_user" || status === "waiting_for_agents";
}

/**
 * Generating now, so worth watching closely. A run waiting for remote
 * agents changes on its own too, but may take hours.
 */
export function isRunMoving(status: AgentRunStatus): boolean {
  return status === "queued" || status === "running";
}

/** Where the run's chat opens. */
export function runChatHref(run: Pick<AgentRun, "chat_id" | "project_id">): string {
  return run.project_id
    ? `/projects/${run.project_id}/assistant/chat/${run.chat_id}`
    : `/assistant/chat/${run.chat_id}`;
}

export function runSourceLabel(run: Pick<AgentRun, "source" | "source_name">): string {
  if (run.source === "schedule") return run.source_name ? `Schedule: ${run.source_name}` : "A deleted schedule";
  if (run.source === "remote_agents") return "Results from remote agents you delegated to";
  return run.source_name ? `Incoming agent: ${run.source_name}` : "An incoming agent whose token was revoked";
}

/** Who started the run, in a few words for the list beside its icon. */
export function runSourceName(run: Pick<AgentRun, "source" | "source_name">): string {
  if (run.source === "schedule") return run.source_name ?? "A deleted schedule";
  if (run.source === "remote_agents") return "Agents you delegated to";
  return run.source_name ?? "A revoked incoming agent";
}

/** How long the run has taken, or took: "6 s", "1 min 12 s", "2 h 5 min". Null before it starts. */
export function runDuration(
  run: Pick<AgentRun, "started_at" | "finished_at">,
  now: Date = new Date(),
): string | null {
  if (!run.started_at) return null;
  const start = new Date(run.started_at).getTime();
  const end = run.finished_at ? new Date(run.finished_at).getTime() : now.getTime();
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes} min ${seconds % 60} s` : `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

/** The day a run belongs under in the list: "Today", "Yesterday", or its date. */
export function runDayLabel(value: string, now: Date = new Date()): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Earlier";
  if (localDayKey(date) === localDayKey(now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (localDayKey(date) === localDayKey(yesterday)) return "Yesterday";
  return date.toLocaleDateString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "short",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

/** The time of day a run was created, "08:00" in the viewer's locale. */
export function runTimeLabel(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** Runs in order, under the day each was created. */
export function groupRunsByDay<T extends Pick<AgentRun, "created_at">>(
  runs: readonly T[],
  now: Date = new Date(),
): { label: string; runs: T[] }[] {
  const groups: { label: string; runs: T[] }[] = [];
  for (const run of runs) {
    const label = runDayLabel(run.created_at, now);
    const last = groups.at(-1);
    if (last?.label === label) last.runs.push(run);
    else groups.push({ label, runs: [run] });
  }
  return groups;
}
