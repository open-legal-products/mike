import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import type { Request, Response } from "express";

// Drives the connector OAuth return leg the way a browser does: the provider
// sends it to the callback, and if the callback relays elsewhere the browser
// follows. The real completion (state lookup, SDK code exchange, token write)
// runs against an in-memory database; only egress is mocked, so the test sees
// whether the backend ever reached the authorization server's token endpoint.

const harness = vi.hoisted(() => ({
    db: null as unknown,
    guardedFetch: vi.fn(),
}));

vi.mock("../../lib/supabase", () => ({
    createServerSupabase: vi.fn(() => harness.db),
}));

// A request is signed in as the user named in x-test-user, or signed out.
vi.mock("../../middleware/auth", () => ({
    requireAuth: (req: Request, res: Response, next: () => void) => {
        const userId = req.get("x-test-user");
        if (!userId) return void res.status(401).json({ detail: "Unauthorized" });
        res.locals.userId = userId;
        next();
    },
    requireMfaIfEnrolled: (_req: Request, _res: Response, next: () => void) =>
        next(),
}));

vi.mock("../../lib/mcp/client", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../lib/mcp/client")>();
    return {
        ...actual,
        guardedFetch: (input: unknown, init?: unknown) =>
            harness.guardedFetch(input, init),
        validateRemoteMcpUrl: async (url: string) => new URL(url).toString(),
    };
});

// The real completion, without the tool refresh that follows it (that would
// need a live MCP session). Arguments pass through unchanged, so this test
// exercises whatever the route hands the completion.
vi.mock("../../lib/mcpConnectors", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../lib/mcpConnectors")>();
    const { completeMcpConnectorOAuthAuthorization } = await vi.importActual<
        typeof import("../../lib/mcp/oauth")
    >("../../lib/mcp/oauth");
    return {
        ...actual,
        completeUserMcpConnectorOAuth: async (...args: unknown[]) => {
            const completed = await (
                completeMcpConnectorOAuthAuthorization as (
                    ...a: unknown[]
                ) => Promise<{ userId: string; connectorId: string }>
            )(...args);
            return { ...completed, connector: { id: completed.connectorId } };
        },
    };
});

import { app } from "../../app";
import { encryptString, stateHash } from "../../lib/mcp/client";
import { makeFakeOAuthDb } from "../../lib/mcp/__tests__/fakeOAuthDb";

const OWNER = "user-owner";
const OTHER = "user-other";
const CONNECTOR_ID = "22222222-2222-2222-2222-222222222222";
const STATE = "owner-pending-state";
const SERVER_URL = "https://mcp.example.test/mcp";
const AS = "https://auth.example.test";
const TOKEN_ENDPOINT = `${AS}/token`;
const FRONTEND = "https://app.mike.test";

let tokenRequests: string[] = [];

function serveProvider() {
    harness.guardedFetch.mockImplementation(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        const json = (value: unknown) =>
            new Response(JSON.stringify(value), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        if (url === SERVER_URL) {
            return new Response("", {
                status: 401,
                headers: {
                    "www-authenticate": `Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"`,
                },
            });
        }
        if (url === "https://mcp.example.test/.well-known/oauth-protected-resource/mcp") {
            return json({ resource: SERVER_URL, authorization_servers: [AS] });
        }
        if (url.startsWith(`${AS}/.well-known/`)) {
            return json({
                issuer: AS,
                authorization_endpoint: `${AS}/authorize`,
                token_endpoint: TOKEN_ENDPOINT,
                response_types_supported: ["code"],
                code_challenge_methods_supported: ["S256"],
            });
        }
        if (url === TOKEN_ENDPOINT && init?.method === "POST") {
            tokenRequests.push(String(init.body));
            return json({
                access_token: "issued-access-token",
                token_type: "Bearer",
                expires_in: 3600,
            });
        }
        return new Response("not found", { status: 404 });
    });
}

function seed(options: { expiresInMs?: number } = {}) {
    const config = encryptString(
        JSON.stringify({
            codeVerifier: "verifier",
            redirectUri: "https://api.mike.test/user/mcp-connectors/oauth/callback",
        }),
    );
    const fake = makeFakeOAuthDb({
        user_mcp_connectors: [
            {
                id: CONNECTOR_ID,
                user_id: OWNER,
                name: "Example",
                transport: "streamable_http",
                server_url: SERVER_URL,
                auth_type: "oauth",
                enabled: true,
                tool_policy: {},
                encrypted_auth_config: null,
                auth_config_iv: null,
                auth_config_tag: null,
            },
        ],
        user_mcp_oauth_states: [
            {
                id: "state-row",
                user_id: OWNER,
                connector_id: CONNECTOR_ID,
                state_hash: stateHash(STATE),
                encrypted_state_config: config.encrypted,
                state_config_iv: config.iv,
                state_config_tag: config.tag,
                expires_at: new Date(
                    Date.now() + (options.expiresInMs ?? 600_000),
                ).toISOString(),
            },
        ],
        // The client registered with the authorization server when the
        // owner started the flow.
        user_mcp_oauth_tokens: [
            { connector_id: CONNECTOR_ID, client_id: "registered-client" },
        ],
    });
    harness.db = fake.db;
    return fake;
}

/** The provider's redirect back to Mike, followed the way a browser would. */
async function returnFromProvider(signedInAs: string | null, query: string) {
    const withUser = (req: request.Test) =>
        signedInAs ? req.set("x-test-user", signedInAs) : req;
    const first = await withUser(
        request(app).get(`/user/mcp-connectors/oauth/callback?${query}`),
    );
    if (first.status !== 303) return first;
    const next = new URL(first.headers.location);
    expect(next.origin).toBe(FRONTEND);
    // The web app's /api gateway forwards to the backend path after /api.
    expect(next.pathname.startsWith("/api/")).toBe(true);
    return withUser(
        request(app).get(`${next.pathname.slice("/api".length)}${next.search}`),
    );
}

function accessTokenStored(fake: ReturnType<typeof seed>) {
    return fake
        .table("user_mcp_oauth_tokens")
        .some((row) => typeof row.encrypted_access_token === "string");
}

beforeEach(() => {
    tokenRequests = [];
    vi.stubEnv("MCP_CONNECTORS_ENCRYPTION_SECRET", "test-only-binding-secret");
    vi.stubEnv("FRONTEND_URL", FRONTEND);
    vi.stubEnv("API_PUBLIC_URL", "https://api.mike.test");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    serveProvider();
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    harness.guardedFetch.mockReset();
});

describe("connector OAuth completion is bound to the user who started it", () => {
    it("completes for the signed-in user who started the authorization", async () => {
        const fake = seed();

        const res = await returnFromProvider(OWNER, `state=${STATE}&code=good-code`);

        expect(res.status).toBe(200);
        expect(res.text).toContain("Authorization complete");
        expect(tokenRequests).toHaveLength(1);
        expect(tokenRequests[0]).toContain("code=good-code");
        expect(accessTokenStored(fake)).toBe(true);
        expect(fake.table("user_mcp_oauth_states")).toHaveLength(0);
    });

    it("does not complete for a different signed-in user", async () => {
        const fake = seed();

        const res = await returnFromProvider(OTHER, `state=${STATE}&code=other-code`);

        expect(tokenRequests).toEqual([]);
        expect(accessTokenStored(fake)).toBe(false);
        expect(res.status).toBe(400);
        // The owner's pending authorization is untouched.
        expect(fake.table("user_mcp_oauth_states")).toHaveLength(1);
    });

    it("takes the completing user from the session, not from the request", async () => {
        const fake = seed();

        for (const name of ["user", "user_id", "userId", "completingUserId"]) {
            const res = await request(app)
                .get(
                    `/user/mcp-connectors/oauth/finish?state=${STATE}&code=other-code&${name}=${OWNER}`,
                )
                .set("x-test-user", OTHER);
            expect(res.status).toBe(400);
        }

        expect(tokenRequests).toEqual([]);
        expect(accessTokenStored(fake)).toBe(false);
        expect(fake.table("user_mcp_oauth_states")).toHaveLength(1);
    });

    it("does not complete for a signed-out browser", async () => {
        const fake = seed();

        const res = await returnFromProvider(null, `state=${STATE}&code=other-code`);

        expect(tokenRequests).toEqual([]);
        expect(accessTokenStored(fake)).toBe(false);
        expect(res.status).toBe(401);
        expect(fake.table("user_mcp_oauth_states")).toHaveLength(1);
    });

    it("does not complete an expired authorization", async () => {
        const fake = seed({ expiresInMs: -1000 });

        const res = await returnFromProvider(OWNER, `state=${STATE}&code=good-code`);

        expect(res.status).toBe(400);
        expect(tokenRequests).toEqual([]);
        expect(accessTokenStored(fake)).toBe(false);
    });

    it("does not complete an authorization a second time", async () => {
        const fake = seed();
        await returnFromProvider(OWNER, `state=${STATE}&code=good-code`);
        fake.table("user_mcp_oauth_tokens")[0].encrypted_access_token = null;
        tokenRequests = [];

        const res = await returnFromProvider(OWNER, `state=${STATE}&code=replayed-code`);

        expect(res.status).toBe(400);
        expect(tokenRequests).toEqual([]);
        expect(accessTokenStored(fake)).toBe(false);
    });
});
