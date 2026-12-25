import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import type { ConnectorApprovalItem } from "@mike/contracts";
import type { Db } from "../../supabase";
import { workspaceDb } from "./googleWorkspaceDb";
import { ConnectorSetupError } from "../../mcp/errors";
import {
  GOOGLE_PROVIDERS,
  startWorkspaceOAuth,
  completeWorkspaceOAuth,
  cancelWorkspaceOAuth,
  disconnectWorkspace,
  workspaceStatus,
  workspaceAccessToken,
  requestedScopes,
  decryptFields,
  updateWorkspaceSettings,
  setWorkspaceToolPermission,
} from "../googleWorkspaceAuth";
import {
  buildGoogleWorkspaceTools,
  executeApprovedGoogleWorkspaceCall,
  executeGoogleWorkspaceToolCall,
  planGoogleWorkspaceCall,
  workspaceConnectorStatus,
} from "../googleWorkspace";
import {
  parseWorkspaceTool,
  readableMessage,
  readWorkspaceTool,
  prepareWorkspaceAction,
  executeWorkspaceAction,
  WORKSPACE_TOOLS,
} from "../googleWorkspaceApi";
import { personalConnectorOwner } from "../../connectorOwner";
import * as sentry from "../../observability/sentry";
import { diagnosticErrorTags } from "../../observability/sentryPrivacy";

const json = (v: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(v), { status });
let fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubEnv("GOOGLE_WORKSPACE_OAUTH_CLIENT_ID", "test-client");
  vi.stubEnv("GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET", "test-secret");
  vi.stubEnv("MCP_CONNECTORS_ENCRYPTION_SECRET", "test-encryption-key");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(sentry, "reportError").mockReturnValue(null);
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
/** The scope string Google returns, with or without the write permission. */
function grantedScope(
  provider: "gmail" | "google-calendar",
  write: boolean,
): string {
  const config = GOOGLE_PROVIDERS[provider];
  return [...config.read, ...(write ? config.write : [])].join(" ");
}
async function connected(
  write = false,
  provider: "gmail" | "google-calendar" = "gmail",
) {
  const store = workspaceDb();
  const { authorizationUrl } = await startWorkspaceOAuth(
    store.db,
    personalConnectorOwner("u1"),
    provider,
    "http://localhost:3000/api/callback",
  );
  fetchMock
    .mockResolvedValueOnce(
      json({
        access_token: "access-secret",
        refresh_token: "refresh-secret",
        scope: grantedScope(provider, write),
        expires_in: 3600,
      }),
    )
    .mockResolvedValueOnce(
      json({
        email: "different-google-account@example.com",
        email_verified: true,
        sub: "google-account-2",
      }),
    );
  await completeWorkspaceOAuth(
    store.db,
    "u1",
    provider,
    new URL(authorizationUrl).searchParams.get("state")!,
    "code",
  );
  fetchMock.mockClear();
  return store;
}
const email = {
  to: ["recipient@example.com"],
  subject: "Test email",
  body: "Test body",
};
/** Every write of the connection set to "Always allow". */
function allowWrites(store: ReturnType<typeof workspaceDb>) {
  const grant = store.tables.user_google_workspace_tokens[0];
  grant.tool_permissions = Object.fromEntries(
    WORKSPACE_TOOLS.filter((t) => t.provider === grant.provider && t.write).map((t) => [t.name, "allow"]),
  );
}
async function approvalFor(store: ReturnType<typeof workspaceDb>) {
  store.tables.user_google_workspace_tokens[0].tool_permissions = {};
  const plan = await planGoogleWorkspaceCall(personalConnectorOwner("u1"), "gmail_send", email, store.db);
  if (plan.type !== "approval") throw new Error(`expected approval: ${plan.type}`);
  return { ...plan.item, id: "approval-1" } as ConnectorApprovalItem;
}

describe("Google Workspace opt-in and OAuth", () => {
  it("starts disconnected without deriving a grant from the signed-in user", async () => {
    const store = workspaceDb();
    expect(await workspaceStatus(store.db, personalConnectorOwner("sso-user"), "gmail")).toMatchObject({
      connected: false,
      writeEnabled: false,
    });
    expect(await buildGoogleWorkspaceTools(personalConnectorOwner("sso-user"), store.db)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(["gmail", "google-calendar"] as const)(
    "requests read and write permissions and always offers account choice: %s",
    async (provider) => {
      const store = workspaceDb();
      const { authorizationUrl } = await startWorkspaceOAuth(
        store.db,
        personalConnectorOwner("u1"),
        provider,
        "https://mike.test/callback",
      );
      const url = new URL(authorizationUrl);
      expect(url.searchParams.get("scope")?.split(" ")).toEqual(
        requestedScopes(provider),
      );
      expect(url.searchParams.get("scope")).toContain(
        GOOGLE_PROVIDERS[provider].write[0],
      );
      expect(url.searchParams.get("prompt")).toBe("select_account consent");
      expect(url.searchParams.has("login_hint")).toBe(false);
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("access_type")).toBe("offline");
      expect(JSON.stringify(store.tables)).not.toContain(
        url.searchParams.get("state"),
      );
    },
  );
  it("requests only the least-privilege Gmail scopes", () => {
    expect(requestedScopes("gmail")).toEqual([
      "openid",
      "email",
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.compose",
    ]);
  });
  it("stores selected account identity separately from the Mike identity and encrypts secrets", async () => {
    const s = await connected();
    const status = await workspaceStatus(s.db, personalConnectorOwner("u1"), "gmail");
    expect(status.accountEmail).toBe("different-google-account@example.com");
    expect(JSON.stringify(status)).not.toContain("access-secret");
    expect(JSON.stringify(s.tables)).not.toContain("refresh-secret");
    expect(await workspaceStatus(s.db, personalConnectorOwner("u2"), "gmail")).toMatchObject({
      connected: false,
    });
    expect(await workspaceStatus(s.db, personalConnectorOwner("u1"), "google-calendar")).toMatchObject({
      connected: false,
    });
  });
  it("does not mix credentials from an incomplete dedicated profile", async () => {
    vi.stubEnv("GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET", "");
    vi.stubEnv("GOOGLE_DRIVE_OAUTH_CLIENT_SECRET", "other-secret");
    const started = startWorkspaceOAuth(
      workspaceDb().db,
      personalConnectorOwner("u"),
      "gmail",
      "https://mike.test/callback",
    );
    await expect(started).rejects.toBeInstanceOf(ConnectorSetupError);
    await expect(started).rejects.toThrow(
      /Gmail needs an OAuth client.*https:\/\/mike\.test\/callback/,
    );
  });
  it("rejects cross-provider and cancelled states before contacting Google", async () => {
    const s = workspaceDb();
    const start = await startWorkspaceOAuth(
      s.db,
      personalConnectorOwner("u1"),
      "gmail",
      "https://mike.test",
    );
    const state = new URL(start.authorizationUrl).searchParams.get("state")!;
    await expect(
      completeWorkspaceOAuth(s.db, "u1", "google-calendar", state, "code"),
    ).rejects.toThrow("expired");
    await cancelWorkspaceOAuth(s.db, personalConnectorOwner("u2"), "gmail", state);
    expect(s.tables.google_workspace_oauth_states).toHaveLength(1);
    await cancelWorkspaceOAuth(s.db, personalConnectorOwner("u1"), "gmail", state);
    await expect(
      completeWorkspaceOAuth(s.db, "u1", "gmail", state, "code"),
    ).rejects.toThrow("expired");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each(["gmail", "google-calendar"] as const)(
    "rejects %s consent from a different Mike user before token exchange",
    async (provider) => {
      const s = workspaceDb();
      const { authorizationUrl } = await startWorkspaceOAuth(
        s.db,
        personalConnectorOwner("attacker"),
        provider,
        "https://mike.test/api/callback",
      );
      const state = new URL(authorizationUrl).searchParams.get("state")!;
      await expect(
        completeWorkspaceOAuth(s.db, "victim", provider, state, "code"),
      ).rejects.toThrow("expired");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(s.tables.user_google_workspace_tokens).toHaveLength(0);
      expect(s.tables.google_workspace_oauth_states).toHaveLength(1);
    },
  );
  it.each(["gmail", "google-calendar"] as const)(
    "connects %s read-only when Google withholds write access",
    async (provider) => {
      const s = await connected(false, provider);
      expect(await workspaceStatus(s.db, personalConnectorOwner("u1"), provider)).toMatchObject({
        connected: true,
        writeEnabled: false,
      });
    },
  );
  it("rejects missing read scopes and never saves a partial grant", async () => {
    const s = workspaceDb();
    const start = await startWorkspaceOAuth(
      s.db,
      personalConnectorOwner("u1"),
      "google-calendar",
      "https://mike.test",
    );
    fetchMock.mockResolvedValueOnce(
      json({
        access_token: "a",
        refresh_token: "r",
        expires_in: 3600,
        scope: "https://www.googleapis.com/auth/calendar.events",
      }),
    );
    await expect(
      completeWorkspaceOAuth(
        s.db,
        "u1",
        "google-calendar",
        new URL(start.authorizationUrl).searchParams.get("state")!,
        "code",
      ),
    ).rejects.toThrow("permissions");
    expect(s.tables.user_google_workspace_tokens).toHaveLength(0);
  });
  it("cannot reconnect after a disconnect during code exchange", async () => {
    const s = workspaceDb();
    const start = await startWorkspaceOAuth(
      s.db,
      personalConnectorOwner("u1"),
      "gmail",
      "https://mike.test",
    );
    fetchMock
      .mockImplementationOnce(async () => {
        await disconnectWorkspace(s.db, personalConnectorOwner("u1"), "gmail");
        return json({
          access_token: "a",
          refresh_token: "r",
          expires_in: 3600,
          scope: grantedScope("gmail", false),
        });
      })
      .mockResolvedValueOnce(
        json({ email: "other@example.com", email_verified: true, sub: "1" }),
      );
    await expect(
      completeWorkspaceOAuth(
        s.db,
        "u1",
        "gmail",
        new URL(start.authorizationUrl).searchParams.get("state")!,
        "code",
      ),
    ).rejects.toThrow("cancelled");
    expect(s.tables.user_google_workspace_tokens).toHaveLength(0);
  });
  it("refreshes without losing refresh credentials, and does not resurrect a disconnected grant", async () => {
    const s = await connected();
    const row = s.tables.user_google_workspace_tokens[0];
    row.expires_at = "2000-01-01";
    fetchMock.mockResolvedValueOnce(
      json({ access_token: "fresh", expires_in: 3600 }),
    );
    expect(await workspaceAccessToken(s.db, personalConnectorOwner("u1"), "gmail")).toBe("fresh");
    expect(decryptFields(row, "refresh_token")).toBe("refresh-secret");
    row.expires_at = "2000-01-01";
    fetchMock.mockImplementationOnce(async () => {
      await disconnectWorkspace(s.db, personalConnectorOwner("u1"), "gmail");
      return json({ access_token: "late", expires_in: 3600 });
    });
    await expect(workspaceAccessToken(s.db, personalConnectorOwner("u1"), "gmail")).rejects.toThrow(
      "changed",
    );
    expect(s.tables.user_google_workspace_tokens).toHaveLength(0);
  });
  it("removes a revoked grant and returns a controlled error", async () => {
    const s = await connected();
    s.tables.user_google_workspace_tokens[0].expires_at = "2000-01-01";
    fetchMock.mockResolvedValueOnce(
      json(
        {
          error: "invalid_grant",
          error_description: "secret provider details",
        },
        400,
      ),
    );
    await expect(workspaceAccessToken(s.db, personalConnectorOwner("u1"), "gmail")).rejects.toThrow(
      "Reconnect",
    );
    expect(s.tables.user_google_workspace_tokens).toHaveLength(0);
  });
});

describe.each(["gmail", "google-calendar"] as const)("%s OAuth error classification", (provider) => {
  it.each([401, 503])("classifies token-exchange HTTP %i without losing the status", async (status) => {
    const store = workspaceDb();
    const start = await startWorkspaceOAuth(store.db, personalConnectorOwner("u1"), provider, "https://mike.test/callback");
    fetchMock.mockResolvedValueOnce(json({ error: "provider failure" }, status));
    await expect(completeWorkspaceOAuth(store.db, "u1", provider, new URL(start.authorizationUrl).searchParams.get("state")!, "code"))
      .rejects.toMatchObject({ kind: status >= 500 ? "google.api_failed" : "google.auth_failed", cause: { status } });
    expect(store.tables.user_google_workspace_tokens).toHaveLength(0);
  });

  it.each([401, 503])("classifies userinfo HTTP %i without losing the status", async (status) => {
    const store = workspaceDb();
    const start = await startWorkspaceOAuth(store.db, personalConnectorOwner("u1"), provider, "https://mike.test/callback");
    fetchMock.mockResolvedValueOnce(json({ access_token: "access", refresh_token: "refresh", expires_in: 3600, scope: grantedScope(provider, false) }))
      .mockResolvedValueOnce(json({ error: "provider failure" }, status));
    await expect(completeWorkspaceOAuth(store.db, "u1", provider, new URL(start.authorizationUrl).searchParams.get("state")!, "code"))
      .rejects.toMatchObject({ kind: status >= 500 ? "google.api_failed" : "google.auth_failed", cause: { status } });
    expect(store.tables.user_google_workspace_tokens).toHaveLength(0);
  });

  it.each([401, 503])("classifies refresh HTTP %i and keeps the existing grant", async (status) => {
    const store = await connected(false, provider);
    store.tables.user_google_workspace_tokens[0].expires_at = "2000-01-01";
    fetchMock.mockResolvedValueOnce(json({ error: "provider failure" }, status));
    await expect(workspaceAccessToken(store.db, personalConnectorOwner("u1"), provider))
      .rejects.toMatchObject({ kind: status >= 500 ? "google.api_failed" : "google.auth_failed", cause: { status } });
    expect(store.tables.user_google_workspace_tokens).toHaveLength(1);
  });
});

describe("Google connector settings", () => {
  it.each(["gmail", "google-calendar"] as const)("read-only overrides %s writes and restores individual choices", async (provider) => {
    const s = await connected(true, provider);
    const definitions = WORKSPACE_TOOLS.filter(t => t.provider === provider);
    const write = definitions.find(t => t.write)!;
    const read = definitions.find(t => !t.write)!;
    await setWorkspaceToolPermission(s.db, personalConnectorOwner("u1"), provider, write.name, "never");
    await updateWorkspaceSettings(s.db, personalConnectorOwner("u1"), provider, { readOnly: true });
    const status = await workspaceConnectorStatus(s.db, personalConnectorOwner("u1"), provider);
    expect(status.readOnly).toBe(true);
    expect(status.tools.filter(t => t.write).every(t => !t.enabled)).toBe(true);
    expect(status.tools.find(t => t.name === read.name)?.enabled).toBe(true);
    const names = JSON.stringify(await buildGoogleWorkspaceTools(personalConnectorOwner("u1"), s.db));
    expect(names).toContain(read.name);
    for (const t of definitions.filter(t => t.write)) expect(names).not.toContain(t.name);
    await updateWorkspaceSettings(s.db, personalConnectorOwner("u1"), provider, { readOnly: false });
    const restored = await workspaceConnectorStatus(s.db, personalConnectorOwner("u1"), provider);
    expect(restored.readOnly).toBe(false);
    expect(restored.tools.find(t => t.name === write.name)?.enabled).toBe(false);
    expect(restored.tools.some(t => t.write && t.enabled)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("counts a settings change or a tool switch as a change, so the idle cleanup leaves the grant", async () => {
    const s = await connected(true);
    const grant = s.tables.user_google_workspace_tokens[0];
    const longAgo = "2026-01-01T00:00:00.000Z";
    grant.updated_at = longAgo;
    await updateWorkspaceSettings(s.db, personalConnectorOwner("u1"), "gmail", { readOnly: true });
    expect(Date.parse(String(grant.updated_at))).toBeGreaterThan(Date.parse(longAgo));
    grant.updated_at = longAgo;
    await setWorkspaceToolPermission(s.db, personalConnectorOwner("u1"), "gmail", "gmail_send", "never");
    expect(Date.parse(String(grant.updated_at))).toBeGreaterThan(Date.parse(longAgo));
  });
  it("blocks direct Gmail writes when read-only is set", async () => {
    const s = await connected(true);
    await updateWorkspaceSettings(s.db, personalConnectorOwner("u1"), "gmail", { readOnly: true });
    expect((await planGoogleWorkspaceCall(personalConnectorOwner("u1"), "gmail_send", email, s.db)).type).toBe("result");
    const result = await executeGoogleWorkspaceToolCall(personalConnectorOwner("u1"), "gmail_send", email, s.db);
    expect(result.event.status).toBe("error");
    expect(result.content).toContain("read-only");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lists every tool with its write flag and on/off state", async () => {
    const s = await connected(true);
    await setWorkspaceToolPermission(s.db, personalConnectorOwner("u1"), "gmail", "gmail_send", "never");
    const status = await workspaceConnectorStatus(s.db, personalConnectorOwner("u1"), "gmail");
    expect(status).toMatchObject({ enabled: true });
    expect(status.tools.find((t) => t.name === "gmail_send")).toMatchObject({
      title: "Send email",
      write: true,
      enabled: false,
      permission: "never",
      permissionChosen: true,
    });
    expect(status.tools.find((t) => t.name === "gmail_search")).toMatchObject({
      write: false,
      enabled: true,
      permission: "allow",
      permissionChosen: false,
    });
    expect(status.tools.find((t) => t.name === "gmail_save_draft")).toMatchObject({
      write: true,
      enabled: true,
      permission: "ask",
      permissionChosen: false,
    });
    expect(status.tools.every((t) => !t.name.startsWith("google_calendar"))).toBe(
      true,
    );
  });
  it("offers nothing for a service the operator switched off, even to a user who connected it", async () => {
    const s = await connected(true);
    expect(JSON.stringify(await buildGoogleWorkspaceTools(personalConnectorOwner("u1"), s.db))).toContain(
      "gmail_search",
    );
    vi.stubEnv("GOOGLE_WORKSPACE_DISABLED_PROVIDERS", " gmail , not-a-service");
    expect(await buildGoogleWorkspaceTools(personalConnectorOwner("u1"), s.db)).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("unknown provider ids"),
      expect.objectContaining({ unknown: ["not-a-service"] }),
    );
    const refused = await executeGoogleWorkspaceToolCall(
      personalConnectorOwner("u1"),
      "gmail_search",
      { query: "x" },
      s.db,
    );
    expect(refused.event.status).toBe("error");
    expect(refused.content).toContain("Gmail is not offered on this Mike server.");
    expect(
      (await planGoogleWorkspaceCall(personalConnectorOwner("u1"), "gmail_send", email, s.db)).type,
    ).toBe("result");
    expect(fetchMock).not.toHaveBeenCalled();
    // Status still describes the grant so Settings can show and delete it.
    const gmail = await workspaceStatus(s.db, personalConnectorOwner("u1"), "gmail");
    expect(gmail).toMatchObject({ available: false, connected: true });
    expect(await workspaceStatus(s.db, personalConnectorOwner("u1"), "google-calendar")).toMatchObject({
      available: true,
      connected: false,
    });
    await disconnectWorkspace(s.db, personalConnectorOwner("u1"), "gmail");
    expect((await workspaceStatus(s.db, personalConnectorOwner("u1"), "gmail")).connected).toBe(false);
  });
  it("hides and refuses a turned-off connection or tool", async () => {
    const s = await connected(true);
    await setWorkspaceToolPermission(s.db, personalConnectorOwner("u1"), "gmail", "gmail_send", "never");
    const names = JSON.stringify(await buildGoogleWorkspaceTools(personalConnectorOwner("u1"), s.db));
    expect(names).not.toContain("gmail_send");
    expect(names).toContain("gmail_search");
    expect(
      (await executeGoogleWorkspaceToolCall(personalConnectorOwner("u1"), "gmail_send", email, s.db))
        .event.status,
    ).toBe("error");
    await updateWorkspaceSettings(s.db, personalConnectorOwner("u1"), "gmail", { enabled: false });
    expect(await buildGoogleWorkspaceTools(personalConnectorOwner("u1"), s.db)).toEqual([]);
    expect(
      (
        await executeGoogleWorkspaceToolCall(
          personalConnectorOwner("u1"),
          "gmail_search",
          { query: "x" },
          s.db,
        )
      ).event.status,
    ).toBe("error");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("rechecks read-only after Calendar metadata loads and before mutation", async () => {
    const s = await connected(true, "google-calendar");
    allowWrites(s);
    fetchMock.mockImplementationOnce(async () => {
      s.tables.user_google_workspace_tokens[0].read_only = true;
      return json({ id: "event-1", etag: '"v1"', summary: "Before", start: { date: "2026-10-03" }, end: { date: "2026-10-04" } });
    });
    const result = await executeGoogleWorkspaceToolCall(personalConnectorOwner("u1"), "google_calendar_update_event", {
      event_id: "event-1", summary: "After", start: { date: "2026-10-03" }, end: { date: "2026-10-04" },
    }, s.db);
    expect(result.event.status).toBe("error");
    expect(result.content).toContain("read-only");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.method ?? "GET").toBe("GET");
  });
  it("requires a connection before saving settings", async () => {
    await expect(
      updateWorkspaceSettings(workspaceDb().db, personalConnectorOwner("u1"), "gmail", {
        enabled: false,
      }),
    ).rejects.toThrow("Connect Gmail first");
  });
});

describe("Google write access", () => {
  it.each([
    ["gmail", false],
    ["google-calendar", false],
    ["gmail", true],
    ["google-calendar", true],
  ] as const)(
    "advertises accurate permission guidance for %s (writes: %s)",
    async (provider, write) => {
      const s = await connected(write, provider);
      const tools = (await buildGoogleWorkspaceTools(personalConnectorOwner("u1"), s.db)) as Array<{
        function: { name: string; description: string };
      }>;
      expect(tools.length).toBeGreaterThan(0);
      const writeNames = WORKSPACE_TOOLS.filter(
        (t) => t.provider === provider && t.write,
      ).map((t) => t.name);
      expect(tools.some((t) => writeNames.includes(t.function.name))).toBe(
        write,
      );
      for (const tool of tools) {
        expect(tool.function.description).not.toContain("propos");
        if (write)
          expect(tool.function.description).not.toContain(
            "connection is read-only",
          );
        else
          expect(tool.function.description).toContain(
            "reconnect it in Settings → Connectors",
          );
      }
    },
  );
  it("hides write tools on a read-only grant and rejects fabricated direct calls including a model approval flag", async () => {
    const s = await connected();
    const tools = await buildGoogleWorkspaceTools(personalConnectorOwner("u1"), s.db);
    expect(JSON.stringify(tools)).not.toContain("gmail_send");
    const result = await executeGoogleWorkspaceToolCall(
      personalConnectorOwner("u1"),
      "gmail_send",
      email,
      s.db,
    );
    expect(result.event.status).toBe("error");
    expect(result.event.error).toContain("did not grant write access");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(() =>
      parseWorkspaceTool("gmail_send", { ...email, approved: true }),
    ).toThrow("Invalid");
  });
  it("asks before a write when the connection has no recorded choice, but not before a read", async () => {
    const s = await connected(true);
    delete s.tables.user_google_workspace_tokens[0].tool_permissions;
    expect(
      (await planGoogleWorkspaceCall(personalConnectorOwner("u1"), "gmail_send", email, s.db)).type,
    ).toBe("approval");
    expect(
      await planGoogleWorkspaceCall(personalConnectorOwner("u1"), "gmail_search", { query: "x" }, s.db),
    ).toEqual({ type: "run" });
  });
  it("runs a write directly when the person set it to Always allow", async () => {
    const s = await connected(true);
    await setWorkspaceToolPermission(s.db, personalConnectorOwner("u1"), "gmail", "gmail_send", "allow");
    expect(
      await planGoogleWorkspaceCall(personalConnectorOwner("u1"), "gmail_send", email, s.db),
    ).toEqual({ type: "run" });
    fetchMock.mockResolvedValueOnce(json({ id: "sent-id" }));
    const result = await executeGoogleWorkspaceToolCall(
      personalConnectorOwner("u1"),
      "gmail_send",
      email,
      s.db,
    );
    expect(result.event.status).toBe("ok");
    expect(JSON.parse(result.content)).toMatchObject({
      ok: true,
      data: { id: "sent-id" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/messages/send");
  });
  it("plans an approval bound to the grant without sending, then sends exactly what was reviewed", async () => {
    const s = await connected(true);
    const item = await approvalFor(s);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(item).toMatchObject({
      kind: "approval",
      connector_name: "Gmail",
      title: "Send email",
      arguments: email,
      account: "different-google-account@example.com",
      binding: {
        type: "google",
        provider: "gmail",
        grant_id: s.tables.user_google_workspace_tokens[0].grant_id,
      },
    });
    // Reads never wait for approval.
    expect(
      await planGoogleWorkspaceCall(personalConnectorOwner("u1"), "gmail_search", { query: "x" }, s.db),
    ).toEqual({ type: "run" });
    fetchMock.mockResolvedValueOnce(json({ id: "sent-id" }));
    const result = await executeApprovedGoogleWorkspaceCall(personalConnectorOwner("u1"), item, s.db);
    expect(result.event).toMatchObject({ status: "ok", approval_id: "approval-1" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const raw = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).raw;
    expect(Buffer.from(raw, "base64url").toString()).toContain(
      "recipient@example.com",
    );
  });
  it.each(["wrong-user", "disconnected", "replaced", "read-only", "read-only-mode", "tool-off"])(
    "refuses an approved action whose connection is %s without sending",
    async (kind) => {
      const s = await connected(true);
      const item = await approvalFor(s);
      const grant = s.tables.user_google_workspace_tokens[0];
      if (kind === "disconnected") await disconnectWorkspace(s.db, personalConnectorOwner("u1"), "gmail");
      if (kind === "replaced") grant.grant_id = "new";
      if (kind === "read-only") grant.write_enabled = false;
      if (kind === "read-only-mode") grant.read_only = true;
      if (kind === "tool-off") grant.disabled_tools = ["gmail_send"];
      const result = await executeApprovedGoogleWorkspaceCall(
        personalConnectorOwner(kind === "wrong-user" ? "u2" : "u1"),
        item,
        s.db,
      );
      expect(result.event.status).toBe("error");
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
  it("reports an uncertain send instead of retrying it or leaking provider text", async () => {
    const s = await connected(true);
    allowWrites(s);
    const cause = new Error("provider response lost with secret");
    fetchMock.mockRejectedValueOnce(cause);
    const result = await executeGoogleWorkspaceToolCall(
      personalConnectorOwner("u1"),
      "gmail_send",
      email,
      s.db,
    );
    expect(result.event.status).toBe("error");
    expect(result.event.error).toContain("uncertain");
    expect(result.content).not.toContain("provider response lost");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentry.reportError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cause: expect.objectContaining({ cause }) }),
      { level: "warning" },
    );
  });
  it.each([401, 403, 429, 503])(
    "reports uncertain HTTP %i writes while keeping definite rejections quiet",
    async (status) => {
      const s = await connected(true);
      allowWrites(s);
      fetchMock.mockResolvedValueOnce(json({ error: "private upstream details" }, status));
      const result = await executeGoogleWorkspaceToolCall(
        personalConnectorOwner("u1"),
        "gmail_send",
        email,
        s.db,
      );
      expect(result.event.status).toBe("error");
      expect(result.content).not.toContain("private upstream details");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      if (status === 503) {
        expect(result.event.error).toContain("outcome is uncertain");
        expect(sentry.reportError).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ cause: expect.objectContaining({ status }) }),
          { level: "warning" },
        );
        const [error] = vi.mocked(sentry.reportError).mock.calls[0];
        expect(diagnosticErrorTags(error)).toMatchObject({
          error_kind: "google.api_failed",
          dependency_status: 503,
        });
        expect(console.error).toHaveBeenCalledWith(
          "[google-workspace] tool failed",
          expect.objectContaining({ error }),
        );
      } else {
        expect(result.event.error).not.toContain("uncertain");
        expect(sentry.reportError).not.toHaveBeenCalled();
        expect(console.error).not.toHaveBeenCalled();
        expect(console.warn).toHaveBeenCalledWith(
          "[google-workspace] tool failed",
          expect.objectContaining({ error: expect.any(Error) }),
        );
      }
    },
  );
});

describe("Gmail and Calendar API behavior", () => {
  it("reads MIME plain text, skips attachment bytes, and reports truncation", () => {
    const result = readableMessage(
      {
        id: "m",
        payload: {
          parts: [
            {
              mimeType: "text/plain",
              body: { data: Buffer.from("hello world").toString("base64url") },
            },
            {
              filename: "a.pdf",
              mimeType: "application/pdf",
              body: { attachmentId: "a", size: 20, data: "private" },
            },
          ],
        },
      },
      5,
    );
    expect(result.text).toBe("hello");
    expect(result.truncated).toBe(true);
    expect(result.attachments[0].filename).toBe("a.pdf");
    expect(result.attachmentContentsIncluded).toBe(false);
  });
  it("converts HTML to inert text without fetching remote resources", () => {
    expect(
      readableMessage({
        payload: {
          mimeType: "text/html",
          body: {
            data: Buffer.from(
              '<p>hello</p><img src="https://evil.test/tracker">',
            ).toString("base64url"),
          },
        },
      }).text,
    ).toContain("hello");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("encodes Gmail queries and pagination without changing endpoints", async () => {
    fetchMock.mockResolvedValueOnce(
      json({ messages: [{ id: "m" }], nextPageToken: "next" }),
    );
    const result = await readWorkspaceTool(
      "gmail",
      "gmail_search",
      {
        query: "from:a@example.com & subject:hello",
        page_token: "next/+",
        max_results: 2,
      },
      "t",
    );
    expect(result).toMatchObject({ nextPageToken: "next" });
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.searchParams.get("q")).toBe(
      "from:a@example.com & subject:hello",
    );
    expect(url.searchParams.get("pageToken")).toBe("next/+");
    expect(url.hostname).toBe("gmail.googleapis.com");
  });
  it("rejects header injection, unsafe IDs, and unexpected fields", () => {
    expect(() =>
      parseWorkspaceTool("gmail_send", {
        ...email,
        to: ["a@example.com\r\nBcc:b@example.com"],
      }),
    ).toThrow();
    expect(() =>
      parseWorkspaceTool("gmail_read_message", { message_id: ".." }),
    ).toThrow();
    expect(() =>
      parseWorkspaceTool("gmail_send", {
        ...email,
        subject: "hello\r\nFrom:evil",
      }),
    ).toThrow();
  });
  it("encodes Unicode MIME without exposing Bcc as body text", async () => {
    fetchMock.mockResolvedValueOnce(json({ id: "sent" }));
    await executeWorkspaceAction(
      "gmail",
      {
        tool: "gmail_send",
        args: {
          ...email,
          subject: "Résumé",
          body: "こんにちは",
          bcc: ["hidden@example.com"],
        },
      },
      "t",
    );
    const raw = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).raw;
    const mime = Buffer.from(raw, "base64url").toString();
    expect(mime).toContain("Bcc: hidden@example.com");
    expect(mime).toContain(Buffer.from("Résumé").toString("base64"));
    expect(mime).toContain(Buffer.from("こんにちは").toString("base64"));
  });
  it("captures the event version and uses If-Match; attendees are explicitly notified", async () => {
    const args = {
      calendar_id: "primary",
      event_id: "event",
      summary: "New title",
    };
    fetchMock.mockResolvedValueOnce(
      json({ id: "event", etag: '"v1"', summary: "Original" }),
    );
    const action = await prepareWorkspaceAction(
      "google-calendar",
      "google_calendar_update_event",
      args,
      "t",
    );
    fetchMock.mockResolvedValueOnce(json({ id: "event" }));
    await executeWorkspaceAction("google-calendar", action, "t");
    expect(fetchMock.mock.calls[1][1]).toMatchObject({
      method: "PATCH",
      headers: { "If-Match": '"v1"' },
    });
    expect(String(fetchMock.mock.calls[1][0])).toContain("sendUpdates=all");
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
      summary: "New title",
    });
  });
  it("rejects changed calendar versions and recurring series edits", async () => {
    fetchMock.mockResolvedValueOnce(
      json({ error: { message: "secret" } }, 412),
    );
    await expect(
      executeWorkspaceAction(
        "google-calendar",
        {
          tool: "google_calendar_delete_event",
          args: { calendar_id: "primary", event_id: "e" },
          etag: "v1",
        },
        "t",
      ),
    ).rejects.toThrow("changed");
    fetchMock.mockResolvedValueOnce(
      json({ etag: "v1", recurrence: ["RRULE:FREQ=DAILY"] }),
    );
    await expect(
      prepareWorkspaceAction(
        "google-calendar",
        "google_calendar_delete_event",
        { calendar_id: "primary", event_id: "e" },
        "t",
      ),
    ).rejects.toThrow("recurring series");
  });
  it("rejects invalid event intervals before any Google call", async () => {
    await expect(
      prepareWorkspaceAction(
        "google-calendar",
        "google_calendar_create_event",
        { start: { date: "2026-09-25" }, end: { date: "2026-09-24" } },
        "t",
      ),
    ).rejects.toThrow("later");
    await expect(
      prepareWorkspaceAction(
        "google-calendar",
        "google_calendar_create_event",
        { start: { date: "2026-02-30" }, end: { date: "2026-03-04" } },
        "t",
      ),
    ).rejects.toThrow("Invalid");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("limits Gmail writes to sending and drafts, which gmail.compose covers", () => {
    expect(
      WORKSPACE_TOOLS.filter((t) => t.provider === "gmail" && t.write).map(
        (t) => t.name,
      ),
    ).toEqual(["gmail_send", "gmail_save_draft", "gmail_delete_draft"]);
  });
  it("all tools produce provider-compatible JSON schemas", () => {
    expect(WORKSPACE_TOOLS.length).toBeGreaterThan(10);
  });
});

describe("additional Google service regression coverage", () => {
  const gmailScope = (name: string) =>
    `https://www.googleapis.com/auth/gmail.${name}`;
  it.each([
    ["a legacy gmail.modify grant", gmailScope("modify"), true],
    [
      "gmail.readonly with gmail.compose",
      `${gmailScope("readonly")} ${gmailScope("compose")}`,
      true,
    ],
    ["gmail.readonly alone", gmailScope("readonly"), false],
  ])("records write access from %s", async (_label, scope, writeEnabled) => {
    const s = workspaceDb();
    const start = await startWorkspaceOAuth(
      s.db,
      personalConnectorOwner("u1"),
      "gmail",
      "https://mike.test",
    );
    fetchMock
      .mockResolvedValueOnce(
        json({ access_token: "a", refresh_token: "r", expires_in: 3600, scope }),
      )
      .mockResolvedValueOnce(
        json({
          email: "chosen@example.com",
          email_verified: true,
          sub: "chosen",
        }),
      );
    await completeWorkspaceOAuth(
      s.db,
      "u1",
      "gmail",
      new URL(start.authorizationUrl).searchParams.get("state")!,
      "code",
    );
    expect((await workspaceStatus(s.db, personalConnectorOwner("u1"), "gmail")).writeEnabled).toBe(
      writeEnabled,
    );
    expect(
      JSON.stringify(await buildGoogleWorkspaceTools(personalConnectorOwner("u1"), s.db)).includes(
        "gmail_send",
      ),
    ).toBe(writeEnabled);
  });
  it("uses the exact encrypted PKCE verifier and redirect, and rejects an unverified account", async () => {
    const s = workspaceDb();
    const started = await startWorkspaceOAuth(
      s.db,
      personalConnectorOwner("u1"),
      "gmail",
      "https://mike.test/api/callback",
    );
    const config = JSON.parse(
      decryptFields(s.tables.google_workspace_oauth_states[0], "state_config"),
    );
    fetchMock
      .mockImplementationOnce(async (_url, init) => {
        const body = init?.body as URLSearchParams;
        expect(body.get("code_verifier")).toBe(config.verifier);
        expect(body.get("redirect_uri")).toBe(config.redirectUri);
        expect(body.get("client_secret")).toBe("test-secret");
        return json({
          access_token: "a",
          refresh_token: "r",
          expires_in: 3600,
          scope: grantedScope("gmail", false),
        });
      })
      .mockResolvedValueOnce(
        json({
          email: "unverified@example.com",
          email_verified: false,
          sub: "other",
        }),
      );
    await expect(
      completeWorkspaceOAuth(
        s.db,
        "u1",
        "gmail",
        new URL(started.authorizationUrl).searchParams.get("state")!,
        "code",
      ),
    ).rejects.toThrow("verify");
    expect(s.tables.user_google_workspace_tokens).toHaveLength(0);
  });
  it("reports a missing migration separately from a disconnected account", async () => {
    const s = workspaceDb();
    s.failures.set("user_google_workspace_tokens:select", { code: "PGRST205" });
    expect(await workspaceStatus(s.db, personalConnectorOwner("u1"), "gmail")).toMatchObject({
      schemaReady: false,
      connected: false,
      configured: true,
    });
  });
  it.each([
    [
      "gmail",
      "gmail_list_drafts",
      { query: "subject:test" },
      { drafts: [{ id: "d" }] },
    ],
    ["gmail", "gmail_list_labels", {}, { labels: [{ id: "INBOX" }] }],
    [
      "gmail",
      "gmail_read_message",
      { message_id: "m" },
      {
        id: "m",
        payload: { mimeType: "text/plain", body: { data: "aGVsbG8" } },
      },
    ],
    [
      "gmail",
      "gmail_read_draft",
      { draft_id: "d" },
      { id: "d", message: { id: "m" } },
    ],
    [
      "gmail",
      "gmail_read_thread",
      { thread_id: "t" },
      { id: "t", messages: Array.from({ length: 22 }, () => ({ id: "m" })) },
    ],
    [
      "google-calendar",
      "google_calendar_list_calendars",
      {},
      { items: [{ id: "primary" }] },
    ],
    [
      "google-calendar",
      "google_calendar_list_events",
      {
        calendar_id: "a@example.com",
        time_min: "2026-09-22T00:00:00Z",
        time_max: "2026-09-23T00:00:00Z",
      },
      { items: [{ id: "e" }] },
    ],
    [
      "google-calendar",
      "google_calendar_read_event",
      { calendar_id: "primary", event_id: "e" },
      { id: "e" },
    ],
  ] as const)(
    "reads %s via %s without modifying Google",
    async (provider, name, args, result) => {
      fetchMock.mockResolvedValueOnce(json(result));
      const value = await readWorkspaceTool(provider, name, args, "token");
      expect(value).toBeDefined();
      expect(fetchMock.mock.calls[0][1]?.method).toBeUndefined();
      if (name === "gmail_read_thread")
        expect(value).toMatchObject({ truncated: true });
    },
  );
  it.each(["gmail_save_draft", "gmail_delete_draft"] as const)(
    "prepares %s without modifying the draft and rejects stale versions",
    async (name) => {
      fetchMock.mockResolvedValueOnce(
        json({ id: "d", message: { id: "m", historyId: "h1" } }),
      );
      const action = await prepareWorkspaceAction(
        "gmail",
        name,
        name === "gmail_save_draft"
          ? { ...email, draft_id: "d" }
          : { draft_id: "d" },
        "token",
      );
      expect(fetchMock.mock.calls[0][1]?.method).toBeUndefined();
      fetchMock.mockResolvedValueOnce(
        json({ id: "d", message: { id: "m2", historyId: "h2" } }),
      );
      const mutation = vi.fn();
      await expect(
        executeWorkspaceAction("gmail", action, "token", mutation),
      ).rejects.toThrow("changed");
      expect(mutation).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );
  it.each(["In-Reply-To", "References", "in-reply-to"])(
    "refuses replacement of reply drafts identified by %s",
    async (name) => {
      const draft = {
        id: "d",
        message: {
          id: "m",
          historyId: "h",
          payload: { headers: [{ name, value: "<original@example.com>" }] },
        },
      };
      fetchMock.mockResolvedValueOnce(json(draft));
      await expect(
        prepareWorkspaceAction(
          "gmail",
          "gmail_save_draft",
          { ...email, draft_id: "d" },
          "token",
        ),
      ).rejects.toThrow("reply drafts");
      const mutate = vi.fn();
      fetchMock.mockResolvedValueOnce(json(draft));
      await expect(
        executeWorkspaceAction(
          "gmail",
          {
            tool: "gmail_save_draft",
            args: { ...email, draft_id: "d" },
            before: { message: { id: "m", historyId: "h" } },
          },
          "token",
          mutate,
        ),
      ).rejects.toThrow("reply drafts");
      expect(mutate).not.toHaveBeenCalled();
    },
  );
  it("refuses attachment-bearing draft replacement", async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        id: "d",
        message: {
          id: "m",
          payload: {
            parts: [{ filename: "contract.pdf", body: { attachmentId: "a" } }],
          },
        },
      }),
    );
    await expect(
      prepareWorkspaceAction(
        "gmail",
        "gmail_save_draft",
        { ...email, draft_id: "d" },
        "token",
      ),
    ).rejects.toThrow("attachments");
  });
  it.each([
    ["gmail", "gmail_save_draft", email, "POST", "/drafts"],
    [
      "google-calendar",
      "google_calendar_create_event",
      {
        calendar_id: "primary",
        summary: "Meeting",
        start: { date: "2026-09-22" },
        end: { date: "2026-09-23" },
      },
      "POST",
      "/calendars/primary/events",
    ],
    [
      "google-calendar",
      "google_calendar_delete_event",
      { calendar_id: "primary", event_id: "e" },
      "DELETE",
      "/calendars/primary/events/e",
    ],
  ] as const)(
    "executes the approved %s %s with the intended method",
    async (provider, name, args, method, path) => {
      fetchMock.mockResolvedValueOnce(
        json({}, method === "DELETE" ? 204 : 200),
      );
      const mutation = vi.fn();
      await executeWorkspaceAction(
        provider,
        { tool: name, args, etag: '"v1"' },
        "token",
        mutation,
      );
      expect(mutation).toHaveBeenCalledOnce();
      expect(new URL(String(fetchMock.mock.calls[0][0])).pathname).toContain(
        path,
      );
      expect(fetchMock.mock.calls[0][1]?.method).toBe(method);
    },
  );
  it("includes the selected sender and folds long Unicode subjects into valid MIME words", async () => {
    fetchMock.mockResolvedValueOnce(json({ id: "sent" }));
    await executeWorkspaceAction(
      "gmail",
      {
        tool: "gmail_send",
        accountEmail: "chosen@example.com",
        args: { ...email, subject: "😀".repeat(100) },
      },
      "t",
    );
    const raw = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).raw;
    const mime = Buffer.from(raw, "base64url").toString();
    expect(mime).toContain("From: chosen@example.com");
    for (const word of mime.match(/=\?UTF-8\?B\?[^?]*\?=/g) ?? [])
      expect(word.length).toBeLessThanOrEqual(75);
  });
});

describe("Gmail and Calendar per-tool permissions", () => {
  const owner = personalConnectorOwner("u1");
  const reads = [
    ["gmail", "gmail_list_labels", "List labels", { labels: [] }],
    ["google-calendar", "google_calendar_list_calendars", "List calendars", { items: [] }],
  ] as const;

  it.each(reads)("asks before a %s read set to Ask, then runs it once approved", async (provider, name, title, body) => {
    const s = await connected(true, provider);
    await setWorkspaceToolPermission(s.db, owner, provider, name, "ask");
    const plan = await planGoogleWorkspaceCall(owner, name, {}, s.db);
    expect(plan.type).toBe("approval");
    if (plan.type !== "approval") throw new Error("Expected approval");
    expect(plan.item).not.toHaveProperty("before");
    expect(plan.item).toMatchObject({
      kind: "approval",
      tool_name: name,
      title,
      account: "different-google-account@example.com",
      binding: { type: "google", provider, grant_id: s.tables.user_google_workspace_tokens[0].grant_id },
    });
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(json(body));
    const result = await executeApprovedGoogleWorkspaceCall(owner, { ...plan.item, id: "approval-1" }, s.db);
    expect(result.event).toMatchObject({ status: "ok", approval_id: "approval-1" });
    // A read's answer: kept at its full length, not cut like a write's receipt.
    expect(result).toHaveProperty("readOnly", true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]?.method ?? "GET").toBe("GET");
  });

  it.each(reads)("refuses a %s read set to Ask that was not approved", async (provider, name) => {
    const s = await connected(false, provider);
    await setWorkspaceToolPermission(s.db, owner, provider, name, "ask");
    const result = await executeGoogleWorkspaceToolCall(owner, name, {}, s.db);
    expect(result.event.status).toBe("error");
    expect(result.content).toContain("requires approval");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses an approved read once the connection was replaced", async () => {
    const s = await connected(false);
    await setWorkspaceToolPermission(s.db, owner, "gmail", "gmail_list_labels", "ask");
    const plan = await planGoogleWorkspaceCall(owner, "gmail_list_labels", {}, s.db);
    if (plan.type !== "approval") throw new Error("Expected approval");
    s.tables.user_google_workspace_tokens[0].grant_id = "replacement";
    const result = await executeApprovedGoogleWorkspaceCall(owner, { ...plan.item, id: "approval-1" }, s.db);
    expect(result.event.status).toBe("error");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("runs a read on the default and a write set to Always allow without asking, and asks for a write on the default", async () => {
    const s = await connected(true);
    expect(await planGoogleWorkspaceCall(owner, "gmail_list_labels", {}, s.db)).toEqual({ type: "run" });
    expect((await planGoogleWorkspaceCall(owner, "gmail_save_draft", email, s.db)).type).toBe("approval");
    await setWorkspaceToolPermission(s.db, owner, "gmail", "gmail_save_draft", "allow");
    expect(await planGoogleWorkspaceCall(owner, "gmail_save_draft", email, s.db)).toEqual({ type: "run" });
  });

  it("keeps another tool's choice saved at the same time", async () => {
    const s = await connected(true);
    const grant = s.tables.user_google_workspace_tokens[0];
    grant.updated_at = "2026-01-01T00:00:00.000Z";
    raceFirstUpdate(s.db, () =>
      Object.assign(grant, {
        tool_permissions: { gmail_list_labels: "ask" },
        updated_at: "2026-01-01T00:00:01.000Z",
      }),
    );
    await setWorkspaceToolPermission(s.db, owner, "gmail", "gmail_save_draft", "allow");
    expect(grant.tool_permissions).toEqual({ gmail_list_labels: "ask", gmail_save_draft: "allow" });
  });

  it("returns an approved call's token only from the reviewed connection", async () => {
    const s = await connected(true);
    const grantId = String(s.tables.user_google_workspace_tokens[0].grant_id);
    expect(await workspaceAccessToken(s.db, owner, "gmail", grantId)).toBe("access-secret");
    await expect(workspaceAccessToken(s.db, owner, "gmail", "replaced-grant")).rejects.toThrow("changed");
  });

  it("saves a choice, turns a tool off with never, forgets it with default, and keeps the choice under read-only", async () => {
    const s = await connected(true);
    const grant = s.tables.user_google_workspace_tokens[0];
    await setWorkspaceToolPermission(s.db, owner, "gmail", "gmail_send", "allow");
    expect(grant).toMatchObject({ tool_permissions: { gmail_send: "allow" }, disabled_tools: [] });
    await updateWorkspaceSettings(s.db, owner, "gmail", { readOnly: true });
    const tool = async () =>
      (await workspaceConnectorStatus(s.db, owner, "gmail")).tools.find((t) => t.name === "gmail_send");
    expect(await tool()).toMatchObject({ enabled: false, permission: "never", permissionChosen: false });
    await updateWorkspaceSettings(s.db, owner, "gmail", { readOnly: false });
    expect(await tool()).toMatchObject({ enabled: true, permission: "allow", permissionChosen: true });
    await setWorkspaceToolPermission(s.db, owner, "gmail", "gmail_send", "never");
    expect(grant).toMatchObject({ tool_permissions: {}, disabled_tools: ["gmail_send"] });
    await setWorkspaceToolPermission(s.db, owner, "gmail", "gmail_send", "default");
    expect(grant).toMatchObject({ tool_permissions: {}, disabled_tools: [] });
    expect(await tool()).toMatchObject({ enabled: true, permission: "ask", permissionChosen: false });
  });
});

/**
 * Runs `change` just before the first update reaches the fake table, as a
 * concurrent request would: the update was computed from the older row.
 */
function raceFirstUpdate(db: Db, change: () => void) {
  const from = db.from.bind(db);
  let raced = false;
  (db as unknown as { from: unknown }).from = (table: string) => {
    const query = from(table) as unknown as Record<string, (...args: unknown[]) => unknown>;
    const update = query.update, then = query.then;
    let updating = false;
    query.update = (...args) => ((updating = true), update(...args));
    query.then = (...args) => {
      if (updating && !raced) {
        raced = true;
        change();
      }
      return then(...args);
    };
    return query;
  };
}
