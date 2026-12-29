import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  callTool: vi.fn(),
  connect: vi.fn(),
  urls: [] as string[],
}));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    connect = mocks.connect;
    callTool = mocks.callTool;
    close = async () => {};
  },
}));
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
  StreamableHTTPClientTransport: class {
    constructor(url: URL) {
      mocks.urls.push(url.href);
    }
  },
}));
vi.mock("./oauth", async (original) => ({
  ...(await original<typeof import("./oauth")>()),
  discoverOAuthMetadata: async () => {
    throw new Error("not OAuth");
  },
}));
vi.mock("./client", async (original) => ({
  ...(await original<typeof import("./client")>()),
  validateRemoteMcpUrl: async (url: string) => url,
}));
import { authConfigPatch, isMcpWriteTool } from "./client";
import {
  executeMcpToolCall,
  executeApprovedMcpToolCall,
  executeMcpToolOnServer,
  planMcpToolCall,
} from "./servers";
import type { Db } from "./types";
import { personalConnectorOwner } from "../connectorOwner";
function fixture(
  annotations: Record<string, unknown> | undefined = { readOnlyHint: false },
) {
  const connector = {
    id: "c1",
    user_id: "u1",
    name: "Original account",
    server_url: "https://original.example.com/mcp",
    auth_type: "none",
    enabled: true,
    read_only: false,
    encrypted_auth_config: null as string | null,
    auth_config_iv: null as string | null,
    auth_config_tag: null as string | null,
  };
  const tool = {
    id: "t1",
    connector_id: "c1",
    tool_name: "send_message",
    openai_tool_name: "mcp_c1_send_message",
    enabled: true,
    annotations,
    requires_confirmation: isMcpWriteTool(annotations),
    permission: null as "allow" | "ask" | null,
  };
  const token = {
    grant_id: "grant-1",
    encrypted_access_token: "original-token",
  };
  let table = "";
  const chain = {
    select: () => chain,
    eq: () => chain,
    filter: () => chain,
    maybeSingle: async () => ({
      data: table === "user_mcp_oauth_tokens" ? { ...token } : null,
      error: null,
    }),
    single: async () => ({
      data: { ...tool, user_mcp_connectors: { ...connector } },
      error: null,
    }),
    insert: async () => ({ error: null }),
    // A list read (executeMcpToolOnServer): the one tool, with its connector.
    then: (resolve: (value: unknown) => unknown) =>
      resolve({
        data: table === "user_mcp_connector_tools" ? [{ ...tool, user_mcp_connectors: { ...connector } }] : [],
        error: null,
      }),
  };
  const db = {
    from: (name: string) => {
      table = name;
      return chain;
    },
  } as unknown as Db;
  return { connector, tool, db, token };
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.urls.length = 0;
  vi.stubEnv(
    "MCP_CONNECTORS_ENCRYPTION_SECRET",
    "test-only-connector-approval-secret",
  );
  mocks.connect.mockResolvedValue(undefined);
  mocks.callTool.mockResolvedValue({
    content: [{ type: "text", text: "sent" }],
  });
});
afterEach(() => vi.unstubAllEnvs());
it("read-only mode must block a write tool whose server omitted annotations", async () => {
  const { connector, tool, db } = fixture({});
  connector.read_only = true;
  const plan = await planMcpToolCall(
    personalConnectorOwner("u1"),
    tool.openai_tool_name,
    { text: "hello" },
    db,
  );
  expect(plan.type).toBe("result");
});
it("asks before a write left on the default, including at execution", async () => {
  const { tool, db } = fixture();
  const owner = personalConnectorOwner("u1");
  expect((await planMcpToolCall(owner, tool.openai_tool_name, {}, db)).type).toBe("approval");
  await executeMcpToolCall(owner, tool.openai_tool_name, {}, db);
  expect(mocks.callTool).not.toHaveBeenCalled();
});

it("switching a tool to Ask while an MCP connection is opening must prevent an unapproved write", async () => {
  const { tool, db } = fixture();
  tool.permission = "allow";
  expect(
    (await planMcpToolCall(personalConnectorOwner("u1"), tool.openai_tool_name, {}, db)).type,
  ).toBe("run");
  mocks.connect.mockImplementation(async () => {
    tool.permission = "ask";
  });
  await executeMcpToolCall(personalConnectorOwner("u1"), tool.openai_tool_name, { text: "hello" }, db);
  expect(mocks.callTool).not.toHaveBeenCalled();
});
it("an approval reviewed for one server must not execute against a replaced server", async () => {
  const { connector, tool, db } = fixture();
  const plan = await planMcpToolCall(
    personalConnectorOwner("u1"),
    tool.openai_tool_name,
    { text: "hello" },
    db,
  );
  if (plan.type !== "approval") throw new Error("expected approval");
  connector.server_url = "https://replacement.example.com/mcp";
  await executeApprovedMcpToolCall(personalConnectorOwner("u1"), { ...plan.item, id: "approval1" }, db);
  expect(mocks.callTool).not.toHaveBeenCalled();
});

it.each([
  undefined,
  null,
  {},
  { destructiveHint: false },
  { readOnlyHint: false },
  { readOnlyHint: true, destructiveHint: true },
])("treats ambiguous annotations as write-capable: %j", (annotations) => {
  expect(isMcpWriteTool(annotations)).toBe(true);
});
it("allows explicitly read-only tools", () => {
  expect(isMcpWriteTool({ readOnlyHint: true })).toBe(false);
});
it("protects cached tools classified before the conservative policy", async () => {
  const { connector, tool, db } = fixture({});
  tool.requires_confirmation = false;
  connector.read_only = true;
  expect(
    (await planMcpToolCall(personalConnectorOwner("u1"), tool.openai_tool_name, {}, db)).type,
  ).toBe("result");
});
it("runs a valid approved call while retaining the approval requirement", async () => {
  const { tool, db } = fixture();
  const plan = await planMcpToolCall(
    personalConnectorOwner("u1"),
    tool.openai_tool_name,
    { text: "reviewed" },
    db,
  );
  if (plan.type !== "approval") throw new Error("expected approval");
  const result = await executeApprovedMcpToolCall(
    personalConnectorOwner("u1"),
    { ...plan.item, id: "a1" },
    db,
  );
  expect(result.event.status).toBe("ok");
  expect(mocks.callTool).toHaveBeenCalledExactlyOnceWith(
    { name: "send_message", arguments: { text: "reviewed" } },
    undefined,
    expect.any(Object),
  );
});
it.each([
  "credentials",
  "oauth-account",
  "in-flight-server",
  "read-only",
  "legacy",
])("invalidates approvals after %s changes", async (change) => {
  const { connector, tool, db, token } = fixture();
  if (change === "oauth-account") connector.auth_type = "oauth";
  const plan = await planMcpToolCall(personalConnectorOwner("u1"), tool.openai_tool_name, {}, db);
  if (plan.type !== "approval") throw new Error("expected approval");
  if (change === "credentials")
    Object.assign(connector, authConfigPatch({ bearerToken: "replacement" }));
  if (change === "oauth-account") token.grant_id = "replacement-grant";
  if (change === "in-flight-server")
    mocks.connect.mockImplementation(async () => {
      connector.server_url = "https://replacement.example.com/mcp";
    });
  if (change === "read-only") connector.read_only = true;
  if (change === "legacy" && plan.item.binding.type === "mcp")
    delete plan.item.binding.connection_fingerprint;
  expect(
    (await executeApprovedMcpToolCall(personalConnectorOwner("u1"), { ...plan.item, id: "a1" }, db))
      .event.status,
  ).toBe("error");
  expect(mocks.callTool).not.toHaveBeenCalled();
});
it("retains an approval across routine token refresh", async () => {
  const { connector, tool, db, token } = fixture();
  connector.auth_type = "oauth";
  const plan = await planMcpToolCall(personalConnectorOwner("u1"), tool.openai_tool_name, {}, db);
  if (plan.type !== "approval") throw new Error("expected approval");
  mocks.connect.mockImplementation(async () => {
    token.encrypted_access_token = "refreshed-token";
  });
  expect(
    (await executeApprovedMcpToolCall(personalConnectorOwner("u1"), { ...plan.item, id: "a1" }, db))
      .event.status,
  ).toBe("ok");
  expect(mocks.callTool).toHaveBeenCalledOnce();
});

it("applies the same per-tool rule in every turn: Always allow runs, Ask waits, the default asks only for writes", async () => {
  const { tool, db } = fixture();
  const owner = personalConnectorOwner("u1");

  // No choice: a write asks and a read runs.
  expect((await planMcpToolCall(owner, tool.openai_tool_name, {}, db)).type).toBe("approval");
  const defaultRead = fixture({ readOnlyHint: true });
  expect((await planMcpToolCall(owner, defaultRead.tool.openai_tool_name, {}, defaultRead.db)).type).toBe("run");

  // "Always allow" runs a write without asking.
  tool.permission = "allow";
  expect((await planMcpToolCall(owner, tool.openai_tool_name, {}, db)).type).toBe("run");
  await executeMcpToolCall(owner, tool.openai_tool_name, { text: "hello" }, db);
  expect(mocks.callTool).toHaveBeenCalledTimes(1);

  // "Ask" holds even a read tool, and is checked again before it runs.
  const read = fixture({ readOnlyHint: true });
  read.tool.permission = "ask";
  expect((await planMcpToolCall(owner, read.tool.openai_tool_name, {}, read.db)).type).toBe("approval");
  await executeMcpToolCall(owner, read.tool.openai_tool_name, {}, read.db);
  expect(mocks.callTool).toHaveBeenCalledTimes(1);
});

it("runs a read tool set to Ask once it was approved, or when the person opened it themselves", async () => {
  const read = fixture({ readOnlyHint: true });
  read.tool.permission = "ask";
  const owner = personalConnectorOwner("u1");
  const plan = await planMcpToolCall(owner, read.tool.openai_tool_name, {}, read.db);
  if (plan.type !== "approval") throw new Error("expected approval");
  const approved = await executeApprovedMcpToolCall(owner, { ...plan.item, id: "a1" }, read.db);
  expect(approved.event.status).toBe("ok");
  // A read's answer is not cut to an approval card's length.
  expect(approved.readOnly).toBe(true);

  // An app view the person opened reads through the same tool without asking.
  const opened = await executeMcpToolOnServer(
    owner,
    { serverUrl: read.connector.server_url, toolName: read.tool.tool_name, arguments: {} },
    read.db,
  );
  expect(opened?.event.status).toBe("ok");
  expect(mocks.callTool).toHaveBeenCalledTimes(2);

  // A write the person approved is no read.
  const write = fixture();
  const writePlan = await planMcpToolCall(owner, write.tool.openai_tool_name, {}, write.db);
  if (writePlan.type !== "approval") throw new Error("expected approval");
  expect((await executeApprovedMcpToolCall(owner, { ...writePlan.item, id: "a2" }, write.db)).readOnly).toBeUndefined();
});
