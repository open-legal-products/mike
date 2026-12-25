import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => vi.fn());

vi.mock("./client", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./client")>()),
    a2aFetch: fetchMock,
    validateA2aUrl: async (url: string) => {
        if (!url.startsWith("https://")) throw new Error("A2A agent URL must use HTTPS.");
        return new URL(url).toString();
    },
}));

import { cardOAuth } from "./client";
import {
    A2aOAuthSetupError,
    A2aSignInRequiredError,
    a2aAccessToken,
    completeA2aSignIn,
    isSignedIn,
    loadA2aOAuth,
    resolveA2aOAuthServer,
    saveA2aOAuthServer,
    setA2aOAuthClient,
    signOutOfA2aAgent,
    startA2aSignIn,
} from "./oauth";
import { A2aRemoteError } from "./client";
import type { Db } from "../supabase";

type Row = Record<string, unknown>;

/**
 * Just enough of supabase-js for these helpers: eq/gt/in/or filters,
 * select/insert/update/upsert/delete with returned rows, maybeSingle.
 */
function memoryDb() {
    const tables: Record<string, Row[]> = { user_a2a_agent_oauth: [], a2a_oauth_states: [] };
    const db = {
        from(table: string) {
            const rows = (tables[table] ??= []);
            const tests: ((row: Row) => boolean)[] = [];
            let op: "select" | "update" | "delete" | "insert" | "upsert" = "select";
            let values: Row = {};
            let returning = false;
            const matched = () => rows.filter((row) => tests.every((test) => test(row)));
            const run = () => {
                if (op === "insert") {
                    rows.push({ id: `row-${rows.length + 1}`, ...values });
                    return [values];
                }
                if (op === "upsert") {
                    const existing = rows.find((row) => row.agent_id === values.agent_id);
                    if (existing) Object.assign(existing, values);
                    else rows.push({ ...values });
                    return [values];
                }
                const found = matched();
                if (op === "update") for (const row of found) Object.assign(row, values);
                if (op === "delete") for (const row of found) rows.splice(rows.indexOf(row), 1);
                return found.map((row) => ({ ...row }));
            };
            const query: Record<string, unknown> = {
                select: () => ((returning = true), query),
                insert: (next: Row) => ((op = "insert"), (values = next), query),
                upsert: (next: Row) => ((op = "upsert"), (values = next), query),
                update: (next: Row) => ((op = "update"), (values = next), query),
                delete: () => ((op = "delete"), query),
                eq: (key: string, value: unknown) => (tests.push((row) => row[key] === value), query),
                is: (key: string, value: unknown) => (tests.push((row) => (row[key] ?? null) === value), query),
                gt: (key: string, value: string) => (tests.push((row) => String(row[key]) > value), query),
                in: (key: string, list: unknown[]) => (tests.push((row) => list.includes(row[key])), query),
                or: (expression: string) => {
                    // refresh_lease_until.is.null,refresh_lease_until.lt.<iso>
                    const at = expression.split(".lt.")[1];
                    tests.push((row) => row.refresh_lease_until == null || String(row.refresh_lease_until) < at);
                    return query;
                },
                maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
                then: (resolve: (value: unknown) => unknown) => {
                    const data = run();
                    return Promise.resolve({ data: returning || op === "select" ? data : null, error: null }).then(resolve);
                },
            };
            return query;
        },
    };
    return Object.assign(db as unknown as Db, { tables });
}

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const ISSUER = "https://idp.example/identity";
const METADATA = {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/connect/authorize`,
    token_endpoint: `${ISSUER}/connect/token`,
    code_challenge_methods_supported: ["S256"],
};
const CARD_OAUTH = { metadataUrl: `${ISSUER}/.well-known/openid-configuration`, scopes: ["lt.agents", "offline_access"] };
const REDIRECT = "https://mike.example/api/a2a/oauth/callback";

/** A fake authorization server: discovery, token grants, and registration. */
function authorizationServer(
    options: { metadata?: Record<string, unknown>; token?: (form: URLSearchParams) => Response | undefined } = {},
) {
    const tokenRequests: URLSearchParams[] = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/.well-known/openid-configuration")) return json(options.metadata ?? METADATA);
        if (url === METADATA.token_endpoint) {
            const form = new URLSearchParams(String(init?.body));
            tokenRequests.push(form);
            return (
                options.token?.(form) ??
                json({
                    access_token: `access-${tokenRequests.length}`,
                    refresh_token: `refresh-${tokenRequests.length}`,
                    token_type: "Bearer",
                    expires_in: 3600,
                })
            );
        }
        return json({ error: "not found" }, 404);
    });
    return { tokenRequests };
}

/** The agent's sign-in server, with the client the person entered (Mike's client "mike"). */
async function agentWithClient(
    db: ReturnType<typeof memoryDb>,
    client: { clientId: string; clientSecret?: string | null } | null = { clientId: "mike" },
) {
    await saveA2aOAuthServer(db, "agent-1", await resolveA2aOAuthServer(CARD_OAUTH));
    if (client) await setA2aOAuthClient(db, "agent-1", client);
}

async function signedInAgent(db: ReturnType<typeof memoryDb>, client?: { clientId: string; clientSecret?: string | null }) {
    await agentWithClient(db, client);
    const { authorizationUrl } = await startA2aSignIn(db, { userId: "user-1", agentId: "agent-1", redirectUri: REDIRECT });
    const state = new URL(authorizationUrl).searchParams.get("state") ?? "";
    await completeA2aSignIn(db, { userId: "user-1", state, code: "the-code" });
    return { authorizationUrl, state };
}

beforeEach(() => {
    vi.stubEnv("MCP_CONNECTORS_ENCRYPTION_SECRET", "test-secret-for-a2a-oauth");
    fetchMock.mockReset();
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
});

describe("cardOAuth", () => {
    it("reads the authorization-code scheme a card requires, with offline_access when offered", () => {
        expect(
            cardOAuth({
                securitySchemes: {
                    septeo: {
                        oauth2SecurityScheme: {
                            flows: {
                                authorizationCode: {
                                    authorizationUrl: `${ISSUER}/connect/authorize`,
                                    tokenUrl: `${ISSUER}/connect/token`,
                                    scopes: { "lt.agents": "", "lt.lrapi": "", offline_access: "" },
                                },
                            },
                            oauth2MetadataUrl: CARD_OAUTH.metadataUrl,
                        },
                    },
                },
                securityRequirements: [{ schemes: { septeo: { list: ["lt.agents"] } } }],
            }),
        ).toEqual({
            metadataUrl: CARD_OAUTH.metadataUrl,
            authorizationUrl: `${ISSUER}/connect/authorize`,
            tokenUrl: `${ISSUER}/connect/token`,
            scopes: ["lt.agents", "offline_access"],
        });
    });

    it("reads an OpenID Connect scheme, and ignores bearer-only and client-credentials cards", () => {
        expect(
            cardOAuth({ securitySchemes: { oidc: { openIdConnectSecurityScheme: { openIdConnectUrl: CARD_OAUTH.metadataUrl } } } }),
        ).toEqual({ metadataUrl: CARD_OAUTH.metadataUrl, scopes: ["offline_access"] });
        expect(cardOAuth({ securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } } })).toBeUndefined();
        expect(
            cardOAuth({
                securitySchemes: { m2m: { oauth2SecurityScheme: { flows: { clientCredentials: { tokenUrl: METADATA.token_endpoint } } } } },
            }),
        ).toBeUndefined();
        expect(cardOAuth({})).toBeUndefined();
    });
});

describe("resolveA2aOAuthServer", () => {
    it("takes the endpoints from the server's metadata and refuses one without PKCE S256", async () => {
        authorizationServer();
        await expect(resolveA2aOAuthServer(CARD_OAUTH)).resolves.toEqual({
            issuer: ISSUER,
            issuerFromMetadata: true,
            authorizationEndpoint: METADATA.authorization_endpoint,
            tokenEndpoint: METADATA.token_endpoint,
            registrationEndpoint: null,
            scope: "lt.agents offline_access",
        });
        authorizationServer({ metadata: { ...METADATA, code_challenge_methods_supported: ["plain"] } });
        await expect(resolveA2aOAuthServer(CARD_OAUTH)).rejects.toThrow(/PKCE/);
    });

    it("refuses metadata that names another issuer than the one it was read from", async () => {
        authorizationServer({ metadata: { ...METADATA, issuer: "https://evil.example" } });
        await expect(resolveA2aOAuthServer(CARD_OAUTH)).rejects.toThrow(/names itself differently/);
        // RFC 8414's form: the well-known path before the issuer's path.
        fetchMock.mockImplementation(async () => json(METADATA));
        await expect(
            resolveA2aOAuthServer({
                metadataUrl: "https://idp.example/.well-known/oauth-authorization-server/identity",
                scopes: [],
            }),
        ).resolves.toMatchObject({ issuer: ISSUER });
    });

    it("marks an issuer derived from the card's token URL, which no sign-in answer is compared with", async () => {
        const { tokenRequests } = authorizationServer();
        const server = await resolveA2aOAuthServer({
            authorizationUrl: METADATA.authorization_endpoint,
            tokenUrl: METADATA.token_endpoint,
            scopes: ["lt.agents"],
        });
        expect(server).toMatchObject({ issuer: "https://idp.example", issuerFromMetadata: false });
        const db = memoryDb();
        await saveA2aOAuthServer(db, "agent-1", server);
        await setA2aOAuthClient(db, "agent-1", { clientId: "mike" });
        const { authorizationUrl } = await startA2aSignIn(db, { userId: "user-1", agentId: "agent-1", redirectUri: REDIRECT });
        const state = new URL(authorizationUrl).searchParams.get("state") ?? "";
        // The server's real issuer has a path the card did not say.
        await completeA2aSignIn(db, { userId: "user-1", state, code: "c", iss: ISSUER });
        expect(isSignedIn(await loadA2aOAuth(db, "agent-1"))).toBe(true);
        expect(tokenRequests).toHaveLength(1);
    });

    it("keeps the person's client when the endpoints move, and drops it with the issuer", async () => {
        authorizationServer();
        const db = memoryDb();
        await signedInAgent(db, { clientId: "mike", clientSecret: "s3cret" });
        const server = await resolveA2aOAuthServer(CARD_OAUTH);
        await saveA2aOAuthServer(db, "agent-1", { ...server, tokenEndpoint: `${ISSUER}/connect/token2` });
        const moved = await loadA2aOAuth(db, "agent-1");
        expect(moved).toMatchObject({ client_source: "provided", client_id: "mike" });
        expect(isSignedIn(moved)).toBe(false);
        // Another issuer: its secret must not go there.
        await saveA2aOAuthServer(db, "agent-1", { ...server, issuer: "https://other.example" });
        expect(await loadA2aOAuth(db, "agent-1")).toMatchObject({ client_source: null, client_id: null, encrypted_client_secret: null });
    });
});

describe("setA2aOAuthClient", () => {
    it("keeps the secret encrypted, and ends the sign-in only for another client", async () => {
        authorizationServer();
        const db = memoryDb();
        await signedInAgent(db, { clientId: "mike", clientSecret: "s3cret" });
        const row = await loadA2aOAuth(db, "agent-1");
        expect(row?.encrypted_client_secret).toBeTruthy();
        expect(JSON.stringify(row)).not.toContain("s3cret");

        // The same client ID, secret left alone: still signed in.
        await setA2aOAuthClient(db, "agent-1", { clientId: "mike" });
        expect(isSignedIn(await loadA2aOAuth(db, "agent-1"))).toBe(true);
        expect((await loadA2aOAuth(db, "agent-1"))?.encrypted_client_secret).toBeTruthy();

        // Another client: the grant the old one issued is gone, and so is
        // the old client's secret.
        await setA2aOAuthClient(db, "agent-1", { clientId: "mike-2" });
        expect(isSignedIn(await loadA2aOAuth(db, "agent-1"))).toBe(false);
        expect(await loadA2aOAuth(db, "agent-1")).toMatchObject({ client_id: "mike-2", encrypted_client_secret: null });

        // None: Mike registers itself next time.
        await setA2aOAuthClient(db, "agent-1", null);
        expect(await loadA2aOAuth(db, "agent-1")).toMatchObject({ client_source: null, client_id: null });
    });
});

describe("sign-in", () => {
    it("sends the person to the server with the client they entered, PKCE S256 and the scopes", async () => {
        authorizationServer();
        const db = memoryDb();
        await agentWithClient(db, { clientId: "mike", clientSecret: "s3cret" });
        const { authorizationUrl } = await startA2aSignIn(db, { userId: "user-1", agentId: "agent-1", redirectUri: REDIRECT });
        const url = new URL(authorizationUrl);
        expect(url.origin + url.pathname).toBe(METADATA.authorization_endpoint);
        expect(Object.fromEntries(url.searchParams)).toMatchObject({
            response_type: "code",
            client_id: "mike",
            redirect_uri: REDIRECT,
            scope: "lt.agents offline_access",
            code_challenge_method: "S256",
        });
        // Only the state's hash is kept, and the verifier only encrypted.
        const [stored] = db.tables.a2a_oauth_states;
        expect(stored.state_hash).toBe(createHash("sha256").update(url.searchParams.get("state") ?? "").digest("hex"));
        expect(JSON.stringify(stored)).not.toContain(url.searchParams.get("state"));
        expect(url.searchParams.get("client_secret")).toBeNull();
    });

    it("sends a confidential client's secret only to the token endpoint", async () => {
        const { tokenRequests } = authorizationServer();
        const db = memoryDb();
        await signedInAgent(db, { clientId: "mike", clientSecret: "s3cret" });
        expect(tokenRequests[0].get("client_id")).toBe("mike");
        expect(tokenRequests[0].get("client_secret")).toBe("s3cret");
    });

    it("registers Mike anew for each sign-in, and keeps the old client until the new sign-in completes", async () => {
        const db = memoryDb();
        let registered = 0;
        fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
            if (url.endsWith("/.well-known/openid-configuration"))
                return json({ ...METADATA, registration_endpoint: `${ISSUER}/register` });
            if (url === `${ISSUER}/register`) {
                expect(JSON.parse(String(init?.body))).toMatchObject({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" });
                registered += 1;
                return json({ client_id: `registered-${registered}` }, 201);
            }
            if (url === METADATA.token_endpoint) {
                const form = new URLSearchParams(String(init?.body));
                return json({ access_token: `access-for-${form.get("client_id")}`, token_type: "Bearer", expires_in: 3600 });
            }
            return json({}, 404);
        });
        await saveA2aOAuthServer(db, "agent-1", await resolveA2aOAuthServer(CARD_OAUTH));
        const signIn = async () => {
            const { authorizationUrl } = await startA2aSignIn(db, { userId: "user-1", agentId: "agent-1", redirectUri: REDIRECT });
            return new URL(authorizationUrl).searchParams;
        };
        const first = await signIn();
        expect(first.get("client_id")).toBe("registered-1");
        // Nothing is saved before the sign-in completes.
        expect((await loadA2aOAuth(db, "agent-1"))?.client_id).toBeNull();
        await completeA2aSignIn(db, { userId: "user-1", state: first.get("state") ?? "", code: "c1" });
        expect(await loadA2aOAuth(db, "agent-1")).toMatchObject({ client_source: "registered", client_id: "registered-1" });

        // The server may have forgotten registered-1: a new sign-in uses a new client.
        const second = await signIn();
        expect(second.get("client_id")).toBe("registered-2");
        // The grant in use keeps its own client until the new sign-in completes.
        expect((await loadA2aOAuth(db, "agent-1"))?.client_id).toBe("registered-1");
        await completeA2aSignIn(db, { userId: "user-1", state: second.get("state") ?? "", code: "c2" });
        expect((await loadA2aOAuth(db, "agent-1"))?.client_id).toBe("registered-2");
        expect(await a2aAccessToken(db, "agent-1")).toBe("access-for-registered-2");
    });

    it("says so when Mike has no client at the sign-in server", async () => {
        const bare = memoryDb();
        authorizationServer();
        await saveA2aOAuthServer(bare, "agent-2", await resolveA2aOAuthServer(CARD_OAUTH));
        await expect(
            startA2aSignIn(bare, { userId: "user-1", agentId: "agent-2", redirectUri: REDIRECT }),
        ).rejects.toBeInstanceOf(A2aOAuthSetupError);
    });

    it("exchanges the code once, for the person who started it, and keeps the tokens encrypted", async () => {
        const { tokenRequests } = authorizationServer();
        const db = memoryDb();
        const { state, authorizationUrl } = await signedInAgent(db);
        expect(tokenRequests[0].get("grant_type")).toBe("authorization_code");
        expect(tokenRequests[0].get("code")).toBe("the-code");
        expect(tokenRequests[0].get("code_verifier")).toBeTruthy();
        const challenge = new URL(authorizationUrl).searchParams.get("code_challenge");
        expect(createHash("sha256").update(tokenRequests[0].get("code_verifier") ?? "").digest("base64url")).toBe(challenge);
        const row = await loadA2aOAuth(db, "agent-1");
        expect(isSignedIn(row)).toBe(true);
        expect(JSON.stringify(row)).not.toContain("access-1");
        expect(JSON.stringify(row)).not.toContain("refresh-1");
        // The state is used up.
        await expect(completeA2aSignIn(db, { userId: "user-1", state, code: "again" })).rejects.toThrow(/expired|used/);
    });

    it("refuses a sign-in whose client changed while the code was exchanged, and marks the agent used on success", async () => {
        const db = memoryDb();
        db.tables.user_a2a_agents = [{ id: "agent-1", updated_at: "2020-01-01T00:00:00.000Z" }];
        let changeClient = true;
        authorizationServer({
            token: () => {
                if (!changeClient) return undefined;
                // The person enters another client while the exchange runs.
                const row = db.tables.user_a2a_agent_oauth[0];
                row.client_id = "other";
                return undefined;
            },
        });
        await agentWithClient(db);
        const start = async () =>
            new URL((await startA2aSignIn(db, { userId: "user-1", agentId: "agent-1", redirectUri: REDIRECT })).authorizationUrl)
                .searchParams.get("state") ?? "";
        await expect(completeA2aSignIn(db, { userId: "user-1", state: await start(), code: "c" })).rejects.toThrow(
            /client .* changed/,
        );
        expect(isSignedIn(await loadA2aOAuth(db, "agent-1"))).toBe(false);
        expect(db.tables.user_a2a_agents[0].updated_at).toBe("2020-01-01T00:00:00.000Z");

        changeClient = false;
        db.tables.user_a2a_agent_oauth[0].client_id = "mike";
        await completeA2aSignIn(db, { userId: "user-1", state: await start(), code: "c" });
        expect(isSignedIn(await loadA2aOAuth(db, "agent-1"))).toBe(true);
        expect(db.tables.user_a2a_agents[0].updated_at).not.toBe("2020-01-01T00:00:00.000Z");
    });

    it("refuses another person's state and an answer from another issuer", async () => {
        authorizationServer();
        const db = memoryDb();
        await agentWithClient(db);
        const start = () => startA2aSignIn(db, { userId: "user-1", agentId: "agent-1", redirectUri: REDIRECT });
        let state = new URL((await start()).authorizationUrl).searchParams.get("state") ?? "";
        await expect(completeA2aSignIn(db, { userId: "user-2", state, code: "c" })).rejects.toBeInstanceOf(A2aRemoteError);
        state = new URL((await start()).authorizationUrl).searchParams.get("state") ?? "";
        await expect(
            completeA2aSignIn(db, { userId: "user-1", state, code: "c", iss: "https://evil.example" }),
        ).rejects.toThrow(/another server/);
        expect(isSignedIn(await loadA2aOAuth(db, "agent-1"))).toBe(false);
    });
});

describe("a2aAccessToken", () => {
    it("uses the stored token while it is fresh, and refreshes it shortly before it expires", async () => {
        const { tokenRequests } = authorizationServer();
        const db = memoryDb();
        await signedInAgent(db);
        await expect(a2aAccessToken(db, "agent-1")).resolves.toBe("access-1");
        expect(tokenRequests).toHaveLength(1);

        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 3600_000 - 30_000);
        await expect(a2aAccessToken(db, "agent-1")).resolves.toBe("access-2");
        expect(tokenRequests[1].get("grant_type")).toBe("refresh_token");
        expect(tokenRequests[1].get("refresh_token")).toBe("refresh-1");
        expect(tokenRequests[1].get("client_id")).toBe("mike");
        // The rotated refresh token is the one used next time.
        vi.setSystemTime(Date.now() + 3600_000);
        await a2aAccessToken(db, "agent-1");
        expect(tokenRequests[2].get("refresh_token")).toBe("refresh-2");
    });

    it("renews a token the agent refused before it expired, but uses one already renewed", async () => {
        const { tokenRequests } = authorizationServer();
        const db = memoryDb();
        await signedInAgent(db);
        await expect(a2aAccessToken(db, "agent-1", { rejected: "access-1" })).resolves.toBe("access-2");
        expect(tokenRequests[1].get("grant_type")).toBe("refresh_token");
        // Another caller saw access-1 refused too: the renewed token is used as is.
        await expect(a2aAccessToken(db, "agent-1", { rejected: "access-1" })).resolves.toBe("access-2");
        expect(tokenRequests).toHaveLength(2);
    });

    it("refreshes once when two callers need a new token at the same time", async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const db = memoryDb();
        const { tokenRequests } = authorizationServer();
        await signedInAgent(db);
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 3600_000);
        const plain = fetchMock.getMockImplementation();
        fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
            if (url === METADATA.token_endpoint) await gate;
            return plain?.(url, init);
        });
        const first = a2aAccessToken(db, "agent-1");
        const second = a2aAccessToken(db, "agent-1");
        await new Promise((resolve) => setImmediate(resolve));
        release();
        await expect(first).resolves.toBe("access-2");
        await expect(second).resolves.toBe("access-2");
        expect(tokenRequests.filter((form) => form.get("grant_type") === "refresh_token")).toHaveLength(1);
    });

    it("signs the person out when the refresh is refused, and only retries a server that is down", async () => {
        const db = memoryDb();
        let refusal: Response = json({ error: "temporarily_unavailable" }, 503);
        // The code exchange gets the server's ordinary answer; refreshes get `refusal`.
        authorizationServer({ token: (form) => (form.get("grant_type") === "refresh_token" ? refusal : undefined) });
        await signedInAgent(db);
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 3600_000);

        await expect(a2aAccessToken(db, "agent-1")).rejects.toBeInstanceOf(A2aRemoteError);
        expect(isSignedIn(await loadA2aOAuth(db, "agent-1"))).toBe(true);
        expect((await loadA2aOAuth(db, "agent-1"))?.refresh_lease_until).toBeNull();

        // A proxy's 403 or a 404 while the server deploys is not a refusal.
        for (const status of [403, 404]) {
            refusal = json({ error: "invalid_grant" }, status);
            await expect(a2aAccessToken(db, "agent-1")).rejects.toBeInstanceOf(A2aRemoteError);
            expect(isSignedIn(await loadA2aOAuth(db, "agent-1"))).toBe(true);
        }

        refusal = json({ error: "invalid_grant" }, 400);
        await expect(a2aAccessToken(db, "agent-1")).rejects.toBeInstanceOf(A2aSignInRequiredError);
        expect(isSignedIn(await loadA2aOAuth(db, "agent-1"))).toBe(false);
    });

    it("keeps a sign-in the person made while a refresh was running", async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const db = memoryDb();
        authorizationServer({
            token: (form) =>
                form.get("grant_type") === "refresh_token" ? json({ error: "invalid_grant" }, 400) : undefined,
        });
        await signedInAgent(db);
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 3600_000);
        const plain = fetchMock.getMockImplementation();
        fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
            if (url === METADATA.token_endpoint && String(init?.body).includes("refresh_token")) await gate;
            return plain?.(url, init);
        });
        const refreshing = a2aAccessToken(db, "agent-1");
        await new Promise((resolve) => setImmediate(resolve));
        // The person signs in again before the old refresh token is refused.
        const { authorizationUrl } = await startA2aSignIn(db, { userId: "user-1", agentId: "agent-1", redirectUri: REDIRECT });
        const state = new URL(authorizationUrl).searchParams.get("state") ?? "";
        await completeA2aSignIn(db, { userId: "user-1", state, code: "again" });
        release();
        await expect(refreshing).rejects.toBeInstanceOf(A2aSignInRequiredError);
        expect(isSignedIn(await loadA2aOAuth(db, "agent-1"))).toBe(true);
    });

    it("does not hand out a renewed token when the person signed out while it was renewed", async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => (release = resolve));
        const db = memoryDb();
        authorizationServer();
        await signedInAgent(db);
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 3600_000);
        const plain = fetchMock.getMockImplementation();
        fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
            if (url === METADATA.token_endpoint && String(init?.body).includes("refresh_token")) await gate;
            return plain?.(url, init);
        });
        const refreshing = a2aAccessToken(db, "agent-1");
        await new Promise((resolve) => setImmediate(resolve));
        await signOutOfA2aAgent(db, "agent-1");
        release();
        await expect(refreshing).rejects.toBeInstanceOf(A2aSignInRequiredError);
        expect(isSignedIn(await loadA2aOAuth(db, "agent-1"))).toBe(false);
    });

    it("asks for a sign-in when there is none", async () => {
        const db = memoryDb();
        authorizationServer();
        await agentWithClient(db);
        await expect(a2aAccessToken(db, "agent-1")).rejects.toBeInstanceOf(A2aSignInRequiredError);
    });
});
