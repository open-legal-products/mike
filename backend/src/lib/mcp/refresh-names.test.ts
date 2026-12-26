import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ listTools: vi.fn(), callTool: vi.fn(), connect: vi.fn(), completeOAuth: vi.fn() }));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({ Client: class {
    listTools = mocks.listTools; callTool = mocks.callTool; connect = mocks.connect;
    close = async () => {};
} }));
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({ StreamableHTTPClientTransport: class {} }));
vi.mock("./client", async (original) => ({ ...(await original<typeof import("./client")>()), validateRemoteMcpUrl: async (url: string) => url }));
vi.mock("./oauth", async (original) => ({ ...(await original<typeof import("./oauth")>()), completeMcpConnectorOAuthAuthorization: mocks.completeOAuth, discoverOAuthMetadata: async () => { throw new Error("not OAuth"); } }));
import { McpOAuthRequiredError } from "./oauth";
import { openaiToolName } from "./client";
import { McpRefreshSupersededError } from "./errors";
import { completeUserMcpConnectorOAuth, buildUserMcpTools, executeMcpToolCall, executeMcpToolOnServer, executeApprovedMcpToolCall, getUserMcpConnector, listUserMcpConnectors, planMcpToolCall, setUserMcpToolEnabled, refreshUserMcpConnectorTools } from "./servers";
import { personalConnectorOwner } from "../connectorOwner";
import type { ConnectorRow, Db, ToolCacheRow } from "./types";

// Stateful database seam: enforce the immediate global alias uniqueness and
// connector/raw-name conflict target of schema.sql. Optional limits model
// PostgREST's response cap (after filtering/ordering) and gateway ID limits.
// This is NOT a live DB test.
function fixture(names = ["get-status"], limits: { lookupError?: Error; responseCap?: number; idLimit?: number; pageErrorAfter?: string; pageError?: Error; beforeUpsert?: () => Promise<void>; beforeToolUpdate?: () => Promise<void> } = {}) {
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
    const updates: string[][] = [];
    const reservationReads: Array<{ after?: string; limit?: number }> = [];
    const upserts: Record<string, unknown>[][] = [];
    const applies: Record<string, unknown>[][] = [];
    let generation = 0;
    const db = { rpc: async (name: string, args: { p_generation?: string; p_tools?: Record<string, unknown>[] }) => {
        if (name === "reserve_mcp_tool_refresh") {
            connector.refresh_generation = String(++generation);
            return { data: { ...connector }, error: null };
        }
        expect(name).toBe("apply_mcp_tool_refresh");
        const incoming = args.p_tools!;
        if (incoming.length) await limits.beforeUpsert?.();
        else await limits.beforeToolUpdate?.();
        if (connector.refresh_generation !== args.p_generation) return { data: "superseded", error: null };
        applies.push(incoming);
        const next = rows.map(row => ({ ...row }));
        for (const row of incoming) {
            if (next.some(old => old.openai_tool_name === row.openai_tool_name && old.tool_name !== row.tool_name)) return { data: null, error: new Error("UNIQUE(openai_tool_name)") };
            const existing = next.find(old => old.tool_name === row.tool_name);
            if (existing && existing.openai_tool_name !== row.openai_tool_name) return { data: null, error: new Error("alias ownership changed") };
            if (existing) Object.assign(existing, row, { last_seen_at: new Date().toISOString() });
            else next.push({ id: `new-${row.tool_name}`, enabled: true, last_seen_at: new Date().toISOString(), ...row } as ToolCacheRow);
        }
        for (const row of next) if (row.available !== false && !incoming.some(tool => tool.tool_name === row.tool_name)) {
            Object.assign(row, { available: false, enabled: false, approval_epoch: `removed-${generation}` });
        }
        rows.splice(0, rows.length, ...next);
        connector.refresh_generation = String(++generation);
        return { data: "applied", error: null };
    }, from: (table: string) => {
        const filters: [string, unknown][] = [];
        let update: Record<string, unknown> | undefined;
        let remove = false;
        let availableOnly = false;
        let sortKey: string | undefined;
        let projection = "";
        let after: string | undefined;
        let pageLimit: number | undefined;
        const matches = (row: ToolCacheRow) => filters.every(([key, value]) => key.startsWith("user_mcp_connectors.") || (Array.isArray(value) ? value.includes(row[key as keyof ToolCacheRow]) : row[key as keyof ToolCacheRow] === value));
        const result = () => {
            if (table === "user_mcp_connectors") return { data: [{ ...connector }], error: null };
            if (table === "user_mcp_oauth_tokens") return { data: [], error: null };
            if (projection === "id, tool_name, openai_tool_name, available, approval_epoch") {
                reservationReads.push({ after, limit: pageLimit });
                if (after !== undefined && after === limits.pageErrorAfter) return { data: [], error: limits.pageError! };
            }
            const selected = rows.filter(row => matches(row) && (!availableOnly || row.available == null || row.available === true) && (after === undefined || row.id > after));
            if (update && table === "user_mcp_connector_tools") {
                const idFilter = filters.find(([key]) => key === "id")?.[1];
                const ids = Array.isArray(idFilter) ? idFilter as string[] : [String(idFilter)];
                updates.push([...ids]);
                if (ids.length > (limits.idLimit ?? Infinity)) return { data: [], error: new Error("414 request URI too long") };
                selected.forEach(row => Object.assign(row, update));
            }
            if (remove) selected.forEach(row => rows.splice(rows.indexOf(row), 1));
            if (sortKey) selected.sort((a, b) => {
                const left = String(a[sortKey as keyof ToolCacheRow]), right = String(b[sortKey as keyof ToolCacheRow]);
                return left < right ? -1 : left > right ? 1 : 0;
            });
            return { data: selected.slice(0, update ? undefined : Math.min(limits.responseCap ?? Infinity, pageLimit ?? Infinity)).map(row => ({ ...row, user_mcp_connectors: { ...connector } })), error: null };
        };
        const chain = {
            select: (columns: string) => { projection = columns; return chain; }, filter: () => chain,
            order: (key: string) => { sortKey = key; return chain; },
            limit: (count: number) => { pageLimit = count; return chain; },
            gt: (key: string, value: string) => { expect(key).toBe("id"); after = value; return chain; },
            or: (condition: string) => {
                expect(condition).toBe("available.is.null,available.eq.true");
                availableOnly = true;
                return chain;
            },
            eq: (key: string, value: unknown) => { filters.push([key, value]); return chain; },
            in: (key: string, value: unknown[]) => { filters.push([key, value]); return chain; },
            update: (value: Record<string, unknown>) => { update = value; return chain; },
            delete: () => { remove = true; return chain; },
            then: async (resolve: (value: unknown) => unknown) => {
                if (update && table === "user_mcp_connector_tools") await limits.beforeToolUpdate?.();
                return resolve(result());
            },
            single: async () => limits.lookupError ? { data: null, error: limits.lookupError } : ({ data: table === "user_mcp_connectors" ? { ...connector } : result().data[0] ?? null, error: null }),
            maybeSingle: async () => ({ data: null, error: null }),
            insert: async () => ({ error: null }),
            upsert: async (incoming: Record<string, unknown>[], options: { onConflict: string }) => {
                await limits.beforeUpsert?.();
                upserts.push(incoming);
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
    return { connector, rows, db, updates, reservationReads, upserts, applies };
}
beforeEach(() => {
    vi.clearAllMocks();
    mocks.connect.mockResolvedValue(undefined);
    mocks.callTool.mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
});
it("keeps the OAuth prompt when checking the failed discovery also fails", async () => {
    const { connector, db } = fixture([], { lookupError: new Error("Lookup unavailable") });
    const required = new McpOAuthRequiredError();
    mocks.listTools.mockRejectedValueOnce(required);
    await expect(refreshUserMcpConnectorTools("u1", connector.id, db)).rejects.toBe(required);
});

function listed(names: string[]) {
    mocks.listTools.mockResolvedValue({ tools: names.map(name => ({ name, inputSchema: { type: "object" }, annotations: { readOnlyHint: true } })) });
}
it("reports saved authorization when catalogue refresh is superseded", async () => {
    const { connector, db } = fixture();
    mocks.completeOAuth.mockResolvedValueOnce({ userId: "u1", connectorId: connector.id });
    mocks.listTools.mockImplementationOnce(async () => {
        await db.rpc("reserve_mcp_tool_refresh", { p_user_id: "u1", p_connector_id: connector.id });
        return { tools: [] };
    });
    await expect(completeUserMcpConnectorOAuth("u1", "synthetic-state", "synthetic-code", db))
        .rejects.toMatchObject({ authorizationSaved: true, connectorId: connector.id });
    expect(mocks.completeOAuth).toHaveBeenCalledOnce();
});
it("keeps an unavailable alias owner beyond the first capped reservation page", async () => {
    const { connector, rows, db, reservationReads } = fixture(["pad_a", "pad_b", "get-status"], { responseCap: 2 });
    rows.forEach(row => { row.available = false; row.enabled = false; });
    rows[2].approval_epoch = "already-revoked";
    const original = { ...rows[2] };
    listed(["get_status"]);
    await refreshUserMcpConnectorTools("u1", connector.id, db);
    expect(rows.find(row => row.id === original.id)).toEqual(original);
    const sibling = rows.find(row => row.tool_name === "get_status")!;
    expect(sibling.openai_tool_name).not.toBe(original.openai_tool_name);
    expect(reservationReads.map(read => read.after)).toEqual([undefined, "t1", "t2"]);
    const owner = personalConnectorOwner("u1");
    expect((await executeMcpToolCall(owner, original.openai_tool_name, {}, db)).event.status).toBe("error");
    expect(mocks.callTool).not.toHaveBeenCalled();
    expect((await executeMcpToolCall(owner, sibling.openai_tool_name, {}, db)).event.status).toBe("ok");
    expect(mocks.callTool).toHaveBeenCalledExactlyOnceWith({ name: "get_status", arguments: {} }, undefined, expect.any(Object));
});
it.each([4, 5])("removes live and null-availability tools beyond a capped first page with %s reservations", async (count) => {
    const { connector, rows, db, reservationReads } = fixture(Array.from({ length: count }, (_, i) => `old_${i}`), { responseCap: 2 });
    rows.forEach(row => { row.available = false; row.approval_epoch = "already-revoked"; });
    rows[2].available = true;
    Object.assign(rows[3], { available: null });
    rows[2].enabled = rows[3].enabled = true;
    const originals = rows.map(row => ({ ...row }));
    rows.reverse(); // Paging must impose its own stable primary-key order.
    listed([]);
    await refreshUserMcpConnectorTools("u1", connector.id, db);
    for (const original of originals) {
        const current = rows.find(row => row.id === original.id)!;
        expect(current.openai_tool_name).toBe(original.openai_tool_name);
        if (original.available === false) expect(current).toEqual(original);
        else {
            expect(current).toMatchObject({ enabled: false, available: false });
            expect(current.approval_epoch).not.toBe(original.approval_epoch);
        }
    }
    expect(reservationReads.map(read => read.after)).toEqual(count === 4 ? [undefined, "t1", "t3"] : [undefined, "t1", "t3", "t4"]);
    expect(reservationReads.every(read => read.limit === 1000)).toBe(true);
});
it("refuses a partial reservation read before tool writes and retains the page error cause", async () => {
    const pageError = new Error("synthetic page failure");
    const { connector, rows, db, upserts, updates } = fixture(["a", "b", "c"], { responseCap: 2, pageErrorAfter: "t1", pageError });
    const originals = rows.map(row => ({ ...row }));
    listed(["new_tool"]);
    const failure = await refreshUserMcpConnectorTools("u1", connector.id, db).then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ name: "BatchedQueryError", cause: pageError });
    expect((failure as Error).cause).toBe(pageError);
    expect(upserts).toEqual([]);
    expect(updates).toEqual([]);
    expect(rows).toEqual(originals);
});
it.each(["list", "count", "get"])("keeps live and legacy-null tools visible past retained reservations in %s", async (read) => {
    const { connector, rows, db } = fixture(["a_removed", "b_removed", "live", "null_legacy"], { responseCap: 2 });
    rows[0].available = rows[1].available = false;
    rows[2].available = true;
    Object.assign(rows[3], { available: null });
    const summary = read === "get"
        ? await getUserMcpConnector("u1", connector.id, db)
        : (await listUserMcpConnectors(personalConnectorOwner("u1"), db, { includeTools: read !== "count" }))[0];
    expect(summary.toolCount).toBe(2);
    if (read !== "count") expect(summary.tools.map(tool => tool.toolName)).toEqual(["live", "null_legacy"]);
});
it("batches newly removed tools without rewriting historical reservations", async () => {
    const { connector, rows, db, applies } = fixture(
        Array.from({ length: 121 }, (_, i) => `removed_${i}`), { idLimit: 50 },
    );
    rows[0].available = false;
    rows[0].approval_epoch = "already-revoked";
    const originalAliases = rows.map(row => row.openai_tool_name);
    listed([]);
    await refreshUserMcpConnectorTools("u1", connector.id, db);
    // The historical test identity is retained; removal batches now execute
    // inside one atomic RPC rather than independent client HTTP updates.
    expect(applies).toEqual([[]]);
    expect(rows[0].approval_epoch).toBe("already-revoked");
    expect(rows.slice(1).every(row => row.available === false && row.enabled === false && row.approval_epoch)).toBe(true);
    expect(rows.map(row => row.openai_tool_name)).toEqual(originalAliases);
    const epochs = rows.map(row => row.approval_epoch);
    await refreshUserMcpConnectorTools("u1", connector.id, db);
    expect(applies).toHaveLength(2);
    expect(rows.map(row => row.approval_epoch)).toEqual(epochs);
});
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
// Promise barriers pause real production writes at the database seam, not a
// reimplementation of refresh. Separate Db handles share the same fixture rows.
// This models backend callers but is not live-DB or multi-process verification.
function barrier() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve: () => resolve() };
}
it.each([false, true])("does not resurrect a newer removal when old upsert writes last=%s", async (oldWritesLast) => {
    const entered = barrier(), release = barrier();
    const newerEntered = barrier(), releaseNewer = barrier();
    let pause = true;
    const { connector, rows, db } = fixture(["get-status"], {
        beforeUpsert: async () => {
            if (!pause) return;
            pause = false;
            entered.resolve();
            await release.promise;
        },
    });
    const alias = rows[0].openai_tool_name;
    const secondDb = { ...db } as Db;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
        vi.setSystemTime(new Date("2026-12-19T15:10:00Z"));
        listed(["get-status"]);
        const older = refreshUserMcpConnectorTools("u1", connector.id, db).catch(error => { expect(error).toBeInstanceOf(McpRefreshSupersededError); });
        await entered.promise;
        vi.setSystemTime(new Date("2026-12-19T15:11:00Z"));
        listed([]);
        if (!oldWritesLast) mocks.listTools.mockImplementationOnce(async () => {
            newerEntered.resolve();
            await releaseNewer.promise;
            return { tools: [] };
        });
        const newer = refreshUserMcpConnectorTools("u1", connector.id, secondDb);
        if (!oldWritesLast) {
            await newerEntered.promise;
            release.resolve();
            await older;
            releaseNewer.resolve();
        }
        await newer;
        const removed = { ...rows[0] };
        release.resolve();
        await older;
        console.info("overlap-removal", JSON.stringify({ oldWritesLast, removed, final: rows[0] }));
        expect(rows[0].enabled).toBe(false); // Availability alone is NOT enable/approval bypass.
        expect(rows[0].approval_epoch).toBe(removed.approval_epoch);
        expect(rows[0].openai_tool_name).toBe(alias);
        expect((await executeMcpToolCall(personalConnectorOwner("u1"), alias, {}, db)).event.status).toBe("error");
        expect(mocks.callTool).not.toHaveBeenCalled();
        expect(rows[0].available).toBe(false);
    } finally { release.resolve(); releaseNewer.resolve(); vi.useRealTimers(); }
});
it.each([false, true])("does not hide a newer listing when old removal writes last=%s", async (oldWritesLast) => {
    const entered = barrier(), release = barrier();
    const newerEntered = barrier(), releaseNewer = barrier();
    let pause = true;
    const { connector, rows, db } = fixture(["get-status"], {
        beforeToolUpdate: async () => {
            if (!pause) return;
            pause = false;
            entered.resolve();
            await release.promise;
        },
    });
    const alias = rows[0].openai_tool_name;
    const secondDb = { ...db } as Db;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
        vi.setSystemTime(new Date("2026-12-19T15:10:00Z"));
        listed([]);
        const older = refreshUserMcpConnectorTools("u1", connector.id, db).catch(error => { expect(error).toBeInstanceOf(McpRefreshSupersededError); });
        await entered.promise;
        vi.setSystemTime(new Date("2026-12-19T15:11:00Z"));
        listed(["get-status"]);
        if (!oldWritesLast) mocks.listTools.mockImplementationOnce(async () => {
            newerEntered.resolve();
            await releaseNewer.promise;
            return { tools: [{ name: "get-status", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] };
        });
        const newer = refreshUserMcpConnectorTools("u1", connector.id, secondDb);
        if (!oldWritesLast) {
            await newerEntered.promise;
            release.resolve();
            await older;
            releaseNewer.resolve();
        }
        await newer;
        const listedRow = { ...rows[0] };
        release.resolve();
        await older;
        console.info("overlap-listing", JSON.stringify({ oldWritesLast, listed: listedRow, final: rows[0] }));
        expect(rows[0].openai_tool_name).toBe(alias);
        expect(rows[0].last_seen_at).toBe("2026-12-19T15:11:00.000Z");
        expect.soft(rows[0].approval_epoch).toBe(listedRow.approval_epoch);
        expect.soft(rows[0].enabled).toBe(listedRow.enabled);
        expect(rows[0].available).toBe(true);
    } finally { release.resolve(); releaseNewer.resolve(); vi.useRealTimers(); }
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
