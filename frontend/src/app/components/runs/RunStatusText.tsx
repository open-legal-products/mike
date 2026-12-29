import type { AgentRun, AgentRunStatus } from "@/app/lib/mikeApi";
import { runStatusLabel } from "./runStatus";

const DOT_CLASS: Record<AgentRunStatus, string> = {
  queued: "bg-blue-600/60",
  running: "bg-blue-600 motion-safe:animate-pulse",
  waiting_for_user: "bg-amber-500",
  waiting_for_agents: "bg-blue-600/60",
  completed: "bg-gray-300",
  failed: "bg-red-600",
  canceled: "bg-gray-300",
  expired: "bg-gray-300",
};

const TEXT_CLASS: Partial<Record<AgentRunStatus, string>> = {
  waiting_for_user: "font-medium text-amber-700",
  failed: "text-red-700",
  running: "text-blue-700",
};

/**
 * A run's status in plain words, with a dot that tells them apart at a
 * glance. `live` announces a change politely to screen readers: for the one
 * run being looked at, whose status polling can change without focus moving.
 */
export function RunStatusText({
  run,
  className = "text-sm",
  live = false,
}: {
  run: Pick<AgentRun, "status">;
  className?: string;
  live?: boolean;
}) {
  return (
    <span
      {...(live ? { role: "status" } : {})}
      className={`inline-flex items-center gap-1.5 ${TEXT_CLASS[run.status] ?? "text-gray-700"} ${className}`}
    >
      <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${DOT_CLASS[run.status]}`} />
      {runStatusLabel(run.status)}
    </span>
  );
}
