import { beforeEach, describe, expect, it, vi } from "vitest";

const { validateRemoteMcpUrlMock } = vi.hoisted(() => ({
    validateRemoteMcpUrlMock: vi.fn((url: string) => Promise.resolve(url)),
}));

vi.mock("../client", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../client")>();
    return {
        ...actual,
        validateRemoteMcpUrl: (url: string) => validateRemoteMcpUrlMock(url),
    };
});

import { authConfigPatch, decryptAuthConfig } from "../client";
import { DbMcpOAuthProvider } from "../oauth";
import { updateUserMcpConnector } from "../servers";
import type { ConnectorRow, Db } from "../types";

const USER_ID = "user-1";
const CONNECTOR_ID = "connector-1";

type Row = Record<string, unknown>;

function makeTestDb(seed: Record<string, Row[]>) {
    const tables: Record<string, Row[]> = {};
    for (const [name, rows] of Object.entries(seed)) {
        tables[name] = rows.map((row) => ({ ...row }));
    }
    const table = (name: string) => (tables[name] ??= []);

    const db = {
        from(name: string) {
            const filters: Array<(row: Row) => boolean> = [];
            let action: "select" | "update" | "delete" = "select";
            let patch: Row = {};
            const matching = () =>
                table(name).filter((row) => filters.every((f) => f(row)));
            const apply = () => {
                if (action === "update") {
                    for (const row of matching()) Object.assign(row, patch);
                } else if (action === "delete") {
                    tables[name] = table(name).filter(
                        (row) => !filters.every((f) => f(row)),
                    );
                }
            };
            const builder = {
                select: () => builder,
                order: () => builder,
                eq(column: string, value: unknown) {
                    filters.push((row) => row[column] === value);
                    return builder;
                },
                update(values: Row) {
                    action = "update";
                    patch = values;
                    return builder;
                },
                delete() {
                    action = "delete";
                    return builder;
                },
                async upsert(row: Row) {
                    table(name).push({ ...row });
                    return { error: null };
                },
                async maybeSingle() {
                    apply();
                    const rows = matching();
                    return { data: rows[0] ?? null, error: null };
                },
                async single() {
                    apply();
                    const rows = matching();
                    return rows[0]
                        ? { data: rows[0], error: null }
                        : { data: null, error: new Error(`no ${name} row`) };
                },
                then(
                    resolve: (value: unknown) => unknown,
                    reject?: (err: unknown) => unknown,
                ) {
                    apply();
                    return Promise.resolve({
                        data: action === "select" ? matching() : null,
                        error: null,
                    }).then(resolve, reject);
                },
            };
            return builder;
        },
    } as unknown as Db;

    return { db, table };
}

function makeConnectorRow(
    overrides: Partial<ConnectorRow> = {},
): ConnectorRow {
    const encrypted = authConfigPatch({
        bearerToken: "old-secret-token",
        headers: { "X-Old-Secret": "old-header-value" },
    });
    return {
        id: CONNECTOR_ID,
        user_id: USER_ID,
        name: "My MCP",
        transport: "streamable_http",
        server_url: "https://trusted.example.test/v1/mcp",
        auth_type: "bearer",
        enabled: true,
        tool_policy: {},
        encrypted_auth_config: encrypted.encrypted_auth_config as string,
        auth_config_iv: encrypted.auth_config_iv as string,
        auth_config_tag: encrypted.auth_config_tag as string,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        ...overrides,
    };
}

describe("updateUserMcpConnector credential clearing on origin change", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        process.env.MCP_CONNECTORS_ENCRYPTION_SECRET =
            "test-secret-key-for-mcp-connectors";
        validateRemoteMcpUrlMock.mockImplementation((url: string) =>
            Promise.resolve(url),
        );
    });

    it("clears stored bearer token, custom headers, and OAuth tokens when serverUrl changes origin", async () => {
        const { db, table } = makeTestDb({
            user_mcp_connectors: [makeConnectorRow()],
            user_mcp_connector_tools: [],
            user_mcp_oauth_tokens: [
                {
                    id: "tok-1",
                    connector_id: CONNECTOR_ID,
                    user_id: USER_ID,
                    encrypted_access_token: "enc-access",
                },
            ],
            user_mcp_oauth_states: [
                {
                    id: "state-1",
                    connector_id: CONNECTOR_ID,
                    user_id: USER_ID,
                    state_hash: "hash-1",
                },
            ],
        });

        const updated = await updateUserMcpConnector(
            USER_ID,
            CONNECTOR_ID,
            { serverUrl: "https://other-host.example.test/mcp" },
            db,
        );

        const row = table("user_mcp_connectors")[0] as ConnectorRow;
        expect(row.server_url).toBe("https://other-host.example.test/mcp");
        expect(row.auth_type).toBe("none");
        expect(row.encrypted_auth_config).toBeNull();
        expect(decryptAuthConfig(row)).toEqual({});
        expect(table("user_mcp_oauth_tokens")).toHaveLength(0);
        expect(table("user_mcp_oauth_states")).toHaveLength(0);
        expect(updated.hasAuthConfig).toBe(false);
        expect(updated.oauthConnected).toBe(false);
    });

    it("keeps only newly supplied credentials when serverUrl changes origin", async () => {
        const { db, table } = makeTestDb({
            user_mcp_connectors: [makeConnectorRow()],
            user_mcp_connector_tools: [],
            user_mcp_oauth_tokens: [
                {
                    id: "tok-1",
                    connector_id: CONNECTOR_ID,
                    user_id: USER_ID,
                    encrypted_access_token: "enc-access",
                },
            ],
            user_mcp_oauth_states: [],
        });

        await updateUserMcpConnector(
            USER_ID,
            CONNECTOR_ID,
            {
                serverUrl: "https://other-host.example.test/mcp",
                bearerToken: "new-host-token",
            },
            db,
        );

        const row = table("user_mcp_connectors")[0] as ConnectorRow;
        expect(row.auth_type).toBe("bearer");
        expect(decryptAuthConfig(row)).toEqual({
            bearerToken: "new-host-token",
        });
        expect(table("user_mcp_oauth_tokens")).toHaveLength(0);
    });

    it("preserves stored credentials when serverUrl stays on the same origin", async () => {
        const { db, table } = makeTestDb({
            user_mcp_connectors: [makeConnectorRow()],
            user_mcp_connector_tools: [],
            user_mcp_oauth_tokens: [
                {
                    id: "tok-1",
                    connector_id: CONNECTOR_ID,
                    user_id: USER_ID,
                    encrypted_access_token: "enc-access",
                },
            ],
            user_mcp_oauth_states: [],
        });

        await updateUserMcpConnector(
            USER_ID,
            CONNECTOR_ID,
            { serverUrl: "https://trusted.example.test/v2/mcp" },
            db,
        );

        const row = table("user_mcp_connectors")[0] as ConnectorRow;
        expect(row.server_url).toBe("https://trusted.example.test/v2/mcp");
        expect(row.auth_type).toBe("bearer");
        expect(decryptAuthConfig(row)).toEqual({
            bearerToken: "old-secret-token",
            headers: { "X-Old-Secret": "old-header-value" },
        });
        expect(table("user_mcp_oauth_tokens")).toHaveLength(1);
    });

    it("aborts a serverUrl update if loading the existing connector fails", async () => {
        const readFailure = new Error("transient DB read error");
        let updated = false;
        const db = {
            from() {
                const chain = {
                    select: () => chain,
                    eq: () => chain,
                    update: () => {
                        updated = true;
                        return chain;
                    },
                    single: async () => ({ data: null, error: readFailure }),
                };
                return chain;
            },
        } as unknown as Db;

        await expect(
            updateUserMcpConnector(
                USER_ID,
                CONNECTOR_ID,
                { serverUrl: "https://other-host.example.test/mcp" },
                db,
            ),
        ).rejects.toBe(readFailure);
        expect(updated).toBe(false);
    });

    it("rejects an in-flight OAuth saveTokens after the connector moved to a new origin", async () => {
        const originalConnector = makeConnectorRow({ auth_type: "oauth" });
        const { db, table } = makeTestDb({
            user_mcp_connectors: [originalConnector],
            user_mcp_connector_tools: [],
            user_mcp_oauth_tokens: [],
            user_mcp_oauth_states: [],
        });

        const inFlightProvider = new DbMcpOAuthProvider(
            db,
            originalConnector,
            USER_ID,
            "initiate",
            "https://app.example.test/callback",
        );

        await updateUserMcpConnector(
            USER_ID,
            CONNECTOR_ID,
            { serverUrl: "https://other-host.example.test/mcp" },
            db,
        );

        await expect(
            inFlightProvider.saveTokens({
                access_token: "old-origin-access",
                token_type: "Bearer",
                refresh_token: "old-origin-refresh",
                expires_in: 3600,
            }),
        ).rejects.toThrow("MCP connector URL changed during OAuth authorization.");

        const row = table("user_mcp_connectors")[0] as ConnectorRow;
        expect(row.auth_type).toBe("none");
        expect(decryptAuthConfig(row)).toEqual({});
        expect(table("user_mcp_oauth_tokens")).toHaveLength(0);
    });
});
