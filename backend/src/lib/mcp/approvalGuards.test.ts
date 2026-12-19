import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  listTools: vi.fn(),
  callTool: vi.fn(),
  connect: vi.fn(),
  urls: [] as string[],
}));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    listTools = mocks.listTools;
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
import { authConfigPatch, isMcpWriteTool, openaiToolName } from "./client";
import {
  executeMcpToolCall,
  executeApprovedMcpToolCall,
  planMcpToolCall,
  refreshUserMcpConnectorTools,
} from "./servers";
import type { ConnectorRow, Db } from "./types";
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
    require_write_approval: false,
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
  };
  const token = {
    grant_id: "grant-1",
    encrypted_access_token: "original-token",
  };
  let table = "";
  let requestedName: string | undefined;
  let afterId: string | undefined;
  const upsert = vi.fn(async (rows: Record<string, unknown>[], options: { onConflict: string }) => {
    expect(options.onConflict).toBe("connector_id,tool_name");
    for (const row of rows) {
      expect(row.connector_id).toBe(tool.connector_id);
      expect(row.tool_name).toBe(tool.tool_name);
      Object.assign(tool, row);
    }
    return { error: null };
  });
  const chain = {
    select: () => chain,
    eq: (key: string, value: unknown) => {
      if (key === "openai_tool_name") requestedName = String(value);
      return chain;
    },
    filter: () => chain,
    or: (condition: string) => {
      expect(condition).toBe("available.is.null,available.eq.true");
      return chain; // This fixture has one live tool and no unavailable rows.
    },
    order: () => chain,
    limit: () => chain,
    gt: (key: string, value: string) => {
      expect(key).toBe("id");
      afterId = value;
      return chain;
    },
    upsert,
    then: (resolve: (value: unknown) => unknown) =>
      Promise.resolve({ data: afterId === undefined || tool.id > afterId ? [{ ...tool }] : [], error: null }).then(resolve),
    maybeSingle: async () => ({
      data: table === "user_mcp_oauth_tokens" ? { ...token } : null,
      error: null,
    }),
    single: async () => ({
      data: table === "user_mcp_connectors"
        ? { ...connector }
        : requestedName !== undefined && requestedName !== tool.openai_tool_name
          ? null
          : { ...tool, user_mcp_connectors: { ...connector } },
      error: null,
    }),
    insert: async () => ({ error: null }),
  };
  let generation = 0;
  const db = {
    rpc: async (name: string, args: { p_generation?: string; p_tools?: Record<string, unknown>[] }) => {
      if (name === "reserve_mcp_tool_refresh") return { data: { ...connector, refresh_generation: String(++generation) }, error: null };
      expect(name).toBe("apply_mcp_tool_refresh");
      if (args.p_generation !== String(generation)) return { data: "superseded", error: null };
      await upsert(args.p_tools!, { onConflict: "connector_id,tool_name" });
      generation++;
      return { data: "applied", error: null };
    },
    from: (name: string) => {
      table = name;
      requestedName = undefined;
      afterId = undefined;
      return chain;
    },
  } as unknown as Db;
  return { connector, tool, db, token, upsert };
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
it.each([true, false])("refreshes a noncanonical name without replacing row identity or enabled=%s", async (enabled) => {
  const { connector, tool, db, upsert } = fixture();
  tool.tool_name = "send-message";
  tool.openai_tool_name = openaiToolName(connector as ConnectorRow, "send_message");
  tool.enabled = enabled;
  const oldName = tool.openai_tool_name;
  mocks.listTools.mockResolvedValue({ tools: [{ name: tool.tool_name, inputSchema: { type: "object" } }] });

  const summary = await refreshUserMcpConnectorTools("u1", connector.id, db);

  expect(upsert).toHaveBeenCalledOnce();
  expect(upsert.mock.calls[0][0][0]).not.toHaveProperty("id");
  expect(upsert.mock.calls[0][0][0]).not.toHaveProperty("enabled");
  expect(tool).toMatchObject({ id: "t1", tool_name: "send-message", enabled });
  expect(tool.openai_tool_name).toBe(oldName);
  expect(summary.tools).toEqual([expect.objectContaining({ id: "t1", toolName: "send-message", enabled })]);
});
it("retains a pending approval when refresh preserves the legacy tool identity", async () => {
  const { connector, tool, db } = fixture();
  connector.require_write_approval = true;
  tool.tool_name = "send-message";
  tool.openai_tool_name = openaiToolName(connector as ConnectorRow, "send_message");
  const owner = personalConnectorOwner("u1");
  const plan = await planMcpToolCall(owner, tool.openai_tool_name, { text: "reviewed" }, db);
  if (plan.type !== "approval") throw new Error("expected approval");
  mocks.listTools.mockResolvedValue({ tools: [{ name: tool.tool_name, inputSchema: { type: "object" } }] });
  await refreshUserMcpConnectorTools("u1", connector.id, db);

  const result = await executeApprovedMcpToolCall(owner, { ...plan.item, id: "a1" }, db);

  expect(tool.id).toBe(plan.item.binding.type === "mcp" && plan.item.binding.tool_id);
  expect(tool.openai_tool_name).toBe(plan.item.tool_name);
  expect(result.event).toMatchObject({ status: "ok", approval_id: "a1" });
  expect(mocks.callTool).toHaveBeenCalledExactlyOnceWith(
    { name: "send-message", arguments: { text: "reviewed" } },
    undefined,
    expect.any(Object),
  );
});
it("refuses a call whose model-facing name changes while the connection opens", async () => {
  const { connector, tool, db } = fixture();
  tool.tool_name = "send-message";
  tool.openai_tool_name = openaiToolName(connector as ConnectorRow, "send_message");
  const oldName = tool.openai_tool_name;
  mocks.connect.mockImplementation(async () => {
    tool.openai_tool_name = openaiToolName(connector as ConnectorRow, tool.tool_name);
  });

  const result = await executeMcpToolCall(personalConnectorOwner("u1"), oldName, {}, db);

  expect(result.event.status).toBe("error");
  expect(mocks.callTool).not.toHaveBeenCalled();
});
it("read-only mode must block a write tool whose server omitted annotations", async () => {
  const { connector, tool, db } = fixture({});
  connector.read_only = true;
  connector.require_write_approval = true;
  const plan = await planMcpToolCall(
    personalConnectorOwner("u1"),
    tool.openai_tool_name,
    { text: "hello" },
    db,
  );
  expect(plan.type).toBe("result");
});
it("requires approval for a shared skill despite an MCP opt-out, including at execution", async () => {
  const { tool, db } = fixture();
  const owner = { ...personalConnectorOwner("u1"), forceWriteApproval: true };
  expect((await planMcpToolCall(owner, tool.openai_tool_name, {}, db)).type).toBe("approval");
  await executeMcpToolCall(owner, tool.openai_tool_name, {}, db);
  expect(mocks.callTool).not.toHaveBeenCalled();
});

it("enabling approval while an MCP connection is opening must prevent an unapproved write", async () => {
  const { connector, tool, db } = fixture();
  expect(
    (await planMcpToolCall(personalConnectorOwner("u1"), tool.openai_tool_name, {}, db)).type,
  ).toBe("run");
  mocks.connect.mockImplementation(async () => {
    connector.require_write_approval = true;
  });
  await executeMcpToolCall(personalConnectorOwner("u1"), tool.openai_tool_name, { text: "hello" }, db);
  expect(mocks.callTool).not.toHaveBeenCalled();
});
it("an approval reviewed for one server must not execute against a replaced server", async () => {
  const { connector, tool, db } = fixture();
  connector.require_write_approval = true;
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
  const { connector, tool, db } = fixture();
  connector.require_write_approval = true;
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
  connector.require_write_approval = true;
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
  connector.require_write_approval = true;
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
