import { beforeEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../../../__tests__/helpers/scriptedDb";

vi.mock("../../../../lib/skillCatalog", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../lib/skillCatalog")>(),
  ensureDefaultSkills: vi.fn(async () => {}),
}));
vi.mock("../../../../lib/documentVersions", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../lib/documentVersions")>(),
  attachActiveVersionPaths: vi.fn(async () => {}),
}));
const connectors = vi.hoisted(() => {
  const result = { content: "{}", event: { type: "mcp_tool_call", connector_id: "", connector_name: "", tool_name: "", openai_tool_name: "", status: "ok" } };
  const family = () => ({ plan: vi.fn(async () => ({ type: "run" })), execute: vi.fn(async () => result) });
  return { mcp: family(), drive: family(), google: family() };
});
vi.mock("../../../../lib/mcpConnectors", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../lib/mcpConnectors")>(),
  planMcpToolCall: connectors.mcp.plan,
  executeMcpToolCall: connectors.mcp.execute,
}));
vi.mock("../../../../lib/integrations/googleDrive", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../lib/integrations/googleDrive")>(),
  planGoogleDriveCall: connectors.drive.plan,
  executeGoogleDriveToolCall: connectors.drive.execute,
}));
vi.mock("../../../../lib/integrations/googleWorkspace", async importOriginal => ({
  ...await importOriginal<typeof import("../../../../lib/integrations/googleWorkspace")>(),
  planGoogleWorkspaceCall: connectors.google.plan,
  executeGoogleWorkspaceToolCall: connectors.google.execute,
}));
import { buildSkillStore } from "../contextBuilders";
import { runToolCalls } from "../tools/toolDispatcher";
import { catalogSkillId } from "../../../../lib/skillCatalog";
import type { SkillStore } from "../types";

beforeEach(() => vi.clearAllMocks());

describe("assistant workspace boundaries", () => {
  it("loads only current authorized skills and their assets, with global built-ins exempt", async () => {
    const fake = scriptedDb([
      { table: "organizations", data: { kind: "team" } },
      { table: "mike_skills", data: [{ id: "version" }] },
      { table: "mike_skills", data: [] },
      { table: "mike_skills", data: [{ id: "version", skill_key: "global", title: "Built-in", prompt_md: "Global" }] },
      // The catalog itself applies current authorization. The loader only
      // normalizes workspace placement; execution still rechecks below.
      { rpc: "get_skills_overview", data: [{ id: "allowed", org_id: "firm", title: "Here", prompt_md: "Local" }] },
      { table: "organizations", data: [{ id: "firm", kind: "team" }] },
      { rpc: "get_skills_overview", data: [] },
      { table: "documents", data: [] },
    ]);
    const store = await buildSkillStore("u", "u@example.com", fake.db, "firm");
    expect([...store.keys()]).toEqual([catalogSkillId("global"), "allowed"]);
    expect(fake.calls.find(call => call.table === "get_skills_overview")?.args).toMatchObject({ p_workspace: "firm" });
    expect(fake.calls.at(-1)?.filters).toContainEqual(["in", "skill_id", ["allowed"]]);
    fake.done();
  });

  it.each([
    ["u", "private", true],
    ["u", "shared", false],
    ["other", "shared", false],
    ["other", "organization", false],
    [null, "private", false],
  ] as const)("checks the selected skill before the first tool call (%s, %s)", async (user_id, access_scope, privateToUser) => {
    const fake = scriptedDb([
      { table: "mike_skills", data: [] },
      { rpc: "get_skills_overview", data: [{ id: "w", user_id, access_scope, title: "Skill", prompt_md: "Steps" }] },
      { rpc: "get_skills_overview", data: [] },
      { table: "documents", data: [] },
    ]);
    const store = await buildSkillStore("u", undefined, fake.db, null, "w");
    expect(store.get("w")?.privateToUser).toBe(privateToUser);
    expect(!!store.sharedSkillUsed).toBe(!privateToUser);
    fake.done();
  });

  it.each([
    { data: { content: [{ type: "skill_applied", skill_id: "removed" }] }, shared: true },
    { data: { content: [{ type: "delegation", events: [{ type: "skill_applied", skill_id: "w", shared: true }] }] }, shared: true },
    { data: null, shared: true },
    { data: { content: [{ type: "skill_applied", skill_id: "w", shared: false }] }, shared: false },
  ])("rebuilds the shared-skill guard from the resumed answer (%#)", async ({ data, shared }) => {
    const fake = scriptedDb([
      { table: "mike_skills", data: [] },
      { rpc: "get_skills_overview", data: [{ id: "w", user_id: "u", access_scope: "private", title: "Skill", prompt_md: "Steps" }] },
      { rpc: "get_skills_overview", data: [] },
      { table: "chat_messages", data },
      { table: "documents", data: [] },
    ]);
    const store = await buildSkillStore("u", undefined, fake.db, null, undefined, { chatId: "chat", messageId: "message" });
    expect(!!store.sharedSkillUsed).toBe(shared);
    fake.done();
  });

  it("cache regression: transfers global prompt bodies once per active version", async () => {
    let version = "one", bodies = 0;
    const db = {
      rpc: async () => ({ data: [], error: null }),
      from: () => {
        let columns = "", continuation = false;
        const query = {
          select(value: string) { columns = value; return query; },
          eq: () => query, order: () => query, limit: () => query, in: () => query,
          gt() { continuation = true; return query; },
          then(resolve: (value: unknown) => void) {
            const body = columns.includes("prompt_md");
            if (!continuation && body) bodies++;
            resolve({ data: continuation ? [] : [{ id: version, skill_key: "global",
              ...(body && { title: "Global", prompt_md: version }) }], error: null });
          },
        };
        return query;
      },
    } as unknown as import("../../../../lib/supabase").Db;
    for (let turn = 0; turn < 2; turn++) {
      expect((await buildSkillStore("u", undefined, db)).get(catalogSkillId("global"))?.skill_md).toBe("one");
    }
    expect(bodies).toBe(1);
    version = "two";
    expect((await buildSkillStore("u", undefined, db)).get(catalogSkillId("global"))?.skill_md).toBe("two");
    expect(bodies).toBe(2);
  });

  it("loads only active catalog versions per turn and resolves a retired one on demand", async () => {
    const fake = scriptedDb([
      { table: "mike_skills", data: [] },
      { rpc: "get_skills_overview", data: [] },
      { table: "mike_skills", data: { skill_key: "retired", type: "assistant", title: "Old", prompt_md: "Old steps" } },
    ]);
    const store = await buildSkillStore("u", "u@example.com", fake.db);
    // Retired versions are never deleted, so an unfiltered read grows with
    // every catalog sync and ships every historical prompt each turn.
    expect(fake.calls[0].filters).toContainEqual(["eq", "active", true]);
    const id = catalogSkillId("retired");
    const result = await runToolCalls([{ id: "call", function: { name: "read_skill", arguments: JSON.stringify({ skill_id: id }) } }], new Map(), "u", fake.db, vi.fn(), store);
    expect(result.skillsApplied).toEqual([{ skill_id: id, title: "Old" }]);
    expect(store.get(id)?.listed).toBe(false);
    fake.done();
  });

  it("rechecks read_skill before exposing cached instructions or assets", async () => {
    const skills: SkillStore = new Map([["wf", { title: "Secret", skill_md: "Confidential instructions", assets: [{ asset_id: "doc", filename: "Secret.docx", file_type: "docx", storage_path: "secret" }] }]]);
    const fake = scriptedDb([{ table: "skills", data: null }]);
    const docs = new Map();
    const result = await runToolCalls([{ id: "call", function: { name: "read_skill", arguments: '{"skill_id":"wf"}' } }], docs, "u", fake.db, vi.fn(), skills);
    expect(JSON.stringify(result.toolResults)).not.toContain("Confidential");
    expect(result.skillsApplied).toEqual([]);
    expect(docs.size).toBe(0);
    fake.done();
  });

  it.each([
    ["mcp_secret_search", "mcp"],
    ["google_drive_search", "drive"],
    ["gmail_search", "google"],
  ] as const)("runs %s on the person's connections for the conversation's organization", async (name, family) => {
    const fake = scriptedDb([{ table: "organizations", data: { kind: "team" } }]);
    await runToolCalls([{ id: "call", function: { name, arguments: "{}" } }], new Map(), "u", fake.db, vi.fn(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { orgId: "firm" });
    const owner = { userId: "u", orgId: "firm" };
    expect(connectors[family].plan).toHaveBeenCalledWith(owner, name, {}, fake.db);
    // MCP calls also carry the source providers' result-cap policy.
    const callOptions = family === "mcp" ? [{ maxResultChars: expect.any(Function) }] : [];
    expect(connectors[family].execute).toHaveBeenCalledWith(owner, name, {}, fake.db, ...callOptions);
    fake.done();
  });

  it("runs connector tools on Personal connections in a person's own organization", async () => {
    const fake = scriptedDb([{ table: "organizations", data: { kind: "personal" } }]);
    await runToolCalls([{ id: "call", function: { name: "mcp_search", arguments: "{}" } }], new Map(), "u", fake.db, vi.fn(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { orgId: "mine" });
    expect(connectors.mcp.execute).toHaveBeenCalledWith({ userId: "u", orgId: null }, "mcp_search", {}, fake.db, { maxResultChars: expect.any(Function) });
    fake.done();
  });
});
