"use client";

import { useEffect, useId, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowDownLeft, ArrowUpRight, CalendarClock, MessageSquare, Timer } from "lucide-react";
import { PillButtonUI, pillButtonUIClassName } from "@mike/ui";
import { ResultMarkdown } from "@/app/components/assistant/AgentAuthoredMessage";
import { SkeletonLine } from "@/app/components/shared/TablePrimitive";
import { getChat, type AgentRun } from "@/app/lib/mikeApi";
import { notifyError } from "@/app/lib/userFacingError";
import { formatAutomationTime } from "@/app/components/settings/automation/automationFormat";
import { summarizeRunChat, type RunPreview } from "./runPreview";
import { RunStatusText } from "./RunStatusText";
import { isRunActive, runChatHref, runDuration, runFailureReason, runSourceLabel } from "./runStatus";

const OPERATION = "runs.preview";

/** The icon for where a run came from. */
export function RunSourceIcon({ source, className }: { source: AgentRun["source"]; className?: string }) {
  const Icon = source === "schedule" ? CalendarClock : source === "a2a" ? ArrowDownLeft : ArrowUpRight;
  return <Icon aria-hidden="true" className={className ?? "h-3.5 w-3.5 shrink-0 text-gray-400"} />;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-5">
      <h3 className="mb-1.5 text-xs font-medium text-gray-500">{title}</h3>
      {children}
    </section>
  );
}

/**
 * What the run was asked: one quiet line, so the answer comes first, and the
 * whole prompt on demand.
 */
function Asked({ prompt }: { prompt: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="mt-4">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full min-w-0 items-center gap-1.5 rounded text-left text-xs text-gray-500 hover:text-gray-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
      >
        <span className="shrink-0 font-medium">Asked</span>
        {!open && <span className="min-w-0 truncate text-gray-400">{prompt}</span>}
      </button>
      <p
        id={id}
        hidden={!open}
        className="mt-1 whitespace-pre-line text-sm text-gray-700 [overflow-wrap:anywhere]"
      >
        {prompt}
      </p>
    </div>
  );
}

/** A long answer opens clipped, with a way to read all of it. */
function Answer({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const long = text.length > 900 || text.split("\n").length > 14;
  return (
    <div>
      <div
        id={id}
        // Clipped text keeps its links out of the tab order.
        inert={long && !open}
        className={`text-sm leading-relaxed text-gray-900 [overflow-wrap:anywhere] [&_p]:my-1.5 [&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-1.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_a]:underline [&_h1]:font-medium [&_h2]:font-medium [&_h3]:font-medium [&_pre]:whitespace-pre-wrap ${long && !open ? "max-h-72 overflow-hidden [mask-image:linear-gradient(to_bottom,black_80%,transparent)]" : ""}`}
      >
        <ResultMarkdown text={text} />
      </div>
      {long && (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen((value) => !value)}
          className="mt-1 rounded text-xs text-gray-600 underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
        >
          {open ? "Show less" : "Show the whole answer"}
        </button>
      )}
    </div>
  );
}

function PreviewBody({ run, preview }: { run: AgentRun; preview: RunPreview }) {
  const reason = runFailureReason(run);
  const decision = preview.decision;
  if (run.status === "waiting_for_user") {
    return (
      <Section title="Needs your decision">
        {decision?.kind === "approval" ? (
          <>
            <p className="text-sm text-gray-900 [overflow-wrap:anywhere]">
              Mike paused before running <span className="font-medium">{decision.title}</span> on{" "}
              {decision.connectorName}
              {decision.account ? ` as ${decision.account}` : ""}.
            </p>
            {decision.argumentsText && (
              <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-gray-100/80 px-2.5 py-2 font-mono text-xs text-gray-700 [overflow-wrap:anywhere]">
                {decision.argumentsText}
              </pre>
            )}
          </>
        ) : decision?.kind === "questions" && decision.questions.length > 0 ? (
          <ul className="list-disc space-y-1 pl-5 text-sm text-gray-900 [overflow-wrap:anywhere]">
            {decision.questions.map((question, index) => (
              <li key={index}>{question}</li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-gray-900">Mike is waiting for you in this run&apos;s chat.</p>
        )}
        <p className="mt-2 text-xs text-gray-500">
          {decision?.kind === "approval"
            ? "Approve or decline it in the run's chat; the run then carries on."
            : "Answer in the run's chat; the run then carries on."}
          {run.expires_at && ` It waits until ${formatAutomationTime(run.expires_at)}.`}
        </p>
      </Section>
    );
  }
  if (reason) {
    return (
      <Section title="What went wrong">
        <p className="text-sm text-red-700">{reason}</p>
      </Section>
    );
  }
  if (run.status === "queued" || run.status === "running") {
    return (
      <Section title="Progress">
        <p className="text-sm text-gray-500">{run.status === "queued" ? "Waiting to start…" : "Working on it…"}</p>
      </Section>
    );
  }
  if (run.status === "waiting_for_agents") {
    return (
      <Section title="Progress">
        <p className="text-sm text-gray-500">Waiting for the agents it delegated to. Their answers come back to its chat.</p>
      </Section>
    );
  }
  return (
    <Section title="Answer">
      {preview.answer ? <Answer text={preview.answer} /> : <p className="text-sm text-gray-500">No answer was written.</p>}
    </Section>
  );
}

function PreviewSkeleton() {
  return (
    <div aria-hidden="true" className="mt-5 flex flex-col gap-2">
      <SkeletonLine className="w-20" />
      <SkeletonLine className="w-full" />
      <SkeletonLine className="w-5/6" />
      <SkeletonLine className="w-2/3" />
    </div>
  );
}

/**
 * The selected run: what it was asked, what it did, and what it found or
 * waits for. Its chat is where anything is answered; this only reads it.
 */
export function RunPreviewPanel({
  run,
  onCancel,
  asPage = false,
}: {
  run: AgentRun;
  onCancel: (run: AgentRun) => void;
  /** On a phone the preview is the page, with its actions in reach at the bottom. */
  asPage?: boolean;
}) {
  const [state, setState] = useState<{ key: string; preview: RunPreview | null; failed: boolean } | null>(null);
  // A preview belongs to the run and to the point it had reached: a run that
  // moves on (polled by the page) is read again.
  const key = `${run.id}:${run.status}:${run.assistant_message_id ?? ""}`;
  const chatGone = run.error_code === "chat_unavailable";

  // Bumped by "Try again" to read the chat once more.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (chatGone) return;
    let cancelled = false;
    getChat(run.chat_id)
      .then((chat) => {
        if (!cancelled) setState({ key, preview: summarizeRunChat(chat.messages, run.assistant_message_id), failed: false });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setState({ key, preview: null, failed: true });
        notifyError(error, { action: "load this run", operation: OPERATION });
      });
    return () => {
      cancelled = true;
    };
  }, [attempt, chatGone, key, run.chat_id, run.assistant_message_id]);

  const current = state?.key === key ? state : null;
  const title = run.chat_title ?? "Untitled run";
  const duration = runDuration(run);
  const waiting = run.status === "waiting_for_user";

  const actions = (
    <>
      {!chatGone && (
        <Link
          href={runChatHref(run)}
          className={pillButtonUIClassName({ tone: waiting ? "black" : "white", size: "sm" })}
        >
          <MessageSquare aria-hidden="true" className="h-3.5 w-3.5" />
          {waiting ? "Open chat to decide" : "Open chat"}
        </Link>
      )}
      {isRunActive(run.status) && (
        <PillButtonUI tone="white" size="sm" onClick={() => onCancel(run)} aria-label={`Cancel ${title}`}>
          Cancel run
        </PillButtonUI>
      )}
    </>
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className={`min-h-0 flex-1 overflow-y-auto ${asPage ? "px-3 pb-4 pt-1" : "px-5 pb-5 pt-4"}`}>
        <RunStatusText run={run} live />
        <h2 className="mt-1.5 font-serif text-lg font-medium text-gray-900 [overflow-wrap:anywhere]">{title}</h2>
        <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500">
          <span className="inline-flex min-w-0 items-center gap-1 [overflow-wrap:anywhere]">
            <RunSourceIcon source={run.source} />
            {runSourceLabel(run)}
          </span>
          <span>{formatAutomationTime(run.created_at)}</span>
          {duration && (
            <span className="inline-flex items-center gap-1">
              <Timer aria-hidden="true" className="h-3.5 w-3.5 text-gray-400" />
              {duration}
            </span>
          )}
        </div>

        <Asked key={run.id} prompt={run.prompt} />

        {chatGone ? (
          <Section title="What went wrong">
            <p className="text-sm text-red-700">{runFailureReason(run)}</p>
          </Section>
        ) : current?.preview ? (
          <PreviewBody run={run} preview={current.preview} />
        ) : current?.failed ? (
          <Section title="Preview">
            <p className="text-sm text-gray-500">Mike couldn&apos;t load this run&apos;s chat.</p>
            <PillButtonUI tone="white" size="xs" className="mt-2" onClick={() => {
                setState(null);
                setAttempt((value) => value + 1);
              }}>
              Try again
            </PillButtonUI>
          </Section>
        ) : (
          <PreviewSkeleton />
        )}

        {current?.preview && current.preview.steps.length > 0 && (
          <Section title="Steps">
            <ul className="flex flex-col gap-1.5">
              {current.preview.steps.map((step, index) => (
                <li key={index} className="flex items-start gap-2.5 text-sm text-gray-700">
                  <span
                    aria-hidden="true"
                    className={`mt-1.5 size-1.5 shrink-0 rounded-full ${step.failed ? "bg-red-600" : "bg-gray-300"}`}
                  />
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {step.label}
                    {step.count > 1 && <span className="text-gray-400"> ×{step.count}</span>}
                    {step.failed && <span className="sr-only"> (failed)</span>}
                  </span>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {!asPage && <div className="mt-5 flex flex-wrap gap-1.5">{actions}</div>}
      </div>
      {asPage && (
        <div className="flex shrink-0 flex-wrap gap-1.5 border-t border-gray-200/70 px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 [&>*]:h-9 [&>*]:flex-1">
          {actions}
        </div>
      )}
    </div>
  );
}
