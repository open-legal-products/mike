import { beforeEach, describe, expect, it, vi } from "vitest";

const {
    connectMock,
    closeMock,
    listToolsMock,
    discoverOAuthMetadataMock,
    validateRemoteMcpUrlMock,
    loadConnectorMock,
    decryptAuthConfigMock,
} = vi.hoisted(() => ({
    connectMock: vi.fn(),
    closeMock: vi.fn().mockResolvedValue(undefined),
    listToolsMock: vi.fn(),
    discoverOAuthMetadataMock: vi.fn(),
    validateRemoteMcpUrlMock: vi.fn().mockResolvedValue("https://mcp.example.test/mcp"),
    loadConnectorMock: vi.fn(),
    decryptAuthConfigMock: vi.fn(),
}));

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
    Client: class MockClient {
        connect = connectMock;
        close = closeMock;
        listTools = listToolsMock;
    },
}));

vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
    StreamableHTTPClientTransport: class MockTransport {
        constructor(
            public url: URL,
            public options?: Record<string, unknown>,
        ) {}
    },
}));

vi.mock("../client", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../client")>();
    return {
        ...actual,
        validateRemoteMcpUrl: (...args: unknown[]) =>
            validateRemoteMcpUrlMock(...args),
        loadConnector: (...args: unknown[]) => loadConnectorMock(...args),
        decryptAuthConfig: (...args: unknown[]) => decryptAuthConfigMock(...args),
    };
});

vi.mock("../oauth", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../oauth")>();
    return {
        ...actual,
        discoverOAuthMetadata: (...args: unknown[]) =>
            discoverOAuthMetadataMock(...args),
    };
});

import { McpOAuthRequiredError } from "../oauth";
import { refreshUserMcpConnectorTools } from "../servers";
import type { ConnectorRow, Db, McpAuthType } from "../types";

function makeConnector(authType: McpAuthType): ConnectorRow {
    return {
        id: "connector-1",
        user_id: "user-1",
        name: "Dual-Auth MCP",
        transport: "streamable_http",
        server_url: "https://mcp.example.test/mcp",
        auth_type: authType,
        enabled: true,
        tool_policy: {},
        encrypted_auth_config: null,
        auth_config_iv: null,
        auth_config_tag: null,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
    };
}

const db = {} as Db;

describe("withMcpClient OAuth discovery fallback (#1010)", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        closeMock.mockResolvedValue(undefined);
        validateRemoteMcpUrlMock.mockResolvedValue("https://mcp.example.test/mcp");
        discoverOAuthMetadataMock.mockResolvedValue({
            authorizationEndpoint: "https://auth.example.test/authorize",
            tokenEndpoint: "https://auth.example.test/token",
        });
    });

    it("preserves the original 401 failure on a rejected bearer key instead of probing OAuth", async () => {
        const rejected = new Error("Error POSTing to endpoint (HTTP 401): Unauthorized");
        loadConnectorMock.mockResolvedValue(makeConnector("bearer"));
        decryptAuthConfigMock.mockReturnValue({ bearerToken: "bad-key" });
        connectMock.mockRejectedValue(rejected);

        await expect(
            refreshUserMcpConnectorTools("user-1", "connector-1", db),
        ).rejects.toBe(rejected);

        expect(discoverOAuthMetadataMock).not.toHaveBeenCalled();
    });

    it("falls back to OAuth discovery when an anonymous connector fails to connect", async () => {
        loadConnectorMock.mockResolvedValue(makeConnector("none"));
        decryptAuthConfigMock.mockReturnValue({});
        connectMock.mockRejectedValue(new Error("HTTP 401 Unauthorized"));

        await expect(
            refreshUserMcpConnectorTools("user-1", "connector-1", db),
        ).rejects.toBeInstanceOf(McpOAuthRequiredError);

        expect(discoverOAuthMetadataMock).toHaveBeenCalledExactlyOnceWith(
            "https://mcp.example.test/mcp",
        );
    });

    it("preserves non-OAuth failures on an existing OAuth connector without probing discovery", async () => {
        const upstreamError = new Error("HTTP 502 Bad Gateway");
        loadConnectorMock.mockResolvedValue(makeConnector("oauth"));
        decryptAuthConfigMock.mockReturnValue({});
        connectMock.mockRejectedValue(upstreamError);

        await expect(
            refreshUserMcpConnectorTools("user-1", "connector-1", db),
        ).rejects.toBe(upstreamError);

        expect(discoverOAuthMetadataMock).not.toHaveBeenCalled();
    });

    it("propagates McpOAuthRequiredError from an existing OAuth connector's auth provider", async () => {
        const reauth = new McpOAuthRequiredError("OAuth reconnect is required for this MCP server.");
        loadConnectorMock.mockResolvedValue(makeConnector("oauth"));
        decryptAuthConfigMock.mockReturnValue({});
        connectMock.mockRejectedValue(reauth);

        await expect(
            refreshUserMcpConnectorTools("user-1", "connector-1", db),
        ).rejects.toBe(reauth);

        expect(discoverOAuthMetadataMock).not.toHaveBeenCalled();
    });
});
