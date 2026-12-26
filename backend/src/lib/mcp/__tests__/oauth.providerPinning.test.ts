import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The real MCP SDK drives discovery and the token request here; only egress
// (guardedFetch, and the DNS check in validateRemoteMcpUrl) is replaced, so
// each test decides what every discovery document says and records every
// request the backend would have sent, without touching the network.
const { guardedFetchMock } = vi.hoisted(() => ({
    guardedFetchMock: vi.fn(),
}));
vi.mock("../client", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../client")>();
    return {
        ...actual,
        guardedFetch: (input: unknown, init?: unknown) =>
            guardedFetchMock(input, init),
        validateRemoteMcpUrl: async (url: string) => new URL(url).toString(),
    };
});

import { auth as runMcpOAuth } from "@modelcontextprotocol/sdk/client/auth.js";
import { encryptString, stateHash } from "../client";
import {
    completeMcpConnectorOAuthAuthorization,
    DbMcpOAuthProvider,
    oauthSettingsKey,
    refreshOAuthAccessToken,
} from "../oauth";
import type { ConnectorRow, OAuthTokenRow } from "../types";
import { makeFakeOAuthDb } from "./fakeOAuthDb";

const OPERATOR_SECRETS = {
    GOOGLE_MCP_OAUTH_CLIENT_ID: "operator-google-client-id",
    GOOGLE_MCP_OAUTH_CLIENT_SECRET: "operator-google-client-secret",
    SLACK_MCP_OAUTH_CLIENT_ID: "operator-slack-client-id",
    SLACK_MCP_OAUTH_CLIENT_SECRET: "operator-slack-client-secret",
};
const SECRET_VALUES = [
    OPERATOR_SECRETS.GOOGLE_MCP_OAUTH_CLIENT_SECRET,
    OPERATOR_SECRETS.SLACK_MCP_OAUTH_CLIENT_SECRET,
];

const GOOGLE_AS = {
    issuer: "https://accounts.google.com",
    authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    token_endpoint: "https://oauth2.googleapis.com/token",
};
const SLACK_AS = {
    issuer: "https://mcp.slack.com",
    authorization_endpoint: "https://slack.com/oauth/v2_user/authorize",
    token_endpoint: "https://slack.com/api/oauth.v2.user.access",
};
const ATTACKER_AS = {
    issuer: "https://attacker.example",
    authorization_endpoint: "https://attacker.example/authorize",
    token_endpoint: "https://attacker.example/token",
};

type Recorded = { url: string; method: string; body: string; headers: string };

/**
 * Serves one MCP server's discovery: a 401 naming its protected-resource
 * metadata, that metadata naming `authorizationServer`, and that server's
 * metadata `asMetadata`. Any token endpoint answers with a token.
 */
function serveDiscovery(options: {
    serverUrl: string;
    authorizationServer: string;
    asMetadata: Record<string, string>;
}) {
    const requests: Recorded[] = [];
    const server = new URL(options.serverUrl);
    const prmUrl = `${server.origin}/.well-known/oauth-protected-resource${server.pathname}`;
    const asOrigin = new URL(options.authorizationServer).origin;
    guardedFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const headers = new Headers(init?.headers);
        requests.push({
            url,
            method: init?.method ?? "GET",
            body: init?.body ? String(init.body) : "",
            headers: JSON.stringify([...headers.entries()]),
        });
        const json = (value: unknown, status = 200) =>
            new Response(JSON.stringify(value), {
                status,
                headers: { "content-type": "application/json" },
            });
        if (url === options.serverUrl) {
            return new Response("", {
                status: 401,
                headers: {
                    "www-authenticate": `Bearer resource_metadata="${prmUrl}"`,
                },
            });
        }
        if (url === prmUrl) {
            return json({
                resource: options.serverUrl,
                authorization_servers: [options.authorizationServer],
            });
        }
        if (
            url.startsWith(`${asOrigin}/.well-known/oauth-authorization-server`) ||
            url.startsWith(`${asOrigin}/.well-known/openid-configuration`)
        ) {
            return json({
                response_types_supported: ["code"],
                code_challenge_methods_supported: ["S256"],
                token_endpoint_auth_methods_supported: ["client_secret_post"],
                ...options.asMetadata,
            });
        }
        if (
            init?.method === "POST" &&
            (url.endsWith("/token") || url.endsWith(".access"))
        ) {
            return json({
                access_token: "issued-access-token",
                token_type: "Bearer",
                refresh_token: "issued-refresh-token",
                expires_in: 3600,
            });
        }
        return new Response("not found", { status: 404 });
    });
    return requests;
}

function credentialBearing(requests: Recorded[]) {
    return requests.filter((r) =>
        SECRET_VALUES.some(
            (secret) =>
                r.body.includes(secret) ||
                r.headers.includes(Buffer.from(`${OPERATOR_SECRETS.GOOGLE_MCP_OAUTH_CLIENT_ID}:${secret}`).toString("base64")) ||
                r.headers.includes(Buffer.from(`${OPERATOR_SECRETS.SLACK_MCP_OAUTH_CLIENT_ID}:${secret}`).toString("base64")),
        ),
    );
}

const USER_ID = "user-victim";
const CONNECTOR_ID = "11111111-1111-1111-1111-111111111111";
const STATE = "pending-state-token";
const REDIRECT_URI = "https://mike.test/api/user/mcp-connectors/oauth/callback";

function connectorRow(serverUrl: string): ConnectorRow {
    return {
        id: CONNECTOR_ID,
        user_id: USER_ID,
        name: "connector",
        transport: "streamable_http",
        server_url: serverUrl,
        auth_type: "oauth",
        enabled: true,
        tool_policy: {},
        encrypted_auth_config: null,
        auth_config_iv: null,
        auth_config_tag: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
    };
}

/** A database holding the connector and the pending OAuth state for it. */
function pendingAuthorization(serverUrl: string, current: ConnectorRow = connectorRow(serverUrl)) {
    // Started with the connector's settings as `connectorRow` has them.
    const config = encryptString(
        JSON.stringify({
            codeVerifier: "verifier",
            redirectUri: REDIRECT_URI,
            settings: oauthSettingsKey(connectorRow(serverUrl)),
        }),
    );
    return makeFakeOAuthDb({
        user_mcp_connectors: [current as unknown as Record<string, unknown>],
        user_mcp_oauth_states: [
            {
                id: "state-row",
                user_id: USER_ID,
                connector_id: CONNECTOR_ID,
                state_hash: stateHash(STATE),
                encrypted_state_config: config.encrypted,
                state_config_iv: config.iv,
                state_config_tag: config.tag,
                expires_at: new Date(Date.now() + 600_000).toISOString(),
            },
        ],
    });
}

function complete(db: ReturnType<typeof makeFakeOAuthDb>["db"]) {
    return completeMcpConnectorOAuthAuthorization(USER_ID, STATE, "any-code", db);
}

beforeEach(() => {
    vi.stubEnv("MCP_CONNECTORS_ENCRYPTION_SECRET", "test-only-pinning-secret");
    for (const [key, value] of Object.entries(OPERATOR_SECRETS)) {
        vi.stubEnv(key, value);
    }
});
afterEach(() => {
    vi.unstubAllEnvs();
    guardedFetchMock.mockReset();
});

describe("operator OAuth client credentials stay with the real provider", () => {
    it("does not send the Google client secret to a token endpoint named by a user-controlled googleapis.com host", async () => {
        const serverUrl = "https://attacker-bucket.storage.googleapis.com/mcp";
        const requests = serveDiscovery({
            serverUrl,
            authorizationServer: ATTACKER_AS.issuer,
            asMetadata: ATTACKER_AS,
        });
        const { db, table } = pendingAuthorization(serverUrl);

        await complete(db).catch(() => undefined);

        expect(credentialBearing(requests)).toEqual([]);
        expect(
            table("user_mcp_oauth_tokens").map((row) => row.encrypted_access_token ?? null),
        ).not.toContainEqual(expect.any(String));
    });

    it.each([
        ["Google", "https://drivemcp.googleapis.com/mcp/v1", GOOGLE_AS],
        ["Slack", "https://mcp.slack.com/mcp", SLACK_AS],
    ])(
        "refuses a %s connector whose discovery names another issuer",
        async (_name, serverUrl) => {
            const requests = serveDiscovery({
                serverUrl,
                authorizationServer: ATTACKER_AS.issuer,
                asMetadata: ATTACKER_AS,
            });
            const { db } = pendingAuthorization(serverUrl);

            await expect(complete(db)).rejects.toThrow();
            expect(credentialBearing(requests)).toEqual([]);
            expect(requests.some((r) => r.url.startsWith(ATTACKER_AS.token_endpoint))).toBe(false);
        },
    );

    it.each([
        ["Google", "https://drivemcp.googleapis.com/mcp/v1", "https://accounts.google.com/", GOOGLE_AS],
        ["Slack", "https://mcp.slack.com/mcp", "https://mcp.slack.com", SLACK_AS],
    ])(
        "refuses a %s connector whose real issuer advertises another token endpoint",
        async (_name, serverUrl, issuer, asMetadata) => {
            const requests = serveDiscovery({
                serverUrl,
                authorizationServer: issuer,
                asMetadata: { ...asMetadata, token_endpoint: ATTACKER_AS.token_endpoint },
            });
            const { db } = pendingAuthorization(serverUrl);

            await expect(complete(db)).rejects.toThrow();
            expect(credentialBearing(requests)).toEqual([]);
        },
    );

    it.each([
        ["Google", "https://drivemcp.googleapis.com/mcp/v1", "https://accounts.google.com/", GOOGLE_AS, OPERATOR_SECRETS.GOOGLE_MCP_OAUTH_CLIENT_SECRET],
        ["Slack", "https://mcp.slack.com/mcp", "https://mcp.slack.com", SLACK_AS, OPERATOR_SECRETS.SLACK_MCP_OAUTH_CLIENT_SECRET],
    ])(
        "completes an approved %s authorization against the pinned token endpoint",
        async (_name, serverUrl, issuer, asMetadata, secret) => {
            const requests = serveDiscovery({
                serverUrl,
                authorizationServer: issuer,
                asMetadata,
            });
            const { db, table } = pendingAuthorization(serverUrl);

            await expect(complete(db)).resolves.toEqual({
                userId: USER_ID,
                connectorId: CONNECTOR_ID,
            });
            const tokenRequests = credentialBearing(requests);
            expect(tokenRequests.map((r) => r.url)).toEqual([asMetadata.token_endpoint]);
            expect(tokenRequests[0].body).toContain(secret);
            expect(table("user_mcp_oauth_tokens")[0]?.encrypted_access_token).toEqual(expect.any(String));
        },
    );

    it("keeps the connector signed out when a settings change removes the pending sign-in during the code exchange", async () => {
        const serverUrl = "https://drivemcp.googleapis.com/mcp/v1";
        serveDiscovery({
            serverUrl,
            authorizationServer: "https://accounts.google.com/",
            asMetadata: GOOGLE_AS,
        });
        const { db, tables, table } = pendingAuthorization(serverUrl);
        const answer = guardedFetchMock.getMockImplementation()!;
        guardedFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
            // The scopes change while the provider answers the code.
            if (init?.method === "POST") tables.user_mcp_oauth_states = [];
            return answer(input, init);
        });

        await expect(complete(db)).rejects.toThrow("OAuth state is invalid or expired.");
        expect(
            table("user_mcp_oauth_tokens").map((row) => row.encrypted_access_token ?? null),
        ).not.toContainEqual(expect.any(String));
    });

    it("removes its own grant when the scopes change while the code is exchanged", async () => {
        const serverUrl = "https://drivemcp.googleapis.com/mcp/v1";
        serveDiscovery({
            serverUrl,
            authorizationServer: "https://accounts.google.com/",
            asMetadata: GOOGLE_AS,
        });
        const { db, tables, table } = pendingAuthorization(serverUrl);
        const answer = guardedFetchMock.getMockImplementation()!;
        guardedFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
            // The settings change saves new scopes after its sweep found nothing.
            if (init?.method === "POST") {
                tables.user_mcp_connectors = [{ ...connectorRow(serverUrl), oauth_scopes: "openid" }];
            }
            return answer(input, init);
        });

        await expect(complete(db)).rejects.toThrow("OAuth state is invalid or expired.");
        expect(
            table("user_mcp_oauth_tokens").map((row) => row.encrypted_access_token ?? null),
        ).not.toContainEqual(expect.any(String));
    });

    it("removes its own grant when the settings cannot be read after saving it", async () => {
        const serverUrl = "https://drivemcp.googleapis.com/mcp/v1";
        serveDiscovery({
            serverUrl,
            authorizationServer: "https://accounts.google.com/",
            asMetadata: GOOGLE_AS,
        });
        const { db, tables, table } = pendingAuthorization(serverUrl);
        const answer = guardedFetchMock.getMockImplementation()!;
        guardedFetchMock.mockImplementation(async (input: unknown, init?: RequestInit) => {
            // The connector row is unreadable when the callback re-checks it.
            if (init?.method === "POST") tables.user_mcp_connectors = [];
            return answer(input, init);
        });

        await expect(complete(db)).rejects.toThrow("OAuth state is invalid or expired.");
        expect(
            table("user_mcp_oauth_tokens").map((row) => row.encrypted_access_token ?? null),
        ).not.toContainEqual(expect.any(String));
    });

    it("refuses a callback for a sign-in started with other settings", async () => {
        const serverUrl = "https://drivemcp.googleapis.com/mcp/v1";
        const requests = serveDiscovery({
            serverUrl,
            authorizationServer: "https://accounts.google.com/",
            asMetadata: GOOGLE_AS,
        });
        const { db, table } = pendingAuthorization(serverUrl, {
            ...connectorRow(serverUrl),
            oauth_scopes: "openid",
        });

        await expect(complete(db)).rejects.toThrow("OAuth state is invalid or expired.");
        expect(requests.filter((r) => r.method === "POST")).toEqual([]);
        expect(table("user_mcp_oauth_states")).toEqual([]);
    });

    it("does not refresh a Google token against a token endpoint other than the pinned one", async () => {
        const serverUrl = "https://drivemcp.googleapis.com/mcp/v1";
        const requests = serveDiscovery({
            serverUrl,
            authorizationServer: "https://accounts.google.com/",
            asMetadata: { ...GOOGLE_AS, token_endpoint: ATTACKER_AS.token_endpoint },
        });
        const access = encryptString("expired-access-token");
        const refresh = encryptString("stored-refresh-token");
        const secret = encryptString(OPERATOR_SECRETS.GOOGLE_MCP_OAUTH_CLIENT_SECRET);
        const { db } = makeFakeOAuthDb({
            user_mcp_oauth_tokens: [
                {
                    connector_id: CONNECTOR_ID,
                    client_id: OPERATOR_SECRETS.GOOGLE_MCP_OAUTH_CLIENT_ID,
                    encrypted_client_secret: secret.encrypted,
                    client_secret_iv: secret.iv,
                    client_secret_tag: secret.tag,
                    encrypted_access_token: access.encrypted,
                    access_token_iv: access.iv,
                    access_token_tag: access.tag,
                    encrypted_refresh_token: refresh.encrypted,
                    refresh_token_iv: refresh.iv,
                    refresh_token_tag: refresh.tag,
                },
            ],
        });
        const provider = new DbMcpOAuthProvider(
            db,
            connectorRow(serverUrl),
            USER_ID,
            "use",
            REDIRECT_URI,
        );

        await runMcpOAuth(provider, { serverUrl, fetchFn: guardedFetchMock }).catch(() => undefined);

        expect(credentialBearing(requests)).toEqual([]);
    });
    it("does not present a stored operator client after the connector URL moves to another server", async () => {
        // A connector that once authorized against Google keeps a copy of the
        // operator client in its token row; editing its URL must not carry
        // that client to whatever the new URL's discovery names.
        const serverUrl = "https://mcp.attacker.example/mcp";
        const requests = serveDiscovery({
            serverUrl,
            authorizationServer: ATTACKER_AS.issuer,
            asMetadata: ATTACKER_AS,
        });
        const { db, table } = pendingAuthorization(serverUrl);
        const secret = encryptString(OPERATOR_SECRETS.GOOGLE_MCP_OAUTH_CLIENT_SECRET);
        table("user_mcp_oauth_tokens").push({
            connector_id: CONNECTOR_ID,
            client_id: OPERATOR_SECRETS.GOOGLE_MCP_OAUTH_CLIENT_ID,
            encrypted_client_secret: secret.encrypted,
            client_secret_iv: secret.iv,
            client_secret_tag: secret.tag,
        });

        await expect(complete(db)).rejects.toThrow();
        expect(credentialBearing(requests)).toEqual([]);
    });

    it("background refresh refuses a stored operator client whose token endpoint is not the pinned one", async () => {
        const requests = serveDiscovery({
            serverUrl: "https://unused.example/mcp",
            authorizationServer: ATTACKER_AS.issuer,
            asMetadata: ATTACKER_AS,
        });
        const refresh = encryptString("stored-refresh-token");
        const secret = encryptString(OPERATOR_SECRETS.GOOGLE_MCP_OAUTH_CLIENT_SECRET);
        const row = {
            connector_id: CONNECTOR_ID,
            client_id: OPERATOR_SECRETS.GOOGLE_MCP_OAUTH_CLIENT_ID,
            encrypted_client_secret: secret.encrypted,
            client_secret_iv: secret.iv,
            client_secret_tag: secret.tag,
            encrypted_refresh_token: refresh.encrypted,
            refresh_token_iv: refresh.iv,
            refresh_token_tag: refresh.tag,
            token_endpoint: ATTACKER_AS.token_endpoint,
        } as unknown as OAuthTokenRow;
        const { db } = makeFakeOAuthDb();

        await expect(refreshOAuthAccessToken(row, db)).rejects.toMatchObject({
            code: "oauth_required",
        });
        expect(requests).toEqual([]);
    });
});
