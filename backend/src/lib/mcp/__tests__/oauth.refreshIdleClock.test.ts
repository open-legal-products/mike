import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Only egress is replaced: the token endpoint answers with a new token.
const { guardedFetchMock } = vi.hoisted(() => ({ guardedFetchMock: vi.fn() }));
vi.mock("../client", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../client")>();
    return {
        ...actual,
        guardedFetch: (input: unknown, init?: unknown) => guardedFetchMock(input, init),
    };
});

import { decryptString, encryptString } from "../client";
import { DbMcpOAuthProvider, McpOAuthRequiredError, refreshOAuthAccessToken } from "../oauth";
import type { ConnectorRow } from "../types";
import type { OAuthTokenRow } from "../types";
import { makeFakeOAuthDb } from "./fakeOAuthDb";

const CONNECTOR_ID = "11111111-1111-1111-1111-111111111111";
const LAST_CHANGED = "2026-01-01T00:00:00.000Z";

beforeEach(() => vi.stubEnv("MCP_CONNECTORS_ENCRYPTION_SECRET", "test-only-refresh-secret"));
afterEach(() => {
    vi.unstubAllEnvs();
    guardedFetchMock.mockReset();
});

describe("refreshing an MCP connector's OAuth token", () => {
    // The background job refreshes tokens with nobody using the connector.
    // The idle cleanup (lib/storedCredentials.ts) reads the connector's
    // updated_at as its owner's last change, so a refresh must not write it.
    it("stores the new token without counting as a change to the connector", async () => {
        const refresh = encryptString("stored-refresh-token");
        const { db, tables } = makeFakeOAuthDb({
            user_mcp_connectors: [
                { id: CONNECTOR_ID, auth_type: "oauth", updated_at: LAST_CHANGED, last_used_at: LAST_CHANGED },
            ],
            user_mcp_oauth_tokens: [
                {
                    connector_id: CONNECTOR_ID,
                    client_id: "client",
                    token_endpoint: "https://as.example.test/token",
                    encrypted_refresh_token: refresh.encrypted,
                    refresh_token_iv: refresh.iv,
                    refresh_token_tag: refresh.tag,
                    updated_at: LAST_CHANGED,
                },
            ],
        });
        guardedFetchMock.mockResolvedValue(
            new Response(JSON.stringify({ access_token: "new-access-token", expires_in: 3600 }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            }),
        );

        const updated = await refreshOAuthAccessToken(
            tables.user_mcp_oauth_tokens[0] as unknown as OAuthTokenRow,
            db,
        );

        expect(
            decryptString(updated.encrypted_access_token, updated.access_token_iv, updated.access_token_tag),
        ).toBe("new-access-token");
        expect(tables.user_mcp_connectors[0]).toMatchObject({
            auth_type: "oauth",
            updated_at: LAST_CHANGED,
            last_used_at: LAST_CHANGED,
        });
    });

    function grantRow(grantId: string) {
        const refresh = encryptString("stored-refresh-token");
        return {
            connector_id: CONNECTOR_ID,
            grant_id: grantId,
            client_id: "client",
            token_endpoint: "https://as.example.test/token",
            encrypted_refresh_token: refresh.encrypted,
            refresh_token_iv: refresh.iv,
            refresh_token_tag: refresh.tag,
            updated_at: LAST_CHANGED,
        };
    }

    it.each([
        ["signed the connector out", () => []],
        ["was followed by a new sign-in", () => [grantRow("grant-new")]],
    ])(
        "does not store a refresh that was in flight when a settings change %s",
        async (_name, afterChange) => {
            const { db, tables } = makeFakeOAuthDb({
                user_mcp_connectors: [{ id: CONNECTOR_ID, auth_type: "oauth", updated_at: LAST_CHANGED }],
                user_mcp_oauth_tokens: [grantRow("grant-old")],
            });
            const refreshing = tables.user_mcp_oauth_tokens[0] as unknown as OAuthTokenRow;
            guardedFetchMock.mockImplementation(async () => {
                // The settings change sweeps the sign-in while the token
                // endpoint answers.
                tables.user_mcp_oauth_tokens = afterChange();
                return new Response(JSON.stringify({ access_token: "old-settings-token", expires_in: 3600 }), {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                });
            });

            await expect(refreshOAuthAccessToken(refreshing, db)).rejects.toBeInstanceOf(McpOAuthRequiredError);
            expect(tables.user_mcp_oauth_tokens.map((row) => row.grant_id)).toEqual(
                afterChange().map((row) => row.grant_id),
            );
            expect(tables.user_mcp_oauth_tokens.some((row) => row.encrypted_access_token)).toBe(false);
        },
    );

    function replaceSecret(row: Record<string, unknown>, secret: string) {
        const sealed = encryptString(secret);
        Object.assign(row, {
            encrypted_client_secret: sealed.encrypted,
            client_secret_iv: sealed.iv,
            client_secret_tag: sealed.tag,
        });
    }

    const storedSecret = (row: Record<string, unknown>) =>
        decryptString(
            row.encrypted_client_secret as string,
            row.client_secret_iv as string,
            row.client_secret_tag as string,
        );

    it("keeps a client secret replaced while a background refresh was in flight", async () => {
        const { db, tables } = makeFakeOAuthDb({
            user_mcp_connectors: [{ id: CONNECTOR_ID, auth_type: "oauth", updated_at: LAST_CHANGED }],
            user_mcp_oauth_tokens: [grantRow("grant-1")],
        });
        replaceSecret(tables.user_mcp_oauth_tokens[0], "old-secret");
        const refreshing = { ...tables.user_mcp_oauth_tokens[0] } as unknown as OAuthTokenRow;
        guardedFetchMock.mockImplementation(async () => {
            replaceSecret(tables.user_mcp_oauth_tokens[0], "new-secret");
            return new Response(JSON.stringify({ access_token: "refreshed", expires_in: 3600 }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            });
        });

        await refreshOAuthAccessToken(refreshing, db);
        expect(storedSecret(tables.user_mcp_oauth_tokens[0])).toBe("new-secret");
    });

    function sdkConnector() {
        return {
            id: CONNECTOR_ID,
            user_id: "user-1",
            server_url: "https://mcp.example.com/mcp",
            oauth_client_id: "client",
        } as unknown as ConnectorRow;
    }

    function signedInGrant(grantId: string, accessToken: string) {
        const access = encryptString(accessToken);
        return {
            ...grantRow(grantId),
            encrypted_access_token: access.encrypted,
            access_token_iv: access.iv,
            access_token_tag: access.tag,
        };
    }

    it("stores an SDK refresh over the grant it refreshed, keeping a secret replaced meanwhile", async () => {
        const connector = sdkConnector();
        const { db, tables } = makeFakeOAuthDb({
            user_mcp_connectors: [connector as unknown as Record<string, unknown>],
            user_mcp_oauth_tokens: [signedInGrant("grant-1", "current")],
        });
        const provider = new DbMcpOAuthProvider(db, connector, "user-1", "use", "https://app.test/callback");
        await provider.tokens();
        // The secret is replaced while the token endpoint answers.
        replaceSecret(tables.user_mcp_oauth_tokens[0], "new-secret");
        await provider.saveClientInformation({ client_id: "client", client_secret: "old-secret" });
        await provider.saveTokens({ access_token: "refreshed", token_type: "Bearer" });
        expect(storedSecret(tables.user_mcp_oauth_tokens[0])).toBe("new-secret");
        expect(tables.user_mcp_oauth_tokens[0].grant_id).toBe("grant-1");
    });

    it.each([
        ["signed the connector out", () => []],
        ["was followed by a new sign-in", () => [signedInGrant("grant-2", "new-sign-in")]],
    ])("does not store an SDK refresh when a settings change %s during it", async (_name, afterChange) => {
        const connector = sdkConnector();
        const { db, tables } = makeFakeOAuthDb({
            user_mcp_connectors: [connector as unknown as Record<string, unknown>],
            user_mcp_oauth_tokens: [signedInGrant("grant-1", "current")],
        });
        const provider = new DbMcpOAuthProvider(db, connector, "user-1", "use", "https://app.test/callback");
        await provider.tokens();
        tables.user_mcp_oauth_tokens = afterChange();
        // The SDK binds the client before saving the answer.
        await provider.saveClientInformation({ client_id: "client" });
        await expect(
            provider.saveTokens({ access_token: "stale", token_type: "Bearer" }),
        ).rejects.toBeInstanceOf(McpOAuthRequiredError);
        expect(
            tables.user_mcp_oauth_tokens.map((row) =>
                decryptString(
                    row.encrypted_access_token as string,
                    row.access_token_iv as string,
                    row.access_token_tag as string,
                ),
            ),
        ).toEqual(afterChange().length ? ["new-sign-in"] : []);
    });
});
