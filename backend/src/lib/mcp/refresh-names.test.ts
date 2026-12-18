import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ listTools: vi.fn(), callTool: vi.fn(), connect: vi.fn() }));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({ Client: class {
    listTools = mocks.listTools; callTool = mocks.callTool; connect = mocks.connect;
    close = async () => {};
} }));
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({ StreamableHTTPClientTransport: class {} }));
vi.mock("./client", async (original) => ({ ...(await original<typeof import("./client")>()), validateRemoteMcpUrl: async (url: string) => url }));
vi.mock("./oauth", async (original) => ({ ...(await original<typeof import("./oauth")>()), discoverOAuthMetadata: async () => { throw new Error("not OAuth"); } }));
import { openaiToolName } from "./client";
import { buildUserMcpTools, executeMcpToolCall, executeMcpToolOnServer, executeApprovedMcpToolCall, planMcpToolCall, setUserMcpToolEnabled, refreshUserMcpConnectorTools } from "./servers";
import { personalConnectorOwner } from "../connectorOwner";
import type { ConnectorRow, Db, ToolCacheRow } from "./types";

// Stateful database seam: enforce the immediate global alias uniqueness and
// connector/raw-name conflict target of schema.sql. This is NOT a live DB test.
function fixture(names = ["get-status"]) {
    const connector: ConnectorRow = {
        id: "c1", user_id: "u1", name: "Account", transport: "streamable_http",
        server_url: "https://example.com/mcp", auth_type: "none", enabled: true,
        read_only: false, require_write_approval: false, tool_policy: null,
        encrypted_auth_config: null, auth_config_iv: null, auth_config_tag: null,
        created_at: "2026-12-18T00:00:00Z", updated_at: "2026-12-18T00:00:00Z",
    };
    const rows: ToolCacheRow[] = names.map((name, i) => ({
        id: `t${i}`, connector_id: connector.id, tool_name: name,
        openai_tool_name: openaiToolName(connector, name.replace(/-/g, "_")),
        enabled: i === 0, annotations: { readOnlyHint: true }, requires_confirmation: false,
        title: null, description: null, input_schema: { type: "object" },
        output_schema: null, last_seen_at: "2026-12-18T00:00:00Z",
    }));
    const db = { from: (table: string) => {
        const filters: [string, unknown][] = [];
        let update: Record<string, unknown> | undefined;
        let remove = false;
        const matches = (row: ToolCacheRow) => filters.every(([key, value]) => key.startsWith("user_mcp_connectors.") || (Array.isArray(value) ? value.includes(row[key as keyof ToolCacheRow]) : row[key as keyof ToolCacheRow] === value));
        const result = () => {
            const selected = rows.filter(matches);
            if (update) selected.forEach(row => Object.assign(row, update));
            if (remove) selected.forEach(row => rows.splice(rows.indexOf(row), 1));
            return { data: selected.map(row => ({ ...row, user_mcp_connectors: { ...connector } })), error: null };
        };
        const chain = {
            select: () => chain, order: () => chain, filter: () => chain, or: () => chain,
            eq: (key: string, value: unknown) => { filters.push([key, value]); return chain; },
            in: (key: string, value: unknown[]) => { filters.push([key, value]); return chain; },
            update: (value: Record<string, unknown>) => { update = value; return chain; },
            delete: () => { remove = true; return chain; },
            then: (resolve: (value: unknown) => unknown) => Promise.resolve(result()).then(resolve),
            single: async () => ({ data: table === "user_mcp_connectors" ? { ...connector } : result().data[0] ?? null, error: null }),
            maybeSingle: async () => ({ data: null, error: null }),
            insert: async () => ({ error: null }),
            upsert: async (incoming: Record<string, unknown>[], options: { onConflict: string }) => {
                expect(options.onConflict).toBe("connector_id,tool_name");
                const next = rows.map(row => ({ ...row }));
                for (const row of incoming) {
                    if (next.some(old => old.openai_tool_name === row.openai_tool_name && old.tool_name !== row.tool_name)) return { error: new Error("UNIQUE(openai_tool_name)") };
                    const existing = next.find(old => old.tool_name === row.tool_name);
                    if (existing) Object.assign(existing, row);
                    else next.push({ id: `new-${row.tool_name}`, enabled: true, ...row } as ToolCacheRow);
                }
                rows.splice(0, rows.length, ...next);
                return { error: null };
            },
        };
        return chain;
    } } as unknown as Db;
    return { connector, rows, db };
}
beforeEach(() => {
    vi.clearAllMocks();
    mocks.connect.mockResolvedValue(undefined);
    mocks.callTool.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
});
function listed(names: string[]) {
    mocks.listTools.mockResolvedValue({ tools: names.map(name => ({ name, inputSchema: { type: "object" }, annotations: { readOnlyHint: true } })) });
}
it.each([["get_status", "get-status"], ["get-status", "get_status"]])("refreshes legacy identity with listed order %j", async (...names) => {
    const { connector, rows, db } = fixture();
    const original = { ...rows[0] };
    listed(names);
    await refreshUserMcpConnectorTools("u1", connector.id, db);
    expect(rows.find(row => row.tool_name === "get-status")).toMatchObject({
        id: original.id, tool_name: original.tool_name,
        openai_tool_name: original.openai_tool_name, enabled: original.enabled,
    });
    expect(new Set(rows.map(row => row.openai_tool_name)).size).toBe(2);
});
it("keeps multiple existing alias owners and disabled choices rather than swapping names", async () => {
    const { connector, rows, db } = fixture(["get-status", "get_status"]);
    rows[1].openai_tool_name = openaiToolName(connector, "get-status");
    const original = rows.map(row => ({ ...row }));
    listed(["get_status", "get-status"]);
    await refreshUserMcpConnectorTools("u1", connector.id, db);
    for (const row of original) expect(rows.find(current => current.id === row.id)).toMatchObject({
        id: row.id, tool_name: row.tool_name,
        openai_tool_name: row.openai_tool_name, enabled: row.enabled,
    });
});
it.each(["before", "after"])("never sends a stale exported alias to a sibling when resolution happens %s refresh", async (timing) => {
    const { connector, rows, db } = fixture();
    const owner = personalConnectorOwner("u1");
    const exported = await buildUserMcpTools(owner, db);
    const alias = exported[0].function.name;
    listed(["get-status", "get_status"]);
    if (timing === "before") mocks.connect.mockImplementationOnce(async () => { await refreshUserMcpConnectorTools("u1", connector.id, db); });
    else await refreshUserMcpConnectorTools("u1", connector.id, db);
    const result = await executeMcpToolCall(owner, alias, {}, db);
    expect(result.event.status).toBe("ok");
    expect(mocks.callTool).toHaveBeenCalledExactlyOnceWith({ name: "get-status", arguments: {} }, undefined, expect.any(Object));
    expect(rows.find(row => row.id === "t0")?.openai_tool_name).toBe(alias);
});
it("does not reuse a removed legacy alias for a newly listed sibling", async () => {
    const { connector, rows, db } = fixture();
    const alias = rows[0].openai_tool_name;
    listed([]);
    await refreshUserMcpConnectorTools("u1", connector.id, db);
    expect(rows.find(row => row.id === "t0")).toMatchObject({ openai_tool_name: alias, enabled: false });
    listed(["get_status"]);
    await refreshUserMcpConnectorTools("u1", connector.id, db);
    const siblingAlias = rows.find(row => row.tool_name === "get_status")?.openai_tool_name;
    expect(siblingAlias).not.toBe(alias);
    await refreshUserMcpConnectorTools("u1", connector.id, db);
    expect(rows.find(row => row.tool_name === "get_status")?.openai_tool_name).toBe(siblingAlias);
    const result = await executeMcpToolCall(personalConnectorOwner("u1"), alias, {}, db);
    expect(result.event.status).toBe("error");
    expect(mocks.callTool).not.toHaveBeenCalled();
});
it("refuses a removed tool after the ordinary enable toggle", async () => {
    const { connector, rows, db } = fixture();
    const alias = rows[0].openai_tool_name;
    listed([]);
    await refreshUserMcpConnectorTools("u1", connector.id, db);
    const summary = await setUserMcpToolEnabled("u1", connector.id, "t0", true, db);
    expect(summary.tools).toEqual([]);
    expect(summary.toolCount).toBe(0);
    expect(await buildUserMcpTools(personalConnectorOwner("u1"), db)).toEqual([]);
    expect((await executeMcpToolCall(personalConnectorOwner("u1"), alias, {}, db)).event.status).toBe("error");
    expect(await executeMcpToolOnServer(personalConnectorOwner("u1"), { serverUrl: connector.server_url, toolName: "get-status", arguments: {} }, db)).toBeNull();
    expect(mocks.callTool).not.toHaveBeenCalled();
});
it.each([false, true])("invalidates an old approval through removal and reappearance=%s", async (reappear) => {
    const { connector, rows, db } = fixture();
    connector.require_write_approval = true;
    rows[0].requires_confirmation = true;
    const alias = rows[0].openai_tool_name;
    const owner = personalConnectorOwner("u1");
    const plan = await planMcpToolCall(owner, alias, { reviewed: true }, db);
    expect(plan.type).toBe("approval");
    if (plan.type !== "approval") throw new Error("expected approval");
    listed([]);
    await refreshUserMcpConnectorTools("u1", connector.id, db);
    if (reappear) {
        listed(["get-status", "get_status"]);
        await refreshUserMcpConnectorTools("u1", connector.id, db);
        expect(rows.find(row => row.tool_name === "get_status")?.openai_tool_name).not.toBe(alias);
    }
    await setUserMcpToolEnabled("u1", connector.id, "t0", true, db);
    const result = await executeApprovedMcpToolCall(owner, { ...plan.item, id: "old-approval" }, db);
    expect(result.event.status).toBe("error");
    expect(mocks.callTool).not.toHaveBeenCalled();
});
it("refuses removal and retoggle during connect with zero SDK calls", async () => {
    const { connector, rows, db } = fixture();
    const alias = rows[0].openai_tool_name;
    mocks.connect.mockImplementationOnce(async () => {
        listed([]);
        await refreshUserMcpConnectorTools("u1", connector.id, db);
        await setUserMcpToolEnabled("u1", connector.id, "t0", true, db);
    });
    expect((await executeMcpToolCall(personalConnectorOwner("u1"), alias, {}, db)).event.status).toBe("error");
    expect(mocks.callTool).not.toHaveBeenCalled();
});
