import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import request from "supertest";
import type { Response } from "express";

const authState = vi.hoisted(() => ({ allowed: true, mfa: true }));
const dbState = vi.hoisted(() => ({ db: {} as object }));

// The connector OAuth start routes sit behind main's error posture: SDK errors
// embed entire upstream response bodies, so the browser normally gets a fixed
// sanitized string and the operator reads the real message in the log. These
// tests pin the ONE deliberate exception — ConnectorSetupError, repo-authored
// setup text — and prove that everything else stays sanitized.

const startUserMcpConnectorOAuth = vi.fn();
const refreshUserMcpConnectorTools = vi.fn();
const createUserMcpConnector = vi.fn();
const updateUserMcpConnector = vi.fn();
const deleteUserMcpConnector = vi.fn();
const mcpConnectorSetupInstructions = vi.fn();
const startGoogleDriveOAuth = vi.fn();
const getGoogleDriveStatus = vi.fn();
const completeGoogleDriveOAuth = vi.fn();
const disconnectGoogleDrive = vi.fn();
const cancelGoogleDriveOAuth = vi.fn();

vi.mock("../../lib/supabase", () => ({
    createServerSupabase: vi.fn(() => dbState.db),
}));

vi.mock("../../middleware/auth", () => ({
    requireAuth: (
        _req: unknown,
        res: Response,
        next: () => void,
    ) => {
        if (!authState.allowed)
            return void res.status(401).json({ detail: "Unauthorized" });
        res.locals.userId = "u1";
        res.locals.userEmail = "u1@test.local";
        next();
    },
    requireMfaIfEnrolled: (_req: unknown, res: Response, next: () => void) => {
        if (!authState.mfa)
            return void res
                .status(403)
                .json({ code: "mfa_verification_required" });
        next();
    },
}));

vi.mock("../../lib/mcpConnectors", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("../../lib/mcpConnectors")>();
    return {
        ...actual,
        startUserMcpConnectorOAuth: (...args: unknown[]) =>
            startUserMcpConnectorOAuth(...args),
        refreshUserMcpConnectorTools: (...args: unknown[]) =>
            refreshUserMcpConnectorTools(...args),
        updateUserMcpConnector: (...args: unknown[]) => updateUserMcpConnector(...args),
        createUserMcpConnector: (...args: unknown[]) =>
            createUserMcpConnector(...args),
        deleteUserMcpConnector: (...args: unknown[]) =>
            deleteUserMcpConnector(...args),
        mcpConnectorSetupInstructions: (...args: unknown[]) =>
            mcpConnectorSetupInstructions(...args),
    };
});

vi.mock("../../lib/integrations/googleDrive", async (importOriginal) => {
    const actual =
        await importOriginal<
            typeof import("../../lib/integrations/googleDrive")
        >();
    return {
        ...actual,
        completeGoogleDriveOAuth: (...args: unknown[]) =>
            completeGoogleDriveOAuth(...args),
        disconnectGoogleDrive: (...args: unknown[]) =>
            disconnectGoogleDrive(...args),
        cancelGoogleDriveOAuth: (...args: unknown[]) =>
            cancelGoogleDriveOAuth(...args),
        startGoogleDriveOAuth: (...args: unknown[]) =>
            startGoogleDriveOAuth(...args),
        getGoogleDriveStatus: (...args: unknown[]) =>
            getGoogleDriveStatus(...args),
    };
});

import { app } from "../../app";
import { ConnectorSetupError } from "../../lib/mcp/errors";
import { McpOAuthRequiredError } from "../../lib/mcp/oauth";
import { GoogleDriveUnavailableError } from "../../lib/integrations/googleDrive";

const ORIGINAL_API_PUBLIC_URL = process.env.API_PUBLIC_URL;

function connectorCleanupDb(currentGeneration = "generation-1", error: Error | null = null) {
    const row: Record<string, string> = {
        user_id: "u1",
        id: "c1",
        refresh_generation: currentGeneration,
    };
    const filters: Record<string, unknown> = {};
    const query = { delete: vi.fn(), eq: vi.fn(), select: vi.fn() };
    query.delete.mockReturnValue(query);
    query.eq.mockImplementation((column: string, value: unknown) => {
        filters[column] = value;
        return query;
    });
    query.select.mockImplementation(async () => ({
        data: error ? null : Object.entries(filters).every(([key, value]) => row[key] === value)
            ? [{ id: row.id }]
            : [],
        error,
    }));
    return { db: { from: vi.fn(() => query) }, query, filters };
}

function rejectInitialCredentialsAfterReservation() {
    refreshUserMcpConnectorTools.mockImplementationOnce(async (
        _userId: unknown,
        _connectorId: unknown,
        _db: unknown,
        onReserved: (generation: string) => void,
    ) => {
        onReserved("generation-1");
        throw new Error("Bearer token is required");
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    dbState.db = {};
    authState.allowed = true;
    authState.mfa = true;
    mcpConnectorSetupInstructions.mockReturnValue(null);
    process.env.API_PUBLIC_URL = "http://localhost:3000/api";
    vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (ORIGINAL_API_PUBLIC_URL === undefined) delete process.env.API_PUBLIC_URL;
    else process.env.API_PUBLIC_URL = ORIGINAL_API_PUBLIC_URL;
});

describe("POST /user/mcp-connectors", () => {
    const connector = {
        id: "c1",
        name: "Private server",
        serverUrl: "https://mcp.example.test/mcp",
    };

    it("returns provider setup guidance before inserting a Slack connector", async () => {
        mcpConnectorSetupInstructions.mockReturnValue(
            "Slack MCP requires administrator setup.",
        );
        const res = await request(app).post("/user/mcp-connectors").send({
            name: "Slack",
            serverUrl: "https://mcp.slack.com/mcp",
        });

        expect(res.status).toBe(400);
        expect(res.body.code).toBe("connector_setup_required");
        expect(res.body.detail).toContain("administrator setup");
        expect(res.body.detail).not.toContain("localhost");
        expect(createUserMcpConnector).not.toHaveBeenCalled();
    });

    it("deletes the new connector when initial credential validation fails", async () => {
        const cleanup = connectorCleanupDb();
        dbState.db = cleanup.db;
        createUserMcpConnector.mockResolvedValue(connector);
        rejectInitialCredentialsAfterReservation();

        const res = await request(app).post("/user/mcp-connectors").send({
            name: connector.name,
            serverUrl: connector.serverUrl,
        });

        expect(res.status).toBe(400);
        expect(cleanup.db.from).toHaveBeenCalledWith("user_mcp_connectors");
        expect(cleanup.query.delete).toHaveBeenCalledOnce();
        expect(cleanup.filters).toEqual({
            user_id: "u1",
            id: "c1",
            refresh_generation: "generation-1",
        });
        expect(cleanup.query.select).toHaveBeenCalledWith("id");
        expect(deleteUserMcpConnector).not.toHaveBeenCalled();
    });

    it("exposes the retained connector when failed validation cannot be cleaned up", async () => {
        const cleanup = connectorCleanupDb("generation-1", new Error("delete failed"));
        dbState.db = cleanup.db;
        createUserMcpConnector.mockResolvedValue(connector);
        rejectInitialCredentialsAfterReservation();

        const res = await request(app).post("/user/mcp-connectors").send({
            name: connector.name,
            serverUrl: connector.serverUrl,
        });

        expect(res.status).toBe(409);
        expect(res.body).toEqual({
            code: "connector_cleanup_failed",
            connectorId: "c1",
            detail: expect.stringContaining("Remove it from Installed"),
        });
        expect(cleanup.query.delete).toHaveBeenCalledOnce();
        expect(cleanup.filters).toEqual({
            user_id: "u1",
            id: "c1",
            refresh_generation: "generation-1",
        });
        expect(cleanup.query.select).toHaveBeenCalledWith("id");
        expect(deleteUserMcpConnector).not.toHaveBeenCalled();
    });

    it("retains a connector when initial refresh never obtains a reservation", async () => {
        const cleanup = connectorCleanupDb();
        dbState.db = cleanup.db;
        createUserMcpConnector.mockResolvedValue(connector);
        refreshUserMcpConnectorTools.mockRejectedValue(new Error("discovery failed"));

        const res = await request(app).post("/user/mcp-connectors").send({
            name: connector.name,
            serverUrl: connector.serverUrl,
        });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe("connector_cleanup_failed");
        expect(res.body.connectorId).toBe("c1");
        expect(cleanup.db.from).not.toHaveBeenCalled();
        expect(deleteUserMcpConnector).not.toHaveBeenCalled();
    });

    it("does not delete a connector whose reservation has been superseded", async () => {
        const cleanup = connectorCleanupDb("newer-generation");
        dbState.db = cleanup.db;
        createUserMcpConnector.mockResolvedValue(connector);
        rejectInitialCredentialsAfterReservation();

        const res = await request(app).post("/user/mcp-connectors").send({
            name: connector.name,
            serverUrl: connector.serverUrl,
        });

        expect(res.status).toBe(409);
        expect(cleanup.filters).toEqual({
            user_id: "u1",
            id: "c1",
            refresh_generation: "generation-1",
        });
        expect(cleanup.query.select).toHaveBeenCalledWith("id");
        expect(deleteUserMcpConnector).not.toHaveBeenCalled();
    });

    it("keeps the new connector when OAuth authorization is required", async () => {
        createUserMcpConnector.mockResolvedValue(connector);
        refreshUserMcpConnectorTools.mockRejectedValue(
            new McpOAuthRequiredError(),
        );

        const res = await request(app).post("/user/mcp-connectors").send({
            name: connector.name,
            serverUrl: connector.serverUrl,
        });

        expect(res.status).toBe(201);
        expect(res.body).toEqual({
            connector,
            oauthRequired: true,
        });
        expect(deleteUserMcpConnector).not.toHaveBeenCalled();
    });

    it("returns the refreshed connector when initial validation succeeds", async () => {
        const refreshedConnector = { ...connector, tools: [{ id: "search" }] };
        createUserMcpConnector.mockResolvedValue(connector);
        refreshUserMcpConnectorTools.mockResolvedValue(refreshedConnector);

        const res = await request(app).post("/user/mcp-connectors").send({
            name: connector.name,
            serverUrl: connector.serverUrl,
        });

        expect(res.status).toBe(201);
        expect(res.body).toEqual({
            connector: refreshedConnector,
            oauthRequired: false,
        });
        expect(refreshUserMcpConnectorTools).toHaveBeenCalledTimes(1);
        expect(deleteUserMcpConnector).not.toHaveBeenCalled();
    });
});

describe("POST /user/mcp-connectors/:id/oauth/start", () => {
    it("returns concise setup guidance without a deployment-specific redirect URI", async () => {
        startUserMcpConnectorOAuth.mockImplementation(
            async () => {
                throw new ConnectorSetupError(
                    "Slack MCP requires administrator setup.",
                );
            },
        );

        const res = await request(app).post("/user/mcp-connectors/c1/oauth/start");

        expect(res.status).toBe(400);
        expect(res.body.code).toBe("connector_setup_required");
        expect(res.body.detail).toContain("administrator setup");
        expect(res.body.detail).not.toContain("localhost");
    });

    it("expects the popup result from the web app's origin, where the finish page is served", async () => {
        vi.stubEnv("FRONTEND_URL", "https://app.mike.test");
        vi.stubEnv("API_PUBLIC_URL", "https://api.mike.test");
        startUserMcpConnectorOAuth.mockResolvedValue({
            authorizationUrl: "https://auth.example.test/authorize",
            alreadyAuthorized: false,
        });

        const res = await request(app).post("/user/mcp-connectors/c1/oauth/start");

        expect(res.status).toBe(200);
        expect(res.body.callbackOrigin).toBe("https://app.mike.test");
        expect(startUserMcpConnectorOAuth).toHaveBeenCalledWith(
            "u1",
            "c1",
            "https://api.mike.test/user/mcp-connectors/oauth/callback",
            expect.anything(),
        );
    });

    it("keeps every other failure sanitized", async () => {
        startUserMcpConnectorOAuth.mockRejectedValue(
            new Error(
                "HTTP 400 <html><body>Error 400 (Bad Request)!!1</body></html>",
            ),
        );

        const res = await request(app).post("/user/mcp-connectors/c1/oauth/start");

        expect(res.status).toBe(400);
        expect(res.body).toEqual({
            detail: "Connector authorization could not be started.",
        });
    });
});

describe("POST /user/mcp-connectors/:id/refresh-tools", () => {
    it("signals 'authorize this connector' without a 401, so the browser keeps its session", async () => {
        // Regression: this answered 401 { code: "oauth_required" }. Since
        // authentication moved to HttpOnly cookies, the frontend's
        // authenticatedFetch treats ANY 401 from the API as an expired Mike
        // session and logs the user out — so every OAuth connector's first
        // refresh (the step that opens the consent popup) bounced the user
        // to the login page instead. The client keys on `code`, not status.
        refreshUserMcpConnectorTools.mockRejectedValue(
            new McpOAuthRequiredError(),
        );

        const res = await request(app).post(
            "/user/mcp-connectors/c1/refresh-tools",
        );

        expect(res.status).not.toBe(401);
        expect(res.status).toBe(409);
        expect(res.body).toEqual({
            code: "oauth_required",
            detail: "This connector needs to be authorized again.",
        });
    });
});

describe("POST /user/integrations/google-drive/oauth/start", () => {
    it("returns the Drive setup instructions verbatim", async () => {
        startGoogleDriveOAuth.mockImplementation(
            async (_userId: string, redirectUri: string) => {
                throw new ConnectorSetupError(
                    `Google Drive needs an OAuth client with authorized redirect URI ${redirectUri}; set GOOGLE_DRIVE_OAUTH_CLIENT_ID.`,
                );
            },
        );

        const res = await request(app).post(
            "/user/integrations/google-drive/oauth/start",
        );

        expect(res.status).toBe(400);
        expect(res.body.code).toBe("connector_setup_required");
        expect(res.body.detail).toContain(
            "http://localhost:3000/api/user/integrations/google-drive/oauth/callback",
        );
    });

    it("answers 404 connector_unavailable when the operator switched Drive off", async () => {
        startGoogleDriveOAuth.mockRejectedValue(
            new GoogleDriveUnavailableError(),
        );

        const res = await request(app).post(
            "/user/integrations/google-drive/oauth/start",
        );

        expect(res.status).toBe(404);
        expect(res.body).toEqual({
            code: "connector_unavailable",
            detail: "Google Drive is not offered on this Mike server.",
        });
    });

    it("does not echo arbitrary error messages to the client", async () => {
        startGoogleDriveOAuth.mockRejectedValue(
            new Error(
                'insert into "google_workspace_oauth_states" failed: relation does not exist',
            ),
        );

        const res = await request(app).post(
            "/user/integrations/google-drive/oauth/start",
        );

        expect(res.status).toBe(400);
        expect(res.body).toEqual({
            detail: "Google Drive authorization could not be started.",
        });
    });
});

describe("GET /user/integrations/google-drive", () => {
    it("adds the redirect URI the operator must register to the status", async () => {
        getGoogleDriveStatus.mockResolvedValue({
            connected: false,
            scope: null,
            configured: false,
            schemaReady: true,
        });

        const res = await request(app).get("/user/integrations/google-drive");

        expect(res.status).toBe(200);
        expect(res.body).toEqual({
            connected: false,
            scope: null,
            configured: false,
            schemaReady: true,
            redirectUri:
                "http://localhost:3000/api/user/integrations/google-drive/oauth/callback",
        });
    });
});

describe("Google Drive callback and disconnect", () => {
    it("completes only for the authenticated Mike user", async () => {
        completeGoogleDriveOAuth.mockResolvedValue({ userId: "u1" });
        const res = await request(app).get(
            "/user/integrations/google-drive/oauth/finish?state=s&code=c",
        );
        expect(res.status).toBe(200);
        expect(res.text).toContain("Authorization complete");
        expect(res.headers["content-security-policy"]).toContain(
            "script-src 'nonce-",
        );
        expect(completeGoogleDriveOAuth).toHaveBeenCalledWith(
            "u1",
            "s",
            "c",
            expect.anything(),
        );
    });

    it("never embeds arbitrary provider/database/crypto text in the popup or logs", async () => {
        completeGoogleDriveOAuth.mockRejectedValue(
            new Error("secret-internal-sentinel</script>"),
        );
        const res = await request(app).get(
            "/user/integrations/google-drive/oauth/finish?state=s&code=c",
        );
        expect(res.status).toBe(400);
        expect(res.text).not.toContain("secret-internal-sentinel");
        expect(res.text).toContain(
            "Google Drive authorization could not be completed",
        );
        expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
            "secret-internal-sentinel",
        );
    });

    it("sanitizes denied and missing-parameter callbacks without contacting Google", async () => {
        const res = await request(app).get(
            "/user/integrations/google-drive/oauth/finish?error=secret-sentinel",
        );
        expect(res.status).toBe(400);
        expect(res.text).not.toContain("secret-sentinel");
        expect(completeGoogleDriveOAuth).not.toHaveBeenCalled();
        expect(
            (
                await request(app).get(
                    "/user/integrations/google-drive/oauth/finish",
                )
            ).status,
        ).toBe(400);
    });

    it("disconnects only the authenticated user", async () => {
        disconnectGoogleDrive.mockResolvedValue(undefined);
        const res = await request(app).delete(
            "/user/integrations/google-drive",
        );
        expect(res.status).toBe(204);
        expect(disconnectGoogleDrive).toHaveBeenCalledWith(
            { userId: "u1", orgId: null },
            expect.anything(),
        );
    });

    it("sanitizes disconnect and status failures", async () => {
        disconnectGoogleDrive.mockRejectedValue(new Error("secret-sentinel"));
        getGoogleDriveStatus.mockRejectedValue(new Error("secret-sentinel"));
        for (const res of [
            await request(app).delete("/user/integrations/google-drive"),
            await request(app).get("/user/integrations/google-drive"),
        ]) {
            expect(res.status).toBe(500);
            expect(res.text).not.toContain("secret-sentinel");
        }
    });

    it("cancels only the caller's selected pending state", async () => {
        cancelGoogleDriveOAuth.mockResolvedValue(undefined);
        const state = "a".repeat(32);
        const res = await request(app)
            .post("/user/integrations/google-drive/oauth/cancel")
            .send({ state, userId: "attacker-chosen" });
        expect(res.status).toBe(204);
        expect(cancelGoogleDriveOAuth).toHaveBeenCalledWith(
            { userId: "u1", orgId: null },
            state,
            expect.anything(),
        );
        expect(
            (
                await request(app)
                    .post("/user/integrations/google-drive/oauth/cancel")
                    .send({ state: "bad" })
            ).status,
        ).toBe(400);
    });
});

it.each([
    "/user/integrations/google-drive/oauth/start",
    "/user/integrations/google-drive/oauth/cancel",
])("requires authentication on %s", async (path) => {
    authState.allowed = false;
    expect(
        (
            await request(app)
                .post(path)
                .send({ state: "a".repeat(32) })
        ).status,
    ).toBe(401);
    expect(startGoogleDriveOAuth).not.toHaveBeenCalled();
    expect(cancelGoogleDriveOAuth).not.toHaveBeenCalled();
});

it("requires authentication to disconnect Drive", async () => {
    authState.allowed = false;
    expect(
        (await request(app).delete("/user/integrations/google-drive")).status,
    ).toBe(401);
    expect(disconnectGoogleDrive).not.toHaveBeenCalled();
});


describe("MCP read-only settings route", () => {
    it("validates and saves the mode for the authenticated owner", async () => {
        expect((await request(app).patch("/user/mcp-connectors/c1").send({ readOnly: "yes" })).status).toBe(400);
        expect(updateUserMcpConnector).not.toHaveBeenCalled();
        updateUserMcpConnector.mockResolvedValue({ id: "c1", readOnly: true });
        const result = await request(app).patch("/user/mcp-connectors/c1").send({ readOnly: true, userId: "other-user" });
        expect(result.status).toBe(200);
        expect(result.body.readOnly).toBe(true);
        expect(updateUserMcpConnector).toHaveBeenCalledWith("u1", "c1", { readOnly: true }, {});
    });

    it("requires authentication before changing the mode", async () => {
        authState.allowed = false;
        expect((await request(app).patch("/user/mcp-connectors/c1").send({ readOnly: false })).status).toBe(401);
        expect(updateUserMcpConnector).not.toHaveBeenCalled();
    });
});
