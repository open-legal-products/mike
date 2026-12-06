import { teamOrgIdOf } from "../../../../lib/personalOrgs";
// Connector write approvals inside the assistant turn.
//
// A connector whose "Ask for permission for write actions" setting is on does
// not run a write tool when the model calls it. The dispatcher turns the call
// into an `approval` item on an ask_inputs event and the turn pauses, exactly
// like a question. The user's decision arrives as an ask_inputs_response; the
// same one-step append that makes answers single-use records it, and only
// after that append succeeds does `runApprovedConnectorActions` run the
// approved items — from the persisted event, never from the client — and
// append their results to the same assistant message.
//
// Mike's own workspace actions that need approval (deleting a project, see
// workspaceTools.ts) ride the same flow: the same item, the same single-use
// append, and a `workspace_action` event in place of the connector's.
import type {
  AskInputsEvent,
  AskInputResponseItem,
  ConnectorApprovalItem,
  McpToolEvent,
  WorkspaceActionEvent,
} from "@mike/contracts";
import { AppError } from "../../../../lib/appError";
import { reportError } from "../../../../lib/observability/sentry";
import type { Db } from "../../../../lib/supabase";
import type { ConnectorOwner } from "../../../../lib/connectorOwner";
import type { ConnectorCallPlan } from "../../../../lib/mcp/types";
import {
  planGoogleDriveCall,
  executeApprovedGoogleDriveCall,
} from "../../../../lib/integrations/googleDrive";
import {
  executeApprovedMcpToolCall,
  planMcpToolCall,
  type McpToolCallResult,
} from "../../../../lib/mcpConnectors";
import type { ExternalSource } from "../../../../lib/sourceDocuments";
import {
  externalSourceFromMcpCall,
  mcpResultCharsFor,
} from "../../../source-documents/sourceDocuments.service";
import { externalSourceReference } from "./externalSources";
import {
  executeApprovedGoogleWorkspaceCall,
  isGoogleWorkspaceTool,
  planGoogleWorkspaceCall,
} from "../../../../lib/integrations/googleWorkspace";
import {
  appendAssistantEventsToMessage,
  loadAssistantMessage,
} from "../contextBuilders";
import { TOOL_ERROR_MESSAGE } from "../types";
import {
  isWorkspaceApprovalItem,
  runApprovedWorkspaceAction,
} from "./workspaceTools";

/** What an approved item produced: a connector's call, or a workspace action. */
export type ApprovedActionEvent = McpToolEvent | WorkspaceActionEvent;

/** Tool output replayed to the model after an approved call, per call. */
export const MAX_APPROVAL_RESULT_CHARS = 4_000;

/** All writable connectors share the same assistant approval flow. */
export async function planConnectorToolCall(
  owner: ConnectorOwner,
  name: string,
  args: Record<string, unknown>,
  db: Db,
): Promise<ConnectorCallPlan> {
  if (name.startsWith("google_drive_"))
    return planGoogleDriveCall(owner, name, args, db);
  if (isGoogleWorkspaceTool(name))
    return planGoogleWorkspaceCall(owner, name, args, db);
  if (name.startsWith("mcp_")) return planMcpToolCall(owner, name, args, db);
  return { type: "run" };
}

export const APPROVAL_UNAVAILABLE_MESSAGE =
  'This connector asks for permission before write actions, and approvals are only available in the Mike assistant. Tell the user to run this from the Mike assistant, or to turn off "Ask for permission for write actions" for this connector in Settings → Connectors.';

function isApprovalItem(
  item: AskInputsEvent["items"][number],
): item is ConnectorApprovalItem {
  return item.kind === "approval";
}

/**
 * One pause carries every pending decision: approvals join the model's own
 * questions when it asked any in the same step.
 */
export function addApprovalItems(
  askInputsEvents: AskInputsEvent[],
  items: ConnectorApprovalItem[],
): void {
  if (items.length === 0) return;
  if (askInputsEvents.length > 0) {
    askInputsEvents[0] = {
      ...askInputsEvents[0],
      items: [...askInputsEvents[0].items, ...items],
    };
  } else {
    askInputsEvents.push({
      type: "ask_inputs",
      event_id: crypto.randomUUID(),
      items,
    });
  }
}

/**
 * Runs the items the user approved in a just-appended ask_inputs_response and
 * appends their results. Call only after the append reported "appended": that
 * append is what guarantees each approval runs at most once.
 */
export async function runApprovedConnectorActions(args: {
  db: Db;
  chatId: string;
  messageId: string;
  askEventId: string;
  userId: string;
  /**
   * The caller's authenticated email. A workspace action is authorized again
   * when it runs, and a direct grant on a personal project is keyed by email.
   */
  userEmail?: string | null;
  orgId?: string | null;
  /**
   * Receives a complete source document carried in an approved result, for
   * the resumed request to register. Delivered in memory only: the stored
   * event keeps its truncated result, never the document.
   */
  onExternalSource?: (source: ExternalSource) => void;
}): Promise<ApprovedActionEvent[]> {
  const { db, chatId, messageId, askEventId, userId } = args;
  const row = await loadAssistantMessage(db, chatId, messageId);
  const content = Array.isArray(row?.content)
    ? (row.content as Record<string, unknown>[])
    : [];
  const ask = content.find(
    (event) => event?.type === "ask_inputs" && event.event_id === askEventId,
  ) as AskInputsEvent | undefined;
  const response = content.find(
    (event) =>
      event?.type === "ask_inputs_response" &&
      event.ask_event_id === askEventId,
  ) as { responses?: AskInputResponseItem[] } | undefined;
  if (!ask || !response?.responses) return [];

  const approved = new Set(
    response.responses
      .filter((item) => item.kind === "approval" && item.decision === "approve")
      .map((item) => item.id),
  );
  // An approval runs on the connections of the conversation's workspace,
  // as the call it reviews would have; its binding pins the exact connector
  // and grant, so one replaced or removed since is refused.
  const owner: ConnectorOwner = {
    userId,
    orgId: await teamOrgIdOf(db, args.orgId),
  };
  const events: ApprovedActionEvent[] = [];
  for (const item of ask.items.filter(isApprovalItem)) {
    if (!approved.has(item.id)) continue;
    if (isWorkspaceApprovalItem(item)) {
      events.push(
        await executeApprovedWorkspaceItem(item, {
          db,
          userId,
          userEmail: args.userEmail,
        }),
      );
      continue;
    }
    const execution = await executeApprovedItem(owner, item, db);
    const { content: result, event } = execution;
    const source =
      event.status === "ok" && execution.call
        ? externalSourceFromMcpCall(execution.call)
        : null;
    if (source) args.onExternalSource?.(source);
    // These events are stored and streamed outside runLLMStream, so apply its
    // rule here: the user never sees a connector's raw error text. A result
    // that carried a source document is stored as its reference only: the
    // resumed request receives the text in memory above, and the provider's
    // text is never written into chat history.
    const stored = source ? externalSourceReference(source.document) : result;
    events.push({
      ...event,
      ...(event.error ? { error: TOOL_ERROR_MESSAGE } : {}),
      approval_id: item.id,
      result: stored.slice(0, MAX_APPROVAL_RESULT_CHARS),
    });
  }
  if (events.length) {
    await appendAssistantEventsToMessage(
      db,
      chatId,
      messageId,
      userId,
      events,
      undefined,
    );
  }
  return events;
}

/**
 * Runs one approved workspace action and always returns its outcome, for the
 * reason executeApprovedItem does: the approval is spent either way, so a
 * throw becomes this item's error rather than a turn with no record of it.
 */
async function executeApprovedWorkspaceItem(
  item: Parameters<typeof runApprovedWorkspaceAction>[0],
  ctx: Parameters<typeof runApprovedWorkspaceAction>[1],
): Promise<WorkspaceActionEvent> {
  const report = (cause: unknown) => {
    const failure = new AppError(
      "chat.approved_action_failed",
      "Approved workspace action failed",
      { cause },
    );
    reportError(failure, { tags: { component: "chat-stream" } });
    console.error("[workspace-approvals] approved action failed", {
      toolName: item.tool_name,
      reported: failure,
    });
  };
  try {
    const { event, failure } = await runApprovedWorkspaceAction(item, ctx);
    if (failure !== undefined) report(failure);
    return event;
  } catch (error) {
    report(error);
    return {
      type: "workspace_action",
      resource: item.binding.resource,
      action: item.binding.action,
      status: "error",
      resource_id: item.binding.resource_id,
      error: TOOL_ERROR_MESSAGE,
      approval_id: item.id,
    };
  }
}

/**
 * Runs one approved item and always returns its outcome. Items before it may
 * already have written to an external service, and the append that made them
 * single-use is spent, so a throw here (a failed token or tool lookup) becomes
 * this item's error result instead of discarding the whole batch's record.
 */
async function executeApprovedItem(
  owner: ConnectorOwner,
  item: ConnectorApprovalItem,
  db: Db,
): Promise<McpToolCallResult> {
  try {
    if (item.binding.type === "mcp")
      return await executeApprovedMcpToolCall(owner, item, db, {
        maxResultChars: mcpResultCharsFor,
      });
    // Workspace items never reach here (see runApprovedConnectorActions).
    if (item.binding.type !== "google")
      throw new Error("Unsupported approval binding");
    return item.binding.provider === "google-drive"
      ? await executeApprovedGoogleDriveCall(owner, item, db)
      : await executeApprovedGoogleWorkspaceCall(owner, item, db);
  } catch (error) {
    const failure = new AppError(
      "chat.approved_action_failed",
      "Approved connector action failed",
      { cause: error },
    );
    reportError(failure, { tags: { component: "chat-stream" } });
    console.error("[connector-approvals] approved action failed", {
      toolName: item.tool_name,
      reported: failure,
    });
    return {
      content: JSON.stringify({ ok: false, error: TOOL_ERROR_MESSAGE }),
      event: {
        type: "mcp_tool_call",
        connector_id:
          item.binding.type === "mcp" ? item.binding.connector_id : "",
        connector_name: item.connector_name,
        tool_name: item.tool_name,
        tool_title: item.title,
        openai_tool_name: item.tool_name,
        status: "error",
        error: TOOL_ERROR_MESSAGE,
      },
    };
  }
}

/** Streams approved-action results the same way live calls stream. */
export function writeApprovedConnectorFrames(
  write: (chunk: string) => void,
  events: ApprovedActionEvent[],
) {
  for (const event of events) {
    if (event.type === "workspace_action") {
      // A workspace action streams as its finished event, as a live one does.
      write(`data: ${JSON.stringify(event)}\n\n`);
      continue;
    }
    write(
      `data: ${JSON.stringify({ type: "mcp_tool_start", name: event.openai_tool_name })}\n\n`,
    );
    write(
      `data: ${JSON.stringify({
        type: "mcp_tool_result",
        name: event.openai_tool_name,
        connector_name: event.connector_name,
        tool_name: event.tool_name,
        tool_title: event.tool_title,
        status: event.status,
        error: event.error,
        approval_id: event.approval_id,
      })}\n\n`,
    );
  }
}
