import { afterEach, beforeEach, expect, it, vi } from "vitest";

// A signed-in user can write their own connector's token row, client id and
// token endpoint included. The operator's OAuth client secret, once stored on
// such a row, must only ever be sent with the operator's client id to the
// operator's own token endpoint.
const { guardedFetchMock } = vi.hoisted(() => ({ guardedFetchMock: vi.fn() }));
vi.mock("./client", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./client")>()),
    guardedFetch: (input?: unknown, init?: unknown) => guardedFetchMock(input, init),
}));

import { encryptString } from "./client";
import { McpOAuthRequiredError, refreshOAuthAccessToken } from "./oauth";
import type { Db, OAuthTokenRow } from "./types";

const ENV_KEYS = ["GOOGLE_MCP_OAUTH_CLIENT_ID", "GOOGLE_MCP_OAUTH_CLIENT_SECRET", "MCP_CONNECTORS_ENCRYPTION_SECRET"] as const;
const PRIOR = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

beforeEach(() => {
    process.env.MCP_CONNECTORS_ENCRYPTION_SECRET = "test-encryption-secret";
    process.env.GOOGLE_MCP_OAUTH_CLIENT_ID = "operator.apps.googleusercontent.com";
    process.env.GOOGLE_MCP_OAUTH_CLIENT_SECRET = "operator-secret";
    guardedFetchMock.mockReset();
    guardedFetchMock.mockImplementation(async () => Response.json({ access_token: "a", expires_in: 3600 }));
});
afterEach(() => {
    for (const key of ENV_KEYS) {
        if (PRIOR[key] === undefined) delete process.env[key];
        else process.env[key] = PRIOR[key];
    }
});

function row(clientId: string, tokenEndpoint: string, clientSecret: string): OAuthTokenRow {
    const refresh = encryptString("refresh-token");
    const secret = encryptString(clientSecret);
    return {
        id: "t1", connector_id: "c1", encrypted_access_token: null, access_token_iv: null, access_token_tag: null,
        encrypted_refresh_token: refresh.encrypted, refresh_token_iv: refresh.iv, refresh_token_tag: refresh.tag,
        token_type: "Bearer", scope: null, expires_at: null, authorization_server: null,
        token_endpoint: tokenEndpoint, client_id: clientId,
        encrypted_client_secret: secret.encrypted, client_secret_iv: secret.iv, client_secret_tag: secret.tag,
        resource: null, created_at: "", updated_at: "",
    };
}

const db = {
    // The refreshed row is read back after it is stored.
    rpc: vi.fn(async (name: string) => ({ data: name === "user_mcp_oauth_tokens_for" ? [{ connector_id: "c1" }] : null, error: null })),
    from: () => {
        const q: Record<string, unknown> = {};
        for (const key of ["update", "eq", "select"]) q[key] = () => q;
        q.then = (resolve: (value: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(resolve);
        return q;
    },
} as unknown as Db;

it("never sends the operator's secret with a client id the user chose", async () => {
    await expect(refreshOAuthAccessToken(row("attacker-client", "https://evil.example.com/token", "operator-secret"), db))
        .rejects.toBeInstanceOf(McpOAuthRequiredError);
    expect(guardedFetchMock).not.toHaveBeenCalled();
});

it("never sends the operator's client to a token endpoint the user chose", async () => {
    await expect(refreshOAuthAccessToken(row("operator.apps.googleusercontent.com", "https://evil.example.com/token", "operator-secret"), db))
        .rejects.toBeInstanceOf(McpOAuthRequiredError);
    expect(guardedFetchMock).not.toHaveBeenCalled();
});

it("refreshes the operator's own client at its own endpoint, and a user's own client anywhere", async () => {
    await refreshOAuthAccessToken(row("operator.apps.googleusercontent.com", GOOGLE_TOKEN_ENDPOINT, "operator-secret"), db);
    expect(guardedFetchMock).toHaveBeenCalledWith(GOOGLE_TOKEN_ENDPOINT, expect.anything());
    await refreshOAuthAccessToken(row("registered-client", "https://as.example.com/token", "dcr-secret"), db);
    expect(guardedFetchMock).toHaveBeenLastCalledWith("https://as.example.com/token", expect.anything());
});
