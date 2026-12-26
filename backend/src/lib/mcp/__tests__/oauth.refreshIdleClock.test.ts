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
import { refreshOAuthAccessToken } from "../oauth";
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
                { id: CONNECTOR_ID, auth_type: "oauth", updated_at: LAST_CHANGED, last_used_at: LAST_CHANGED, encrypted_auth_config: "retained-encrypted-headers", auth_config_iv: "retained-iv", auth_config_tag: "retained-tag" },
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
            encrypted_auth_config: "retained-encrypted-headers",
            auth_config_iv: "retained-iv",
            auth_config_tag: "retained-tag",
        });
    });
});
