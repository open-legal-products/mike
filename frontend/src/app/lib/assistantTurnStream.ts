"use client";
import { BACKEND_REPORTING_OWNER } from "@mike/client";

import { streamChatTurn } from "@/app/lib/mikeApi";
import { readSseFrames } from "@/app/lib/sse";
import { reportGatewayLimit } from "@/app/lib/errorReporting";
import { isPanelDocument } from "@/app/components/shared/types";
import {
  citationsRecordedEvent,
  isRecordingCitations,
  recordingCitationsEvent,
} from "@/app/lib/citationsRecorded";
import type { AssistantEvent, Citation } from "@/app/components/shared/types";
import type { AssistantTurnHandle } from "@/app/lib/assistantTurnTypes";
import { offerDocEdit } from "@/app/lib/docxLiveEdit";
import { notifyProjectsChanged } from "@/app/lib/projectChanges";
import type {
  ConnectorApprovalItem,
  DocEditReplay,
  WebSource,
  WorkspaceActionEvent,
} from "@mike/contracts";

/**
 * Reading an assistant turn's SSE stream into its turn record.
 *
 * This is the half of `useAssistantChat` that has nothing to do with React.
 * It exists as its own module because a turn is now server-owned: the page
 * that sent the request may be gone (a refresh, a closed tab) while the
 * server keeps generating, and the page that loads next attaches to the
 * turn by id with no hook and no request of its own. Both paths — the
 * original POST and a `GET .../turn/:id/stream` resume — feed the same
 * frame loop, and the loop writes only to the turn record; whatever a host
 * needs to do with a frame (adopt a chat id, refresh a sidebar title) goes
 * through `hooks`. The one thing it announces itself is a change the
 * assistant made to the workspace (lib/projectChanges): every page showing
 * projects needs that, whichever host is reading and even when none is.
 *
 * Frames carry SSE ids (the server's sequence numbers). The cursor keeps
 * the last one seen so a dropped connection is resumed from the next frame
 * rather than started over, and so Stop can name the turn to the server.
 */

export type TurnCursor = {
  chatId?: string;
  turnId?: string;
  /** Sequence number of the last frame applied; 0 before any. */
  lastSeq: number;
};

export function createTurnCursor(chatId?: string): TurnCursor {
  return { chatId, lastSeq: 0 };
}

export type TurnStreamHooks = {
  onChatId?: (chatId: string, assistantMessageId?: string) => void;
  onChatTitle?: (chatId: string, title: string) => void;
  onRejectedApiKey?: () => void;
  /**
   * The server sent an `error` frame; the turn is over as far as the model
   * goes. `message` is what the bubble shows; `safeToDisplay` marks a
   * configuration refusal that a re-send would repeat.
   */
  onErrorFrame?: (frame: {
    message: string;
    safeToDisplay: boolean;
    /** The backend's failure code, when the frame named one. */
    code: string | null;
    /** The id of the request that produced the frame, when it carried one. */
    requestId: string | null;
    reportingOwner?: typeof BACKEND_REPORTING_OWNER;
  }) => void;
};

/**
 * The error for a chat request the server refused before streaming. It
 * carries the status so the failure can be classified (429, 5xx), plus the
 * backend's failure shape: `code` sharpens the classification, `request_id`
 * is what a support email is worth sending, and a 4xx `detail` is written
 * for the user. Without a usable detail the message stays the API client's
 * placeholder form, which `describeError` knows not to show a user. The body
 * is read once, and a body that is not JSON is simply dropped.
 */
export async function chatRequestError(response: Response): Promise<Error> {
  const read = (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim() : null;
  let detail: string | null = null;
  let code: string | null = null;
  let reportingOwner: typeof BACKEND_REPORTING_OWNER | undefined;
  let requestId = read(response.headers.get("x-request-id"));
  // Only a JSON error body is read: anything else (an HTML proxy page, a
  // stream that never ends) is released unread so the failure still
  // surfaces promptly.
  const isJson = /json/i.test(response.headers.get("content-type") ?? "");
  try {
    if (!isJson) throw new Error("not a JSON error body");
    const body = (await response.json()) as Record<string, unknown>;
    detail = read(body?.detail);
    code = read(body?.code);
    reportingOwner = body?.reporting_owner === BACKEND_REPORTING_OWNER ? BACKEND_REPORTING_OWNER : undefined;
    requestId = read(body?.request_id) ?? requestId;
  } catch {
    try {
      await response.body?.cancel();
    } catch {
      // The connection may already be gone; the status is what matters.
    }
  }
  return Object.assign(
    new Error(
      response.status < 500 && detail ? detail : `API error: ${response.status}`,
    ),
    {
      status: response.status,
      ...(reportingOwner ? { reportingOwner } : {}),
      ...(code ? { code } : {}),
      ...(requestId ? { requestId } : {}),
    },
  );
}

function readableStreamError(value: unknown, safeToDisplay: boolean): string {
  if (safeToDisplay && typeof value === "string" && value.trim()) {
    return value.trim();
  }
  return "Sorry, something went wrong.";
}

function isConnectorApprovalItem(
  item: Record<string, unknown>,
): item is ConnectorApprovalItem {
  if (
    item.kind !== "approval" ||
    !["id", "connector_name", "tool_name", "title"].every(
      (key) => typeof item[key] === "string" && item[key].trim(),
    ) ||
    !item.arguments ||
    typeof item.arguments !== "object" ||
    Array.isArray(item.arguments) ||
    (item.account !== undefined && typeof item.account !== "string") ||
    !item.binding ||
    typeof item.binding !== "object" ||
    Array.isArray(item.binding)
  ) {
    return false;
  }
  const binding = item.binding as Record<string, unknown>;
  if (binding.type === "mcp") {
    return (
      typeof binding.connector_id === "string" &&
      !!binding.connector_id.trim() &&
      typeof binding.tool_id === "string" &&
      !!binding.tool_id.trim() &&
      (binding.connection_fingerprint === undefined ||
        (typeof binding.connection_fingerprint === "string" &&
          /^[a-f0-9]{64}$/.test(binding.connection_fingerprint)))
    );
  }
  if (binding.type === "workspace") {
    // One of Mike's own actions that waits for approval: deleting a project.
    return (
      binding.resource === "project" &&
      binding.action === "delete" &&
      typeof binding.resource_id === "string" &&
      !!binding.resource_id.trim()
    );
  }
  return (
    binding.type === "google" &&
    (binding.provider === "gmail" || binding.provider === "google-calendar" || binding.provider === "google-drive") &&
    typeof binding.grant_id === "string" &&
    !!binding.grant_id.trim() &&
    (binding.etag === undefined || typeof binding.etag === "string")
  );
}

const WORKSPACE_ACTIONS = ["list", "read", "create", "update", "delete"] as const;

/** A `workspace_action` frame as the event it records, or null if malformed. */
function parseWorkspaceAction(
  data: Record<string, unknown>,
): WorkspaceActionEvent | null {
  const action = WORKSPACE_ACTIONS.find((known) => known === data.action);
  if (data.resource !== "project" || !action) return null;
  const text = (value: unknown) =>
    typeof value === "string" && value ? value : undefined;
  const error = text(data.error);
  return {
    type: "workspace_action",
    resource: "project",
    action,
    status: data.status === "error" ? "error" : "ok",
    ...(text(data.resource_id) ? { resource_id: text(data.resource_id) } : {}),
    ...(text(data.name) ? { name: text(data.name) } : {}),
    ...(typeof data.count === "number" ? { count: data.count } : {}),
    ...(error ? { error } : {}),
    ...(text(data.approval_id) ? { approval_id: text(data.approval_id) } : {}),
  };
}

function parseWebSources(value: unknown): WebSource[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const { url, title } = (item ?? {}) as { url?: unknown; title?: unknown };
    if (typeof url !== "string" || !url) return [];
    return [{ url, ...(typeof title === "string" && title ? { title } : {}) }];
  });
}

function parseWebToolFailure(data: Record<string, unknown>) {
  return typeof data.error === "string" && data.error ? { error: data.error } : {};
}

function parseResponseDetails(
  data: Record<string, unknown>,
): Extract<AssistantEvent, { type: "response_details" }> | null {
  if (typeof data.model !== "string" || !data.model) return null;
  const usage = (data.usage ?? null) as {
    input_tokens?: unknown;
    output_tokens?: unknown;
  } | null;
  const tokens =
    usage &&
    typeof usage.input_tokens === "number" &&
    typeof usage.output_tokens === "number"
      ? { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens }
      : null;
  return {
    type: "response_details",
    model: data.model,
    ...(typeof data.reasoning === "string" && data.reasoning
      ? { reasoning: data.reasoning }
      : {}),
    ...(tokens ? { usage: tokens } : {}),
  };
}

function delegationWithId(id: unknown) {
  return (e: AssistantEvent) => e.type === "delegation" && e.delegation_id === id;
}

function parseCourtlistenerEventCases(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  return value
    .map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return null;
      }
      const row = item as Record<string, unknown>;
      return {
        cluster_id: typeof row.cluster_id === "number" ? row.cluster_id : 0,
        case_name: typeof row.case_name === "string" ? row.case_name : null,
        citation: typeof row.citation === "string" ? row.citation : null,
        dateFiled: typeof row.dateFiled === "string" ? row.dateFiled : null,
        url: typeof row.url === "string" ? row.url : null,
      };
    })
    .filter(
      (item): item is NonNullable<typeof item> => !!item && item.cluster_id > 0,
    );
}

function parseCourtlistenerCaseSearches(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  return value
    .map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return null;
      }
      const row = item as Record<string, unknown>;
      return {
        cluster_id: typeof row.cluster_id === "number" ? row.cluster_id : null,
        query: typeof row.query === "string" ? row.query : "",
        total_matches:
          typeof row.total_matches === "number" ? row.total_matches : 0,
        case_name: typeof row.case_name === "string" ? row.case_name : null,
        citation: typeof row.citation === "string" ? row.citation : null,
        error: typeof row.error === "string" ? row.error : undefined,
      };
    })
    .filter((item): item is NonNullable<typeof item> => !!item);
}

/**
 * Builds one turn's assistant message from its stream.
 *
 * Everything here writes to the turn record, never to a hook's state. The
 * hook that sent the request may have moved to another thread or unmounted
 * by the time a frame arrives, and a hook that has come back to the thread
 * renders the same record — so the record is the one place the answer lives
 * while it streams.
 */
export function createTurnEventSink(
  turn: AssistantTurnHandle,
  initialEvents: AssistantEvent[],
) {
  const eventsRef = { current: initialEvents };
  const publish = () => {
    const snapshot = [...eventsRef.current];
    turn.update((message) => ({ ...message, events: snapshot }));
  };

  /**
   * Finalize any in-flight streaming content event so the next
   * content_delta starts a fresh block. Called
   * before any non-content event is appended, so interleaved content /
   * reasoning / tool events stay in chronological order — without the
   * later content block inheriting the earlier block's accumulated text.
   */
  const finalizeStreamingContent = () => {
    const events = eventsRef.current;
    const last = events[events.length - 1];
    if (last?.type === "content" && last.isStreaming) {
      eventsRef.current = [
        ...events.slice(0, -1),
        { type: "content", text: last.text },
      ];
      publish();
    }
  };

  // If the model transitions from reasoning into content/tool without a
  // reasoning_block_end (or the events arrive out of order), the prior
  // reasoning event would otherwise stay flagged isStreaming forever.
  const finalizeStreamingReasoning = () => {
    const events = eventsRef.current;
    const last = events[events.length - 1];
    if (last?.type !== "reasoning" || !last.isStreaming) return;
    eventsRef.current = [
      ...events.slice(0, -1),
      { type: "reasoning", text: last.text },
    ];
    publish();
  };

  // Transient placeholder events (tool_call_start, thinking) fill the
  // latency gap between real SSE events so the wrapper doesn't look stuck.
  // Anytime a real event arrives, drop any streaming placeholder first.
  const isStreamingPlaceholder = (e: AssistantEvent) =>
    (e.type === "tool_call_start" || e.type === "thinking") && !!e.isStreaming;

  const cancelStreamingEvents = (events: AssistantEvent[]) =>
    events
      .filter((event) => !isStreamingPlaceholder(event))
      .map((event) => {
        if (!("isStreaming" in event) || !event.isStreaming) return event;
        const rest = { ...event };
        delete (rest as { isStreaming?: boolean }).isStreaming;
        // Text that stopped streaming is simply finished. Every other step
        // that never reported its result (a document change, a read or
        // search, a connector or CourtListener call, a subagent) may or may
        // not have happened: show it as stopped, not as done.
        if (rest.type === "content" || rest.type === "reasoning") {
          return rest as AssistantEvent;
        }
        return { ...rest, interrupted: true } as AssistantEvent;
      });

  // Stop may reach the record twice: from the control itself and from the
  // aborted request unwinding. The label goes on once.
  let cancelled = false;
  const appendCancellation = () => {
    if (cancelled) return;
    cancelled = true;
    eventsRef.current = [
      ...cancelStreamingEvents(eventsRef.current),
      { type: "content" as const, text: "Cancelled by user." },
    ];
    publish();
  };

  // A turn that failed: an error frame (which always ends the turn, including
  // the one a deadline writes), a refused request, or a connection that broke
  // for good. Nothing is still running, so no "Thinking…" line or in-progress
  // step (an edit, a replication, …) may keep spinning beside the error.
  const endStreamingAfterFailure = () => {
    eventsRef.current = cancelStreamingEvents(eventsRef.current);
    publish();
  };

  const clearStreamingPlaceholders = () => {
    const before = eventsRef.current;
    const after = before.filter((e) => !isStreamingPlaceholder(e));
    if (after.length === before.length) return;
    eventsRef.current = after;
    publish();
  };

  const pushThinkingPlaceholder = () => {
    const events = eventsRef.current;
    const last = events[events.length - 1];
    // Don't stack placeholders back-to-back; one "Thinking…" line is plenty.
    if (last && isStreamingPlaceholder(last)) return;
    eventsRef.current = [
      ...events,
      { type: "thinking" as const, isStreaming: true },
    ];
    publish();
  };

  const pushEvent = (event: AssistantEvent) => {
    finalizeStreamingContent();
    finalizeStreamingReasoning();
    // A real event, or a more specific placeholder such as
    // tool_call_start, should replace any generic "Thinking..." line.
    const next = eventsRef.current.filter((e) => !isStreamingPlaceholder(e));
    eventsRef.current = [...next, event];
    publish();
  };

  const updateMatchingEvent = (
    predicate: (e: AssistantEvent) => boolean,
    updater: (e: AssistantEvent) => AssistantEvent,
  ) => {
    const events = eventsRef.current;
    const idx = [...events]
      .map((_, i) => i)
      .reverse()
      .find((i) => predicate(events[i]));
    if (idx === undefined) return false;
    const newEvents = [...events];
    newEvents[idx] = updater(events[idx]);
    eventsRef.current = newEvents;
    publish();
    return true;
  };

  return {
    eventsRef,
    finalizeStreamingContent,
    finalizeStreamingReasoning,
    clearStreamingPlaceholders,
    endStreamingAfterFailure,
    pushThinkingPlaceholder,
    pushEvent,
    updateMatchingEvent,
    appendCancellation,
  };
}

export type TurnEventSink = ReturnType<typeof createTurnEventSink>;

/** Apply one stream's frames to the turn record until [DONE] or the signal aborts. */
export async function consumeAssistantTurnStream(
  response: Response,
  args: {
    turn: AssistantTurnHandle;
    sink: TurnEventSink;
    cursor: TurnCursor;
    signal?: AbortSignal;
    hooks?: TurnStreamHooks;
  },
): Promise<void> {
  const { turn, sink, cursor, signal } = args;
  const hooks = args.hooks ?? {};
  const {
    eventsRef,
    finalizeStreamingContent,
    finalizeStreamingReasoning,
    clearStreamingPlaceholders,
    endStreamingAfterFailure,
    pushThinkingPlaceholder,
    pushEvent,
    updateMatchingEvent,
    appendCancellation,
  } = sink;
  const updateLatestAssistantMessage = turn.update;

  for await (const frame of readSseFrames(response, {
    signal,
    onEventId: (id) => {
      const seq = Number.parseInt(id, 10);
      if (Number.isFinite(seq)) cursor.lastSeq = seq;
    },
    // The turn's stream always ends with [DONE]. Ending without it looks, to
    // this loop, exactly like a finished reply, so it is the only place the
    // cut-off can be seen at all.
    onIncomplete: () => {
      if (!signal?.aborted) reportGatewayLimit("stream-incomplete");
    },
  })) {
    const data = frame as Record<string, unknown>;

    try {
        if (data.type === "chat_id") {
          const streamed = data.chatId as string;
          const assistantMessageId =
            typeof data.assistantMessageId === "string"
              ? data.assistantMessageId
              : undefined;
          cursor.chatId = streamed;
          if (typeof data.turnId === "string") cursor.turnId = data.turnId;
          turn.identify(streamed, assistantMessageId);
          hooks.onChatId?.(streamed, assistantMessageId);
          continue;
        }

        if (data.type === "cancelled") {
          // Stop was pressed, here or in another tab. The server stores
          // the partial answer with the same label.
          appendCancellation();
          continue;
        }

        if (
          data.type === "chat_title" &&
          typeof data.chatId === "string" &&
          typeof data.title === "string"
        ) {
          hooks.onChatTitle?.(data.chatId, data.title);
          continue;
        }

        if (data.type === "content_done") {
          turn.setLoadingCitations(true);
          continue;
        }

        if (data.type === "error") {
          const safeToDisplay = data.safe_to_display === true;
          const message = readableStreamError(
            data.message,
            safeToDisplay,
          );
          // A rejected key cannot be fixed by retrying, so raise it as a
          // signal the surface can turn into "go fix your key" rather than
          // leaving it as one more line of failed-response text.
          if (data.code === "invalid_api_key") hooks.onRejectedApiKey?.();
          endStreamingAfterFailure();
          eventsRef.current = [
            ...eventsRef.current,
            {
              type: "error",
              message,
              ...(safeToDisplay ? { safe_to_display: true } : {}),
              ...(data.code === "invalid_api_key"
                ? { code: "invalid_api_key" as const }
                : {}),
            },
          ];
          const snapshot = [...eventsRef.current];
          updateLatestAssistantMessage((assistantMessage) => ({
            ...assistantMessage,
            events: snapshot,
            error: message,
          }));
          turn.setLoadingCitations(false);
          // Read defensively: the backend is adding `request_id` to error
          // frames, and older servers send neither field.
          hooks.onErrorFrame?.({
            message,
            safeToDisplay,
            ...(data.reporting_owner === BACKEND_REPORTING_OWNER ? { reportingOwner: BACKEND_REPORTING_OWNER } : {}),
            code: typeof data.code === "string" ? data.code : null,
            requestId:
              typeof data.request_id === "string" ? data.request_id : null,
          });
          continue;
        }

        if (data.type === "content_delta") {
          const text = data.text as string;

          // Real content is streaming — retire any
          // "Thinking…" / "Running…" placeholders, and
          // finalize any in-flight reasoning block so it
          // doesn't get stuck rendering as streaming.
          clearStreamingPlaceholders();
          finalizeStreamingReasoning();

          // Ensure a streaming content event exists. If
          // the last event isn't already a streaming
          // content block, start a fresh one so interleaved
          // tool/reasoning events split content naturally.
          const events = eventsRef.current;
          const lastEvent = events[events.length - 1];
          if (lastEvent?.type !== "content" || !lastEvent.isStreaming) {
            eventsRef.current = [
              ...events,
              {
                type: "content" as const,
                text,
                isStreaming: true,
              },
            ];
            const snapshot = [...eventsRef.current];
            updateLatestAssistantMessage((message) => ({
              ...message,
              events: snapshot,
            }));
          } else {
            const nextEvents = [...events];
            nextEvents[nextEvents.length - 1] = {
              type: "content" as const,
              text: `${lastEvent.text}${text}`,
              isStreaming: true,
            };
            eventsRef.current = nextEvents;
            const snapshot = [...nextEvents];
            updateLatestAssistantMessage((message) => ({
              ...message,
              events: snapshot,
            }));
          }
          continue;
        }

        if (data.type === "reasoning_delta") {
          const text = data.text as string;
          let events = eventsRef.current;
          const last = events[events.length - 1];
          if (last?.type === "reasoning" && last.isStreaming) {
            eventsRef.current = [
              ...events.slice(0, -1),
              {
                type: "reasoning" as const,
                text: last.text + text,
                isStreaming: true,
              },
            ];
          } else {
            // New reasoning block — finalize any in-flight
            // content event first so the next content_delta
            // starts a fresh block at the correct position.
            finalizeStreamingContent();
            clearStreamingPlaceholders();
            events = eventsRef.current;
            eventsRef.current = [
              ...events,
              {
                type: "reasoning" as const,
                text,
                isStreaming: true,
              },
            ];
          }
          const snapshot = [...eventsRef.current];
          updateLatestAssistantMessage((message) => ({
            ...message,
            events: snapshot,
          }));
          continue;
        }

        if (data.type === "reasoning_block_end") {
          const events = eventsRef.current;
          const last = events[events.length - 1];
          if (last?.type === "reasoning" && last.isStreaming) {
            eventsRef.current = [
              ...events.slice(0, -1),
              {
                type: "reasoning" as const,
                text: last.text,
              },
            ];
          }
          const snapshot = [...eventsRef.current];
          updateLatestAssistantMessage((message) => ({
            ...message,
            events: snapshot,
          }));
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "tool_call_start") {
          // Transient placeholder so the client immediately
          // shows activity after Claude ends a turn with
          // tool_use. Replaced by the real tool event
          // (doc_edited_start, doc_read_start, …) if one
          // arrives; otherwise it lingers as a "Working…"
          // indicator until the next iteration streams.
          pushEvent({
            type: "tool_call_start",
            name: (data.name as string) ?? "",
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "workflow_applied") {
          pushEvent({
            type: "workflow_applied",
            workflow_id: data.workflow_id as string,
            title: data.title as string,
          });
          continue;
        }

        if (data.type === "workspace_action") {
          const event = parseWorkspaceAction(data);
          if (event) {
            pushEvent(event);
            if (
              event.status === "ok" &&
              event.action !== "list" &&
              event.action !== "read"
            ) {
              notifyProjectsChanged({
                action: event.action,
                id: event.resource_id,
              });
            }
            pushThinkingPlaceholder();
          }
          continue;
        }

        if (data.type === "case_citation") {
          pushEvent({
            type: "case_citation",
            cluster_id:
              typeof data.cluster_id === "number"
                ? (data.cluster_id as number)
                : null,
            case_name:
              typeof data.case_name === "string"
                ? (data.case_name as string)
                : null,
            citation:
              typeof data.citation === "string"
                ? (data.citation as string)
                : null,
            url: data.url as string,
            pdfUrl:
              typeof data.pdfUrl === "string"
                ? (data.pdfUrl as string)
                : null,
            dateFiled:
              typeof data.dateFiled === "string"
                ? (data.dateFiled as string)
                : null,
            document: isPanelDocument(data.document)
                ? data.document
                : undefined,
          });
          continue;
        }

        if (data.type === "case_opinions") {
          pushEvent({
            type: "case_opinions",
            cluster_id:
              typeof data.cluster_id === "number"
                ? (data.cluster_id as number)
                : 0,
            document: isPanelDocument(data.document)
                ? data.document
                : undefined,
          });
          continue;
        }

        if (data.type === "mcp_tool_start") {
          pushEvent({
            type: "mcp_tool_call",
            connector_id: "",
            connector_name: "",
            tool_name: (data.name as string) ?? "",
            openai_tool_name: (data.name as string) ?? "",
            status: "ok",
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "mcp_tool_result") {
          const openaiToolName = (data.name as string) ?? "";
          updateMatchingEvent(
            (e) =>
              e.type === "mcp_tool_call" &&
              e.openai_tool_name === openaiToolName &&
              !!e.isStreaming,
            () => ({
              type: "mcp_tool_call",
              connector_id: "",
              connector_name:
                typeof data.connector_name === "string"
                  ? (data.connector_name as string)
                  : "",
              tool_name:
                typeof data.tool_name === "string"
                  ? (data.tool_name as string)
                  : openaiToolName,
              tool_title:
                typeof data.tool_title === "string" && data.tool_title
                  ? (data.tool_title as string)
                  : undefined,
              openai_tool_name: openaiToolName,
              status: data.status === "error" ? "error" : "ok",
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              approval_id:
                typeof data.approval_id === "string"
                  ? (data.approval_id as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "courtlistener_search_case_law_start") {
          pushEvent({
            type: "courtlistener_search_case_law",
            query: (data.query as string) ?? "",
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "courtlistener_search_case_law") {
          updateMatchingEvent(
            (e) =>
              e.type === "courtlistener_search_case_law" &&
              e.query === (data.query as string) &&
              !!e.isStreaming,
            () => ({
              type: "courtlistener_search_case_law",
              query: (data.query as string) ?? "",
              result_count:
                typeof data.result_count === "number"
                  ? (data.result_count as number)
                  : 0,
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "courtlistener_get_cases_start") {
          pushEvent({
            type: "courtlistener_get_cases",
            cluster_ids: Array.isArray(data.cluster_ids)
              ? (data.cluster_ids as unknown[]).filter(
                  (value: unknown): value is number =>
                    typeof value === "number",
                )
              : [],
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "courtlistener_get_cases") {
          updateMatchingEvent(
            (e) => e.type === "courtlistener_get_cases" && !!e.isStreaming,
            () => ({
              type: "courtlistener_get_cases",
              cluster_ids: Array.isArray(data.cluster_ids)
                ? (data.cluster_ids as unknown[]).filter(
                    (value: unknown): value is number =>
                      typeof value === "number",
                  )
                : [],
              case_count:
                typeof data.case_count === "number"
                  ? (data.case_count as number)
                  : 0,
              opinion_count:
                typeof data.opinion_count === "number"
                  ? (data.opinion_count as number)
                  : 0,
              cases: parseCourtlistenerEventCases(data.cases),
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "courtlistener_find_in_case_start") {
          const searches = parseCourtlistenerCaseSearches(data.searches);
          pushEvent({
            type: "courtlistener_find_in_case",
            cluster_id: searches?.length
              ? null
              : typeof data.cluster_id === "number"
                ? (data.cluster_id as number)
                : null,
            query: searches?.length ? "" : ((data.query as string) ?? ""),
            searches,
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "courtlistener_find_in_case") {
          const searches = parseCourtlistenerCaseSearches(data.searches);
          updateMatchingEvent(
            (e) =>
              e.type === "courtlistener_find_in_case" &&
              (searches?.length
                ? Array.isArray(e.searches)
                : e.cluster_id ===
                    (typeof data.cluster_id === "number"
                      ? (data.cluster_id as number)
                      : null) && e.query === (data.query as string)) &&
              !!e.isStreaming,
            () => ({
              type: "courtlistener_find_in_case",
              cluster_id: searches?.length
                ? null
                : typeof data.cluster_id === "number"
                  ? (data.cluster_id as number)
                  : null,
              query: searches?.length ? "" : ((data.query as string) ?? ""),
              total_matches:
                typeof data.total_matches === "number"
                  ? (data.total_matches as number)
                  : 0,
              searches,
              case_name:
                typeof data.case_name === "string"
                  ? (data.case_name as string)
                  : null,
              citation:
                typeof data.citation === "string"
                  ? (data.citation as string)
                  : null,
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "courtlistener_read_case_start") {
          pushEvent({
            type: "courtlistener_read_case",
            cluster_id:
              typeof data.cluster_id === "number"
                ? (data.cluster_id as number)
                : null,
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "courtlistener_read_case") {
          updateMatchingEvent(
            (e) =>
              e.type === "courtlistener_read_case" &&
              e.cluster_id ===
                (typeof data.cluster_id === "number"
                  ? (data.cluster_id as number)
                  : null) &&
              !!e.isStreaming,
            () => ({
              type: "courtlistener_read_case",
              cluster_id:
                typeof data.cluster_id === "number"
                  ? (data.cluster_id as number)
                  : null,
              case_name:
                typeof data.case_name === "string"
                  ? (data.case_name as string)
                  : null,
              citation:
                typeof data.citation === "string"
                  ? (data.citation as string)
                  : null,
              opinion_count:
                typeof data.opinion_count === "number"
                  ? (data.opinion_count as number)
                  : 0,
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "courtlistener_verify_citations_start") {
          pushEvent({
            type: "courtlistener_verify_citations",
            citation_count:
              typeof data.citation_count === "number"
                ? (data.citation_count as number)
                : 0,
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "courtlistener_verify_citations") {
          updateMatchingEvent(
            (e) =>
              e.type === "courtlistener_verify_citations" &&
              !!e.isStreaming,
            () => ({
              type: "courtlistener_verify_citations",
              citation_count:
                typeof data.citation_count === "number"
                  ? (data.citation_count as number)
                  : 0,
              match_count:
                typeof data.match_count === "number"
                  ? (data.match_count as number)
                  : 0,
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "doc_read_start") {
          pushEvent({
            type: "doc_read",
            filename: data.filename as string,
            document_id:
              typeof data.document_id === "string"
                ? (data.document_id as string)
                : undefined,
            version_id:
              typeof data.version_id === "string"
                ? (data.version_id as string)
                : null,
            version_number:
              typeof data.version_number === "number"
                ? (data.version_number as number)
                : null,
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "citations_recorded_start") {
          pushEvent(recordingCitationsEvent());
          continue;
        }

        if (data.type === "citations_recorded") {
          const recorded = citationsRecordedEvent(data);
          // Completes the step its start frame opened, or adds it.
          if (
            !updateMatchingEvent(isRecordingCitations, () => recorded)
          ) {
            pushEvent(recorded);
          }
          // The model writes the answer next.
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "text_card") {
          if (
            typeof data.card_id === "string" &&
            typeof data.title === "string" &&
            typeof data.text === "string"
          ) {
            pushEvent({
              type: "text_card",
              card_id: data.card_id,
              title: data.title,
              text: data.text,
            });
            pushThinkingPlaceholder();
          }
          continue;
        }

        if (data.type === "ask_inputs") {
          const eventId =
            typeof data.event_id === "string" ? data.event_id.trim() : "";
          const rawItems = Array.isArray(data.items)
            ? (data.items as unknown[])
            : [];
          const items = rawItems.reduce<
            Extract<AssistantEvent, { type: "ask_inputs" }>["items"]
          >((acc, item, index) => {
            if (!item || typeof item !== "object") return acc;
            const row = item as Record<string, unknown>;
            if (row.kind === "approval") {
              // The dispatcher creates approvals independently of the model's
              // questions. Keep their exact IDs and reviewed action data so a
              // live pause renders the same prompt as restored chat history.
              if (isConnectorApprovalItem(row)) acc.push(row);
              return acc;
            }
            const id =
              typeof row.id === "string" && row.id.trim()
                ? row.id.trim()
                : `input-${index + 1}`;
            if (
              row.kind === "choice" ||
              row.kind === "multi_choice"
            ) {
              const options = Array.isArray(row.options)
                ? (row.options as unknown[]).flatMap((option) => {
                    if (!option || typeof option !== "object") return [];
                    const optionRow = option as Record<string, unknown>;
                    const value =
                      typeof optionRow.value === "string"
                        ? optionRow.value
                        : typeof optionRow.label === "string"
                          ? optionRow.label
                          : "";
                    if (!value.trim()) return [];
                    return [
                      {
                        value,
                      },
                    ];
                  })
                : [];
              acc.push({
                id,
                kind: row.kind,
                question:
                  typeof row.question === "string"
                    ? row.question
                    : row.kind === "multi_choice"
                      ? "Please choose one or more options."
                      : "Please choose an option.",
                options,
                allow_other: row.allow_other !== false,
                other_label:
                  typeof row.other_label === "string"
                    ? row.other_label
                    : "Other",
                response_prefix:
                  typeof row.response_prefix === "string"
                    ? row.response_prefix
                    : undefined,
              });
              return acc;
            }
            if (row.kind === "text") {
              acc.push({
                id,
                kind: "text" as const,
                question:
                  typeof row.question === "string"
                    ? row.question
                    : "Please provide the requested information.",
                response_prefix:
                  typeof row.response_prefix === "string"
                    ? row.response_prefix
                    : undefined,
              });
              return acc;
            }
            if (row.kind === "documents") {
              const documentTypes = Array.isArray(row.document_types)
                ? (row.document_types as unknown[])
                    .filter(
                      (type): type is string => typeof type === "string",
                    )
                    .map((type) => type.trim())
                    .filter(Boolean)
                : [];
              acc.push({
                id,
                kind: "documents" as const,
                document_types: documentTypes,
                response_prefix:
                  typeof row.response_prefix === "string"
                    ? row.response_prefix
                    : undefined,
              });
              return acc;
            }
            return acc;
          }, []);
          if (eventId && items.length > 0) {
            pushEvent({ type: "ask_inputs", event_id: eventId, items });
          }
          continue;
        }

        if (data.type === "doc_read") {
          updateMatchingEvent(
            (e) =>
              e.type === "doc_read" &&
              e.filename === data.filename &&
              !!e.isStreaming,
            (e) => {
              const event = e as Extract<
                AssistantEvent,
                { type: "doc_read" }
              >;
              return {
                ...event,
                document_id:
                  typeof data.document_id === "string"
                    ? (data.document_id as string)
                    : event.document_id,
                version_id:
                  typeof data.version_id === "string"
                    ? (data.version_id as string)
                    : event.version_id,
                version_number:
                  typeof data.version_number === "number"
                    ? (data.version_number as number)
                    : event.version_number,
                isStreaming: false,
              };
            },
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "doc_search_start" || data.type === "doc_search") {
          if (typeof data.search_id !== "string" || typeof data.scope !== "string"
            || typeof data.query !== "string" || typeof data.offset !== "number") continue;
          const { search_id, scope, query, offset, match_count, next_offset, coverage, error, error_code } =
            data as unknown as Extract<AssistantEvent, { type: "doc_search" }>;
          const event: Extract<AssistantEvent, { type: "doc_search" }> = {
            type: "doc_search", search_id, scope, query, offset,
            match_count, next_offset, coverage, error, error_code,
            isStreaming: data.type === "doc_search_start",
          };
          // Match the call ID, so repeated queries and pagination stay separate.
          // A completion may arrive without its start when resuming a turn.
          if (!updateMatchingEvent(
            (e) => e.type === "doc_search" && e.search_id === search_id,
            () => event,
          )) pushEvent(event);
          if (!event.isStreaming) pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "web_search_start" || data.type === "web_search") {
          if (typeof data.search_id !== "string") continue;
          const searchId = data.search_id;
          const isStreaming = data.type === "web_search_start";
          const query = typeof data.query === "string" ? data.query : "";
          const event: Extract<AssistantEvent, { type: "web_search" }> = {
            type: "web_search",
            search_id: searchId,
            query,
            results: parseWebSources(data.results),
            ...(isStreaming ? {} : parseWebToolFailure(data)),
            isStreaming,
          };
          // Either frame may lack the query; keep whichever one had it.
          if (!updateMatchingEvent(
            (e) => e.type === "web_search" && e.search_id === searchId,
            (e) => ({
              ...event,
              query: query || (e as typeof event).query,
            }),
          )) pushEvent(event);
          if (!isStreaming) pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "web_read_start" || data.type === "web_read") {
          if (typeof data.read_id !== "string" || typeof data.url !== "string") continue;
          const readId = data.read_id;
          const isStreaming = data.type === "web_read_start";
          const event: Extract<AssistantEvent, { type: "web_read" }> = {
            type: "web_read",
            read_id: readId,
            url: data.url,
            ...(typeof data.title === "string" && data.title
              ? { title: data.title }
              : {}),
            ...(isStreaming ? {} : parseWebToolFailure(data)),
            isStreaming,
          };
          if (!updateMatchingEvent(
            (e) => e.type === "web_read" && e.read_id === readId,
            () => event,
          )) pushEvent(event);
          if (!isStreaming) pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "response_details") {
          const details = parseResponseDetails(data);
          if (details) pushEvent(details);
          continue;
        }

        if (data.type === "delegation_start") {
          if (typeof data.delegation_id !== "string") continue;
          pushEvent({
            type: "delegation",
            delegation_id: data.delegation_id,
            ...(typeof data.continued_from === "string"
              ? { continued_from: data.continued_from }
              : {}),
            title: typeof data.title === "string" ? data.title : "",
            task: typeof data.task === "string" ? data.task : "",
            events: [],
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "delegation_activity") {
          const activity = typeof data.name === "string" ? data.name : "";
          updateMatchingEvent(delegationWithId(data.delegation_id), (e) => ({
            ...e,
            activity,
          }));
          continue;
        }

        if (data.type === "delegation") {
          if (typeof data.delegation_id !== "string") continue;
          const event = data as unknown as AssistantEvent;
          const matches = delegationWithId(data.delegation_id);
          if (!updateMatchingEvent(matches, () => event)) pushEvent(event);
          // Parallel subagents share the timeline; "Thinking..." waits for the last.
          const stillDelegating = eventsRef.current.some(
            (e) => e.type === "delegation" && e.isStreaming,
          );
          if (!stillDelegating) pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "doc_find_start") {
          pushEvent({
            type: "doc_find",
            filename: data.filename as string,
            document_id:
              typeof data.document_id === "string"
                ? (data.document_id as string)
                : undefined,
            version_id:
              typeof data.version_id === "string"
                ? (data.version_id as string)
                : null,
            version_number:
              typeof data.version_number === "number"
                ? (data.version_number as number)
                : null,
            query: (data.query as string) ?? "",
            total_matches: 0,
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "doc_find") {
          updateMatchingEvent(
            (e) =>
              e.type === "doc_find" &&
              e.filename === data.filename &&
              e.query === (data.query as string) &&
              !!e.isStreaming,
            (e) => {
              const event = e as Extract<
                AssistantEvent,
                { type: "doc_find" }
              >;
              return {
                ...event,
                document_id:
                  typeof data.document_id === "string"
                    ? (data.document_id as string)
                    : event.document_id,
                version_id:
                  typeof data.version_id === "string"
                    ? (data.version_id as string)
                    : event.version_id,
                version_number:
                  typeof data.version_number === "number"
                    ? (data.version_number as number)
                    : event.version_number,
                isStreaming: false,
                total_matches:
                  typeof data.total_matches === "number"
                    ? (data.total_matches as number)
                    : event.total_matches,
              };
            },
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "doc_created_start") {
          pushEvent({
            type: "doc_created",
            filename: data.filename as string,
            download_url: "",
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "doc_download") {
          pushEvent({
            type: "doc_download",
            filename: data.filename as string,
            download_url: data.download_url as string,
          });
          continue;
        }

        if (data.type === "doc_created") {
          updateMatchingEvent(
            (e) =>
              e.type === "doc_created" &&
              e.filename === data.filename &&
              !!e.isStreaming,
            (e) => {
              const next: Extract<AssistantEvent, { type: "doc_created" }> =
                {
                  type: "doc_created",
                  filename: (e as { filename: string }).filename,
                  download_url: data.download_url as string,
                  isStreaming: false,
                };
              if (typeof data.document_id === "string") {
                next.document_id = data.document_id as string;
              }
              if (typeof data.version_id === "string") {
                next.version_id = data.version_id as string;
              }
              if (typeof data.version_number === "number") {
                next.version_number = data.version_number as number;
              }
              return next;
            },
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "doc_replicate_start") {
          pushEvent({
            type: "doc_replicated",
            filename: data.filename as string,
            count:
              typeof data.count === "number" ? (data.count as number) : 1,
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "doc_replicated") {
          updateMatchingEvent(
            (e) =>
              e.type === "doc_replicated" &&
              e.filename === data.filename &&
              !!e.isStreaming,
            () => ({
              type: "doc_replicated",
              filename: data.filename as string,
              count:
                typeof data.count === "number"
                  ? (data.count as number)
                  : Array.isArray(data.copies)
                    ? (data.copies as unknown[]).length
                    : 1,
              copies: Array.isArray(data.copies)
                ? (data.copies as {
                    new_filename: string;
                    document_id: string;
                    version_id: string;
                  }[])
                : undefined,
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "doc_edited_start") {
          pushEvent({
            type: "doc_edited",
            filename: data.filename as string,
            document_id: "",
            version_id: "",
            download_url: "",
            annotations: [],
            isStreaming: true,
          });
          continue;
        }

        if (data.type === "doc_edited") {
          updateMatchingEvent(
            (e) =>
              e.type === "doc_edited" &&
              e.filename === data.filename &&
              !!e.isStreaming,
            () => ({
              type: "doc_edited",
              filename: data.filename as string,
              document_id: (data.document_id as string) ?? "",
              version_id: (data.version_id as string) ?? "",
              version_number:
                typeof data.version_number === "number"
                  ? (data.version_number as number)
                  : null,
              download_url: (data.download_url as string) ?? "",
              annotations: Array.isArray(data.annotations)
                ? (data.annotations as import("@/app/components/shared/types").EditAnnotation[])
                : [],
              error:
                typeof data.error === "string"
                  ? (data.error as string)
                  : undefined,
              isStreaming: false,
            }),
          );
          // An editor that has this document open can make the same change in
          // its own session, which keeps the reader's undo history. The steps
          // describe this moment only, so they are never kept with the event.
          const replay = data.replay as DocEditReplay | undefined;
          if (
            replay &&
            Array.isArray(replay.steps) &&
            typeof data.document_id === "string" &&
            typeof data.version_id === "string"
          ) {
            void offerDocEdit({
              documentId: data.document_id,
              versionId: data.version_id,
              versionNumber:
                typeof data.version_number === "number"
                  ? data.version_number
                  : null,
              replay,
              revisionIds: (Array.isArray(data.annotations)
                ? (data.annotations as { w_ids?: string[] }[])
                : []
              ).flatMap((annotation) => annotation.w_ids ?? []),
            });
          }
          pushThinkingPlaceholder();
          continue;
        }

        if (data.type === "citations") {
          const incoming = (data.citations ?? []) as Citation[];
          // Recorded with cite_sources before the answer: the markers link
          // as they stream.
          if (data.status === "partial") {
            updateLatestAssistantMessage((message) => ({
              ...message,
              citations: incoming,
            }));
            continue;
          }
          // End-of-stream signal — scrub any lingering
          // placeholders so they don't persist into the
          // finalised message. First finalize content so adding
          // citations cannot re-render the markdown/citation view
          // against a streaming block.
          finalizeStreamingContent();
          clearStreamingPlaceholders();
          // A citations step opens when the model starts writing the call;
          // one cut off before the call was complete never gets its result.
          updateMatchingEvent(isRecordingCitations, (event) => ({
            ...event,
            isStreaming: false,
            interrupted: true,
          }));
          updateLatestAssistantMessage((message) => ({
            ...message,
            citations: incoming,
          }));
          continue;
        }
    } catch (e) {
      console.warn("[useAssistantChat] failed to handle SSE event:", data, e);
    }
  }

  finalizeStreamingReasoning();
}

/**
 * Read a turn to its end, reconnecting to the server's copy of it when the
 * connection drops. `open` produces the first response (the POST that starts
 * the turn, or a resume GET); after that, every retry is a resume from the
 * frame after the last one seen. An abort — Stop — is never retried, and
 * neither is a turn the server no longer knows (a 404 after the retention
 * window), which surfaces the original failure.
 */
export async function readAssistantTurn(args: {
  open: () => Promise<Response>;
  turn: AssistantTurnHandle;
  sink: TurnEventSink;
  cursor: TurnCursor;
  signal?: AbortSignal;
  hooks?: TurnStreamHooks;
  /** Reconnect attempts after the first response (default 2). */
  retries?: number;
}): Promise<void> {
  const { turn, sink, cursor, signal, hooks } = args;
  const retries = args.retries ?? 2;
  let response = await args.open();
  if (!response.ok) throw await chatRequestError(response);
  for (let attempt = 0; ; attempt += 1) {
    try {
      await consumeAssistantTurnStream(response, { turn, sink, cursor, signal, hooks });
      return;
    } catch (error) {
      if (
        signal?.aborted ||
        !cursor.chatId ||
        !cursor.turnId ||
        attempt >= retries
      ) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
      if (signal?.aborted) throw error;
      const resumed = await streamChatTurn({
        chatId: cursor.chatId,
        turnId: cursor.turnId,
        from: cursor.lastSeq + 1,
        signal,
      });
      if (!resumed.ok) {
        await resumed.body?.cancel().catch(() => {});
        throw error;
      }
      response = resumed;
    }
  }
}
