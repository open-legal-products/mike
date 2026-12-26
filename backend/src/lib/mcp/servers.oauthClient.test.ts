import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { applyChange, loadConnectorMock } = vi.hoisted(() => ({
    applyChange: vi.fn(async (..._args: unknown[]) => undefined),
    loadConnectorMock: vi.fn(),
}));

vi.mock("./oauth", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./oauth")>()),
    applyMcpOAuthClientChange: applyChange,
}));

vi.mock("./client", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./client")>()),
    loadConnector: (...args: unknown[]) => loadConnectorMock(...args),
    // No DNS in a unit test: the URL's own checks are tested in client.ts.
    validateRemoteMcpUrl: async (url: string) => new URL(url).toString(),
}));

import { ConnectorInputError } from "./errors";
import { createUserMcpConnector, updateUserMcpConnector } from "./servers";
import type { ConnectorRow, Db } from "./types";

const connector: ConnectorRow = {
    id: "c1",
    user_id: "u1",
    name: "Case knowledge",
    transport: "streamable_http",
    server_url: "https://mcp.example.com/mcp",
    auth_type: "oauth",
    enabled: true,
    tool_policy: {},
    encrypted_auth_config: null,
    auth_config_iv: null,
    auth_config_tag: null,
    oauth_client_id: "mike",
    encrypted_oauth_client_secret: "sealed",
    oauth_client_secret_iv: "iv",
    oauth_client_secret_tag: "tag",
    created_at: "2026-12-23T00:00:00Z",
    updated_at: "2026-12-23T00:00:00Z",
};

/** Records the connector update; the summary read afterwards finds nothing. */
function recordingDb() {
    const updates: Array<Record<string, unknown>> = [];
    const chain: Record<string, unknown> = {};
    for (const method of ["eq", "select", "order", "in"]) chain[method] = () => chain;
    chain.single = async () => ({ data: connector, error: null });
    chain.maybeSingle = async () => ({ data: null, error: null });
    chain.then = (resolve: (value: unknown) => void) => resolve({ data: [], error: null });
    const db = {
        from: () => ({
            update(patch: Record<string, unknown>) {
                updates.push(patch);
                return chain;
            },
            select: () => chain,
        }),
    } as unknown as Db;
    return { db, updates };
}

beforeEach(() => {
    vi.stubEnv("MCP_CONNECTORS_ENCRYPTION_SECRET", "test-secret-for-entered-clients");
    loadConnectorMock.mockResolvedValue(connector);
    applyChange.mockClear();
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("updateUserMcpConnector with an entered OAuth client", () => {
    it("drops the previous client's secret when the client changes", async () => {
        const { db, updates } = recordingDb();
        await updateUserMcpConnector("u1", "c1", { oauthClientId: " other " }, db);
        expect(updates[0]).toMatchObject({
            oauth_client_id: "other",
            encrypted_oauth_client_secret: null,
            oauth_client_secret_iv: null,
            oauth_client_secret_tag: null,
        });
        expect(applyChange).toHaveBeenCalledWith(db, "c1", {
            clientChanged: true,
            clientId: "other",
            clientSecret: null,
        });
    });

    it("signs out before saving new settings, so a failed sign-out saves nothing", async () => {
        const { db, updates } = recordingDb();
        applyChange.mockRejectedValueOnce(new Error("delete failed"));
        await expect(
            updateUserMcpConnector("u1", "c1", { oauthScopes: "openid" }, db),
        ).rejects.toThrow("delete failed");
        expect(updates).toHaveLength(0);
    });

    it("sweeps the sign-in before and after saving a change that signs out", async () => {
        const { db, updates } = recordingDb();
        const order: string[] = [];
        applyChange.mockImplementation(async (...args: unknown[]) => {
            const options = args[3] as { pendingStates?: boolean } | undefined;
            order.push(`sweep after ${updates.length} saves${options?.pendingStates === false ? ", tokens only" : ""}`);
        });
        await updateUserMcpConnector("u1", "c1", { oauthScopes: "openid" }, db);
        // The second sweep keeps pending sign-ins: they may be for the new
        // settings, and one for the old settings is refused at its callback.
        expect(order).toEqual(["sweep after 0 saves", "sweep after 1 saves, tokens only"]);
        applyChange.mockImplementation(async () => undefined);
    });

    it("keeps the client and its sign-in when only the secret changes", async () => {
        const { db, updates } = recordingDb();
        await updateUserMcpConnector("u1", "c1", { oauthClientSecret: "n3w" }, db);
        expect(updates[0].oauth_client_id).toBe("mike");
        expect(updates[0].encrypted_oauth_client_secret).toEqual(expect.any(String));
        expect(updates[0].encrypted_oauth_client_secret).not.toBe("sealed");
        expect(applyChange).toHaveBeenCalledWith(
            db,
            "c1",
            { clientChanged: false, clientId: "mike", clientSecret: "n3w" },
            { pendingStates: false },
        );
    });

    it("leaves the client alone when the update does not name it", async () => {
        const { db, updates } = recordingDb();
        await updateUserMcpConnector("u1", "c1", { name: "Renamed" }, db);
        expect(updates[0]).not.toHaveProperty("oauth_client_id");
        expect(applyChange).not.toHaveBeenCalled();
    });

    it("refuses a new connector's secret without a client ID as the person's to fix", async () => {
        const { db } = recordingDb();
        const created = createUserMcpConnector(
            { userId: "u1", orgId: null },
            { name: "Case knowledge", serverUrl: "https://mcp.example.com/mcp", oauthClientSecret: "s3cret" },
            db,
        );
        await expect(created).rejects.toBeInstanceOf(ConnectorInputError);
        await expect(created).rejects.toThrow("An OAuth client secret needs its client ID.");
    });

    it("refuses a secret without a client ID and a value with whitespace, as the person's to fix", async () => {
        const { db, updates } = recordingDb();
        const noId = updateUserMcpConnector("u1", "c1", { oauthClientId: "", oauthClientSecret: "s3cret" }, db);
        await expect(noId).rejects.toBeInstanceOf(ConnectorInputError);
        await expect(noId).rejects.toThrow("An OAuth client secret needs its client ID.");
        await expect(
            updateUserMcpConnector("u1", "c1", { oauthClientId: "two words" }, db),
        ).rejects.toThrow("The OAuth client ID is not valid.");
        expect(updates).toHaveLength(0);
    });

    it("signs out but keeps the client and its secret when only the scopes change", async () => {
        const { db, updates } = recordingDb();
        await updateUserMcpConnector("u1", "c1", { oauthScopes: " openid,  lt.mcp3 openid " }, db);
        expect(updates[0]).toMatchObject({ oauth_client_id: "mike", oauth_scopes: "openid lt.mcp3" });
        expect(updates[0]).not.toHaveProperty("encrypted_oauth_client_secret");
        expect(applyChange).toHaveBeenCalledWith(db, "c1", {
            clientChanged: true,
            clientId: "mike",
            clientSecret: undefined,
        });
    });

    it("keeps the sign-in when the scopes are saved unchanged, and clears them with an empty value", async () => {
        loadConnectorMock.mockResolvedValue({ ...connector, oauth_scopes: "openid lt.mcp3" });
        const same = recordingDb();
        await updateUserMcpConnector("u1", "c1", { oauthScopes: "openid lt.mcp3" }, same.db);
        expect(same.updates[0]).not.toHaveProperty("oauth_scopes");
        expect(applyChange).toHaveBeenLastCalledWith(same.db, "c1", expect.objectContaining({ clientChanged: false }), { pendingStates: false });

        const cleared = recordingDb();
        await updateUserMcpConnector("u1", "c1", { oauthScopes: "" }, cleared.db);
        expect(cleared.updates[0]).toMatchObject({ oauth_scopes: null });
        expect(applyChange).toHaveBeenLastCalledWith(cleared.db, "c1", expect.objectContaining({ clientChanged: true }), { pendingStates: false });
    });

    it("refuses a scope with a quote or a backslash", async () => {
        const { db, updates } = recordingDb();
        await expect(
            updateUserMcpConnector("u1", "c1", { oauthScopes: 'openid "lt"' }, db),
        ).rejects.toThrow("The OAuth scopes are not valid.");
        expect(updates).toHaveLength(0);
    });

    it("sends neither the sign-in nor the client secret to another server", async () => {
        const { db, updates } = recordingDb();
        await updateUserMcpConnector("u1", "c1", { serverUrl: "https://other.example.org/mcp" }, db);
        expect(updates[0]).toMatchObject({
            encrypted_oauth_client_secret: null,
            oauth_client_secret_iv: null,
            oauth_client_secret_tag: null,
        });
        expect(updates[0]).not.toHaveProperty("oauth_client_id");
        expect(applyChange).toHaveBeenCalledWith(db, "c1", { clientChanged: true, clientId: null, clientSecret: null });

        // Another path on the same server keeps both.
        applyChange.mockClear();
        const same = recordingDb();
        await updateUserMcpConnector("u1", "c1", { serverUrl: "https://mcp.example.com/mcp/v2" }, same.db);
        expect(same.updates[0]).not.toHaveProperty("encrypted_oauth_client_secret");
        expect(applyChange).not.toHaveBeenCalled();
    });
});
