import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    listTools: vi.fn(),
    loadConnector: vi.fn(),
}));

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
    Client: class {
        connect = async () => undefined;
        listTools = mocks.listTools;
        close = async () => undefined;
    },
}));
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
    StreamableHTTPClientTransport: class {},
}));
vi.mock("../storedCredentials", () => ({ recordStoredCredentialUse: () => undefined }));
vi.mock("./client", async (original) => ({
    ...(await original<typeof import("./client")>()),
    loadConnector: (...args: unknown[]) => mocks.loadConnector(...args),
    validateRemoteMcpUrl: async (url: string) => url,
}));

import { refreshUserMcpConnectorTools } from "./servers";
import type { Db } from "./types";

type Row = Record<string, unknown>;

/** The connector's cached tools, with the writes refresh makes to them. */
function toolsDb(cached: Row[]) {
    const writes: { op: string; values?: unknown; filters: [string, unknown][] }[] = [];
    const db = {
        from(table: string) {
            const filters: [string, unknown][] = [];
            let op = "select";
            let values: unknown;
            const chain: Record<string, unknown> = {
                select: () => chain,
                update: (next: unknown) => ((op = "update"), (values = next), chain),
                upsert: (next: unknown) => ((op = "upsert"), (values = next), chain),
                delete: () => ((op = "delete"), chain),
                eq: (key: string, value: unknown) => (filters.push([key, value]), chain),
                in: (key: string, value: unknown) => (filters.push([key, value]), chain),
                order: () => chain,
                single: async () => ({ data: null, error: { message: "not in this test" } }),
                maybeSingle: async () => ({ data: null, error: null }),
                then: (resolve: (value: unknown) => unknown) => {
                    if (table === "user_mcp_connector_tools" && op !== "select") writes.push({ op, values, filters });
                    const data = table === "user_mcp_connector_tools" && op === "select" ? cached : [];
                    return Promise.resolve({ data, error: null }).then(resolve);
                },
            };
            return chain;
        },
    } as unknown as Db;
    return { db, writes };
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadConnector.mockResolvedValue({
        id: "c1",
        user_id: "u1",
        name: "Cases",
        server_url: "https://mcp.example.com/mcp",
        auth_type: "none",
        enabled: true,
        encrypted_auth_config: null,
        auth_config_iv: null,
        auth_config_tag: null,
    });
});

it("forgets the person's choice for a tool the server now classifies differently, and only for it", async () => {
    const { db, writes } = toolsDb([
        // Allowed as a read; the server now says it writes.
        { tool_name: "list_cases", annotations: { readOnlyHint: true }, requires_confirmation: false, permission: "allow" },
        // Still a read: the choice stays.
        { tool_name: "get_case", annotations: { readOnlyHint: true }, requires_confirmation: false, permission: "ask" },
        // Reclassified, but no choice to forget.
        { tool_name: "search", annotations: {}, requires_confirmation: true, permission: null },
    ]);
    mocks.listTools.mockResolvedValue({
        tools: [
            { name: "list_cases", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } },
            { name: "get_case", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
            { name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
        ],
    });

    await refreshUserMcpConnectorTools("u1", "c1", db);

    const upsert = writes.find((write) => write.op === "upsert");
    // The bulk upsert never carries a permission, so it cannot clear one.
    expect((upsert?.values as Row[]).every((row) => !("permission" in row))).toBe(true);
    const cleared = writes.filter((write) => write.op === "update");
    expect(cleared).toHaveLength(1);
    expect(cleared[0].values).toMatchObject({ permission: null });
    expect(cleared[0].filters).toEqual([
        ["connector_id", "c1"],
        ["tool_name", ["list_cases"]],
    ]);
    // Cleared before the new classification is saved, so a failed clear
    // never leaves the old choice on the new kind of tool.
    expect(writes.indexOf(cleared[0])).toBeLessThan(writes.indexOf(upsert!));
});
