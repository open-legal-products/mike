import { beforeEach, expect, it, vi } from "vitest";

const a2a = vi.hoisted(() => ({
  plan: vi.fn(),
  execute: vi.fn(),
}));

vi.mock("../../../../lib/a2a/agents", async (original) => ({
  ...(await original<typeof import("../../../../lib/a2a/agents")>()),
  planA2aToolCall: a2a.plan,
  executeA2aToolCall: a2a.execute,
}));

import { A2A_TOOL_PREFIX } from "../../../../lib/a2a/agents";
import { runToolCalls } from "../tools/toolDispatcher";
import type { Db } from "../../../../lib/supabase";

const NAME = `${A2A_TOOL_PREFIX}legal_twin`;
const call = { id: "ask-agent", function: { name: NAME, arguments: JSON.stringify({ message: "Hello" }) } };

function dispatch(options: Record<string, unknown>) {
  return runToolCalls(
    [call],
    new Map(),
    "u1",
    {} as Db,
    vi.fn(),
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { connectorApprovals: true, ...options },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  // The person always allows this agent: nothing to approve.
  a2a.plan.mockResolvedValue({ type: "run" });
  a2a.execute.mockResolvedValue({
    content: JSON.stringify({ ok: true, status: "working" }),
    event: { type: "mcp_tool_call", connector_id: "a1", connector_name: "Legal Twin", tool_name: NAME, openai_tool_name: NAME, status: "ok" },
  });
});

it("sends a message to an agent the person always allows at once, for the chat that waits for its answer", async () => {
  const result = await dispatch({ chatId: "chat-1" });
  expect(a2a.execute).toHaveBeenCalledExactlyOnceWith(
    { userId: "u1", orgId: null },
    NAME,
    { message: "Hello" },
    expect.anything(),
    { chatId: "chat-1" },
  );
  expect(result.askInputsEvents).toHaveLength(0);
  expect(result.mcpEvents[0]).toMatchObject({ status: "ok", connector_name: "Legal Twin" });
});

it("sends nothing without a chat for the agent's answer to arrive in", async () => {
  const result = await dispatch({});
  expect(a2a.execute).not.toHaveBeenCalled();
  expect(result.mcpEvents[0]).toMatchObject({ status: "error" });
});

it("plans the call for a run nobody watches with the unattended owner", async () => {
  await dispatch({ chatId: "chat-1", forceConnectorApproval: true });
  expect(a2a.plan).toHaveBeenCalledExactlyOnceWith(
    { userId: "u1", orgId: null, unattended: true },
    NAME,
    { message: "Hello" },
    expect.anything(),
    { chatId: "chat-1" },
  );
});
