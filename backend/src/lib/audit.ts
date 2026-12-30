// Audit history of user actions -> public.audit_events (see the 20260728
// migration). Fire-and-forget by design: recording an event must NEVER throw
// or block the user-facing path — failures are reported and swallowed.

import { enqueueDbJob } from "./dbq/enqueue";
import type { Db } from "./supabase";
import { requestsActAsUser } from "./requestAccessMode";
import { AppError } from "./appError";
import { reportError } from "./observability/sentry";
import type { StreamStopReason } from "./streamRuns";

export type AuditStatus = "completed" | "cancelled" | "failed";

/**
 * The status of a chat turn that ended on its stop path: the user's Stop
 * cancels it, a stream deadline (idle, max lifetime) fails it.
 */
export function stoppedTurnAuditStatus(
  stopReason: StreamStopReason | null | undefined,
): AuditStatus {
  return stopReason && stopReason !== "user" ? "failed" : "cancelled";
}

export type AuditEventInput = {
  userId: string;
  orgId?: string | null;
  userEmail?: string | null;
  action: string;
  status?: AuditStatus;
  title?: string | null;
  surface?: string | null;
  projectId?: string | null;
  chatId?: string | null;
  documentId?: string | null;
  reviewId?: string | null;
  model?: string | null;
  detail?: Record<string, unknown> | null;
};

/**
 * The raw insert, THROWING on failure. Used by the durable job handler,
 * where a throw is the retry signal. User-facing paths go through
 * recordAudit below, which keeps the never-throw contract.
 */
export async function insertAuditEvent(
  db: Db,
  event: AuditEventInput,
): Promise<void> {
  // A signed-in user cannot write the ledger: record_audit_event stamps them
  // as the actor and checks what the event names. The secret key inserts.
  const { error } =
    requestsActAsUser()
      ? await db.rpc("record_audit_event", {
          p_user_id: event.userId,
          p_org_id: event.orgId ?? null,
          p_user_email: event.userEmail ?? null,
          p_action: event.action,
          p_status: event.status ?? "completed",
          p_title: event.title?.slice(0, 300) ?? null,
          p_surface: event.surface ?? null,
          p_project_id: event.projectId ?? null,
          p_chat_id: event.chatId ?? null,
          p_document_id: event.documentId ?? null,
          p_review_id: event.reviewId ?? null,
          p_model: event.model ?? null,
          p_detail: event.detail ?? null,
        })
      : await db.from("audit_events").insert({
    user_id: event.userId,
    org_id: event.orgId ?? null,
    user_email: event.userEmail ?? null,
    action: event.action,
    status: event.status ?? "completed",
    title: event.title?.slice(0, 300) ?? null,
    surface: event.surface ?? null,
    project_id: event.projectId ?? null,
    chat_id: event.chatId ?? null,
    document_id: event.documentId ?? null,
    review_id: event.reviewId ?? null,
    model: event.model ?? null,
    detail: event.detail ?? null,
  });
  if (error)
    throw new AppError("audit.write_failed", `[audit] insert failed: ${error.message}`, {
      cause: error,
    });
}

/** The failure as one event: its own kind, the PostgREST error as the cause. */
function auditWriteFailure(message: string, err: unknown): AppError {
  return err instanceof AppError
    ? err
    : new AppError("audit.write_failed", message, { cause: err });
}

export async function recordAudit(db: Db, event: AuditEventInput): Promise<void> {
  try {
    await insertAuditEvent(db, event);
  } catch (err) {
    // Swallowed by contract, so this is the only place a lost audit row is
    // ever seen: report it, then log the same object (the console bridge
    // knows it is already reported).
    const failure = auditWriteFailure("[audit] insert threw", err);
    reportError(failure, {
      tags: { operation: "audit.write" },
      extra: { action: event.action },
    });
    console.error("[audit] insert threw:", failure);
  }
}

/** Shape of the persisted assistant events we mine for artifact actions. */
type TurnEvent = {
  type?: string;
  filename?: string;
  document_id?: string;
  title?: string;
  skill_id?: string;
  // doc_replicated nests each produced copy under `copies` (see the
  // AssistantEvent union in chat/streaming.ts); the top-level `filename` is the
  // *source* document and there is no top-level document_id.
  copies?: Array<{
    new_filename?: string;
    document_id?: string;
    version_id?: string;
  }>;
  /** A delegation's own events: its subagent's documents are the turn's too. */
  events?: unknown[];
};

export type ChatTurnAuditBase = {
  userId: string;
  orgId?: string | null;
  userEmail?: string | null;
  chatId: string | null;
  projectId?: string | null;
  title?: string | null;
  model?: string | null;
  status?: AuditStatus;
  flags?: Record<string, unknown>;
  /**
   * Explicit surface, overriding the projectId-derived default below. Turns
   * that come from neither the web assistant nor a project — the Word add-in,
   * whose chats live in word_chats and carry no chats/projects row — set this
   * so their rows stay distinguishable in the history feed. Unset everywhere
   * else, which keeps the derived behavior exactly as it was.
   */
  surface?: string | null;
};

/**
 * Map one chat turn to the audit rows it should produce: a chat.message row
 * plus one row per artifact (generated/edited/replicated documents, applied
 * skills). Pure, so the direct path and the durable job handler cannot
 * drift apart on what a turn's audit trail looks like.
 */
export function chatTurnAuditEvents(
  base: ChatTurnAuditBase,
  events: unknown[] | null | undefined,
): AuditEventInput[] {
  const surface = base.surface ?? (base.projectId ? "project" : "assistant");
  const rows: AuditEventInput[] = [
    {
      userId: base.userId,
      orgId: base.orgId,
      userEmail: base.userEmail,
      action: "chat.message",
      status: base.status ?? "completed",
      title: base.title,
      surface,
      projectId: base.projectId ?? null,
      chatId: base.chatId,
      model: base.model,
      detail: base.flags && Object.keys(base.flags).length ? base.flags : null,
    },
  ];
  const turnEvents = ((events ?? []) as TurnEvent[]).flatMap((ev) =>
    ev?.type === "delegation" ? [ev, ...((ev.events ?? []) as TurnEvent[])] : [ev],
  );
  for (const ev of turnEvents) {
    // A single doc_replicated event can produce several copies; emit one
    // document.generated row per copy, reading the copy's own new_filename and
    // document_id rather than the (source) top-level filename / absent id.
    if (ev?.type === "doc_replicated") {
      for (const copy of ev.copies ?? []) {
        rows.push({
          userId: base.userId,
      orgId: base.orgId,
          userEmail: base.userEmail,
          action: "document.generated",
          title: copy.new_filename ?? null,
          surface,
          projectId: base.projectId ?? null,
          chatId: base.chatId,
          documentId: copy.document_id ?? null,
          model: base.model,
          detail: null,
        });
      }
      continue;
    }
    const action =
      ev?.type === "doc_created"
        ? "document.generated"
        : ev?.type === "doc_edited"
          ? "document.edited"
          : ev?.type === "skill_applied"
            ? "skill.applied"
            : null;
    if (!action) continue;
    rows.push({
      userId: base.userId,
      orgId: base.orgId,
      userEmail: base.userEmail,
      action,
      title: ev.filename ?? ev.title ?? null,
      surface,
      projectId: base.projectId ?? null,
      chatId: base.chatId,
      documentId: ev.document_id ?? null,
      model: base.model,
      detail: ev.skill_id ? { skill_id: ev.skill_id } : null,
    });
  }
  return rows;
}

/**
 * Record one chat turn directly (1 + N sequential inserts, errors swallowed
 * per row). Kept as the fallback when the durable enqueue below cannot reach
 * the database, and for the tests that pin the row mapping.
 */
export async function recordChatTurn(
  db: Db,
  base: ChatTurnAuditBase,
  events: unknown[] | null | undefined,
): Promise<void> {
  for (const event of chatTurnAuditEvents(base, events)) {
    await recordAudit(db, event);
  }
}

/**
 * Durable entry point for chat-turn audit, used by the chat routes.
 *
 * WHY: the direct path runs 1 + N sequential fire-and-forget inserts AFTER
 * the SSE stream's [DONE] is written — the most likely moment for the
 * process to be torn down — and every failed insert is silently dropped.
 * Enqueuing collapses that window to ONE small insert; the DB-queue worker
 * then performs the fan-out with retries, surviving restarts.
 *
 * At-least-once caveat: a retry after a partial fan-out can duplicate an
 * audit row. For an audit trail, a rare duplicate beats a silent gap.
 *
 * Never throws (audit must never break the user path): if the enqueue
 * itself fails, fall back to the direct path — exactly today's behavior.
 */
export async function enqueueChatTurnAudit(
  db: Db,
  base: ChatTurnAuditBase,
  events: unknown[] | null | undefined,
): Promise<void> {
  try {
    await enqueueDbJob(db, {
      kind: "audit.chat_turn",
      payload: { base, events: events ?? [] },
    });
  } catch (err) {
    // The direct path still runs, so this is a warning; if it fails too,
    // recordAudit reports the lost row itself.
    const failure = auditWriteFailure("[audit] chat-turn enqueue failed", err);
    reportError(failure, {
      level: "warning",
      tags: { component: "dbq", operation: "audit.write" },
    });
    console.error(
      "[audit] chat-turn enqueue failed; falling back to direct inserts:",
      failure,
    );
    await recordChatTurn(db, base, events);
  }
}
