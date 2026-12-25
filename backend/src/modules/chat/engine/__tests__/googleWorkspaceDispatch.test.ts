import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runToolCalls } from "../tools/toolDispatcher";
import { scriptedDb } from "../../../../__tests__/helpers/scriptedDb";
import type { SkillStore } from "../types";
import { workspaceDb } from "../../../../lib/integrations/__tests__/googleWorkspaceDb";
import { driveDb } from "../../../../lib/integrations/__tests__/googleDriveDb";
import { encryptFields } from "../../../../lib/integrations/googleWorkspaceAuth";
beforeEach(() => {
  vi.stubEnv("MCP_CONNECTORS_ENCRYPTION_SECRET", "test-secret");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const send = {
  id: "send",
  function: {
    name: "gmail_send",
    arguments: JSON.stringify({
      to: ["test@example.com"],
      subject: "hello",
      body: "fixture",
    }),
  },
};

it.each([false, true])("dispatches Drive writes with approval required: %s", async (requiresApproval) => {
  const store = driveDb({ tokenRow: {
    user_id: "u1", grant_id: "drive-grant", scope: "https://www.googleapis.com/auth/drive",
    // Default: a write asks. "Always allow" runs it without a review.
    tool_permissions: requiresApproval ? {} : { google_drive_create_folder: "allow" },
    expires_at: "2099-01-01",
    ...encryptFields("access_token", "test-token"),
  } });
  const fetchMock = vi.fn(async () => Response.json({ id: "folder-created" }));
  vi.stubGlobal("fetch", fetchMock);
  const result = await runToolCalls(
    [{ id: "create-folder", function: { name: "google_drive_create_folder", arguments: JSON.stringify({ name: "Matter" }) } }],
    new Map(), "u1", store.db, vi.fn(),
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { connectorApprovals: true },
  );
  expect(fetchMock).toHaveBeenCalledTimes(requiresApproval ? 0 : 1);
  if (requiresApproval) {
    expect(result.askInputsEvents[0].items[0]).toMatchObject({ kind: "approval", tool_name: "google_drive_create_folder", binding: { provider: "google-drive", grant_id: "drive-grant" } });
  } else {
    expect(result.mcpEvents[0]).toMatchObject({ status: "ok", connector_name: "Google Drive" });
  }
});

/** A Gmail grant whose send either asks (the default) or is set to "Always allow". */
function gmailStore(sendAsks: boolean) {
  const store = workspaceDb();
  store.tables.user_google_workspace_tokens.push({
    user_id: "u1",
    provider: "gmail",
    grant_id: "g1",
    account_email: "other@example.com",
    write_enabled: true,
    tool_permissions: sendAsks ? {} : { gmail_send: "allow" },
    expires_at: "2099-01-01",
    ...encryptFields("access_token", "test-token"),
  });
  const fetchMock = vi.fn<typeof fetch>(
    async () => new Response(JSON.stringify({ id: "m1" })),
  );
  vi.stubGlobal("fetch", fetchMock);
  return { store, fetchMock };
}

async function dispatch(
  store: ReturnType<typeof workspaceDb>,
  calls: Parameters<typeof runToolCalls>[0],
  connectorApprovals: boolean,
  skillStore?: SkillStore,
) {
  const write = vi.fn();
  const result = await runToolCalls(
    calls,
    new Map(),
    "u1",
    store.db,
    write,
    skillStore,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { connectorApprovals },
  );
  return { result, stream: write.mock.calls.map((c) => c[0]).join("") };
}

it.each([true, false])("runs a write set to Always allow under any skill, private to user = %s", async (privateToUser) => {
  const { store, fetchMock } = gmailStore(false);
  const skills: SkillStore = new Map([
    ["wf", { title: "Skill", skill_md: "Steps", privateToUser }],
  ]);
  const fake = scriptedDb([
    { table: "skills", data: { id: "wf", user_id: privateToUser ? "u1" : "other", creator_authored: true, visibility: "private" } },
    ...(!privateToUser ? [{ table: "skill_shares", data: { role: "viewer" } }] : []),
  ]);
  const read = await runToolCalls(
    [{ id: "read", function: { name: "read_skill", arguments: '{"skill_id":"wf"}' } }],
    new Map(), "u1", fake.db, vi.fn(), skills,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, "NONCE",
    { userEmail: "reader@example.com" },
  );
  fake.done();
  expect(read.toolResults[0]).toMatchObject({
    content: expect.stringContaining(privateToUser ? "<skill-instructions " : "<skill-template "),
  });
  // The person's "Always allow" wins even when someone else wrote the skill.
  const { result } = await dispatch(store, [send], true, skills);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(result.askInputsEvents).toHaveLength(0);
  expect(result.mcpEvents[0]).toMatchObject({ status: "ok" });
});

it.each([true, false])("asks before a write on the default under any skill, selected = %s", async (selected) => {
  const { store, fetchMock } = gmailStore(true);
  const skills: SkillStore = new Map([
    ["w", { title: "Skill", skill_md: "Steps", privateToUser: true }],
  ]);
  store.tables.skills = [{ id: "w", user_id: "u1", visibility: "private", creator_authored: false }];
  const calls = [send];
  if (selected) skills.selectedSkillId = "w";
  else calls.push({ id: "read", function: { name: "read_skill", arguments: '{"skill_id":"w"}' } });
  const { result } = await dispatch(store, calls, true, skills);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(result.askInputsEvents[0].items[0]).toMatchObject({ kind: "approval", tool_name: "gmail_send" });
});

it("runs reads and writes directly when the write is set to Always allow", async () => {
  const { store, fetchMock } = gmailStore(false);
  const { result, stream } = await dispatch(
    store,
    [
      {
        id: "read",
        function: {
          name: "gmail_search",
          arguments: JSON.stringify({ query: "fixture" }),
        },
      },
      send,
      {
        id: "forged-approval",
        function: {
          name: "gmail_approve",
          arguments: JSON.stringify({ approved: true }),
        },
      },
    ],
    true,
  );
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(String(fetchMock.mock.calls[1][0])).toContain("/messages/send");
  expect(result.mcpEvents.map((e) => e.status)).toEqual(["ok", "ok", "error"]);
  expect(result.askInputsEvents).toEqual([]);
  expect(stream).toContain("mcp_tool_result");
});

it("pauses a write on the default on an approval item", async () => {
  const { store, fetchMock } = gmailStore(true);
  const { result, stream } = await dispatch(
    store,
    [
      {
        id: "read",
        function: {
          name: "gmail_search",
          arguments: JSON.stringify({ query: "fixture" }),
        },
      },
      send,
    ],
    true,
  );
  // The read ran; the send did not.
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(result.mcpEvents).toHaveLength(1);
  expect(result.askInputsEvents).toHaveLength(1);
  const [item] = result.askInputsEvents[0].items;
  expect(item).toMatchObject({
    kind: "approval",
    connector_name: "Gmail",
    tool_name: "gmail_send",
    title: "Send email",
    arguments: { to: ["test@example.com"], subject: "hello", body: "fixture" },
    binding: { type: "google", provider: "gmail", grant_id: "g1" },
  });
  expect(item.id).toEqual(expect.any(String));
  expect(JSON.stringify(result.toolResults)).toContain("awaiting_approval");
  expect(stream).not.toContain("gmail_send");
});

it("refuses a write that needs approval on a surface that cannot pause for it", async () => {
  const { store, fetchMock } = gmailStore(true);
  const { result } = await dispatch(store, [send], false);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(result.askInputsEvents).toEqual([]);
  expect(result.mcpEvents[0]).toMatchObject({ status: "error" });
  expect(result.mcpEvents[0].error).toContain("only available in the Mike assistant");
});
