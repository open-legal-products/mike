// Signing a person in to a remote A2A agent with OAuth 2.0, so Mike can keep
// calling it for them: the authorization-code flow with PKCE, and a refresh
// token (offline_access) that renews the access token before it expires.
//
// Where the person signs in comes from the agent's card (lib/a2a/client.ts,
// cardOAuth). The client Mike is at that authorization server is the one the
// person entered with the agent (a client ID, and a secret for a
// confidential client), or else one Mike registers itself (RFC 7591), anew
// for each sign-in.
//
// Tokens are encrypted like connector credentials and only ever sent to the
// agent's endpoint. A refresh token may be good for one use only, so one
// process at a time refreshes, under a short lease on the row.
import crypto, { randomUUID } from "node:crypto";
import { AppError } from "../appError";
import { log } from "../log";
import { base64Url, decryptString, encryptString, stateHash } from "../mcp/client";
import type { Db } from "../supabase";
import { A2aRemoteError, a2aFetch, readCapped, validateA2aUrl, type CardOAuth } from "./client";

export const A2A_OAUTH_STATE_TTL_MS = 10 * 60_000;
/** An access token this close to expiry is refreshed before use. */
const REFRESH_MARGIN_MS = 60_000;
const LEASE_MS = 60_000;
/** How long a caller waits for another process's refresh. */
const LEASE_WAIT_MS = 15_000;
const LEASE_POLL_MS = 500;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_METADATA_BYTES = 256 * 1024;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;

const OAUTH_COLUMNS =
    "agent_id, issuer, issuer_from_metadata, authorization_endpoint, token_endpoint, registration_endpoint, scope, client_source, client_id, encrypted_client_secret, client_secret_iv, client_secret_tag, grant_id, encrypted_access_token, access_token_iv, access_token_tag, encrypted_refresh_token, refresh_token_iv, refresh_token_tag, expires_at, refresh_lease_until, signed_in_at, created_at, updated_at";

export type A2aOAuthRow = {
    agent_id: string;
    issuer: string;
    /** The issuer came from discovery metadata, so `iss` is checked against it. */
    issuer_from_metadata: boolean;
    authorization_endpoint: string;
    token_endpoint: string;
    registration_endpoint: string | null;
    scope: string;
    client_source: "provided" | "registered" | null;
    client_id: string | null;
    encrypted_client_secret: string | null;
    client_secret_iv: string | null;
    client_secret_tag: string | null;
    grant_id: string | null;
    encrypted_access_token: string | null;
    access_token_iv: string | null;
    access_token_tag: string | null;
    encrypted_refresh_token: string | null;
    refresh_token_iv: string | null;
    refresh_token_tag: string | null;
    expires_at: string | null;
    refresh_lease_until: string | null;
    signed_in_at: string | null;
    created_at: string;
    updated_at: string;
};

/** The person has to sign in to the agent (again) before Mike can call it. */
export class A2aSignInRequiredError extends AppError {
    code = "a2a_sign_in_required";
    constructor(message = "Sign in to this agent again in Settings > Automation.") {
        super("a2a.sign_in_required", message);
    }
}

/** Mike has no client at the agent's authorization server. */
export class A2aOAuthSetupError extends AppError {
    code = "a2a_oauth_client_missing";
    constructor(issuer: string) {
        super(
            "a2a.oauth_setup",
            `${hostOf(issuer)} does not let Mike register itself. Ask its administrator for a client for Mike, then enter its client ID in the agent's settings.`,
        );
    }
}

function hostOf(url: string): string {
    try {
        return new URL(url).host;
    } catch {
        return "the agent's sign-in server";
    }
}

const iso = (ms: number) => new Date(ms).toISOString();

function sealed(value: string | null | undefined, prefix: string): Record<string, string | null> {
    if (!value)
        return {
            [`encrypted_${prefix}`]: null,
            [`${prefix}_iv`]: null,
            [`${prefix}_tag`]: null,
        };
    const box = encryptString(value);
    return {
        [`encrypted_${prefix}`]: box.encrypted,
        [`${prefix}_iv`]: box.iv,
        [`${prefix}_tag`]: box.tag,
    };
}

function sameIssuer(a: string, b: string): boolean {
    return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

// ---------------------------------------------------------------------------
// The authorization server
// ---------------------------------------------------------------------------

export type A2aOAuthServer = {
    issuer: string;
    /** False when Mike derived the issuer from the card's token URL. */
    issuerFromMetadata: boolean;
    authorizationEndpoint: string;
    tokenEndpoint: string;
    registrationEndpoint: string | null;
    scope: string;
};

async function fetchJson(
    url: string,
    maxBytes: number,
    init: RequestInit = {},
): Promise<{ status: number; body: unknown }> {
    const checked = await validateA2aUrl(url);
    const response = await a2aFetch(checked, {
        ...init,
        headers: {
            accept: "application/json",
            ...(init.headers as Record<string, string> | undefined),
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await readCapped(response, maxBytes).catch((error) => {
        if (!response.ok) return "";
        throw error;
    });
    let body: unknown = null;
    try {
        body = text ? JSON.parse(text) : null;
    } catch {
        body = null;
    }
    return { status: response.status, body };
}

function metadataString(meta: Record<string, unknown>, key: string): string | undefined {
    const value = meta[key];
    return typeof value === "string" && value.trim() && value.length <= 2048 ? value.trim() : undefined;
}

/**
 * Where an issuer's metadata may be published: OpenID Connect discovery
 * (issuer + /.well-known/openid-configuration) or RFC 8414 (the well-known
 * path inserted between the issuer's origin and its path).
 */
function metadataUrlsFor(issuer: string): string[] | null {
    let parsed: URL;
    try {
        parsed = new URL(issuer);
    } catch {
        return null;
    }
    if (parsed.search || parsed.hash) return null;
    const path = parsed.pathname.replace(/\/+$/, "");
    return [
        `${parsed.origin}${path}/.well-known/openid-configuration`,
        `${parsed.origin}/.well-known/oauth-authorization-server${path}`,
        `${parsed.origin}/.well-known/openid-configuration${path}`,
    ];
}

/** Read and check an RFC 8414 / OpenID Connect discovery document. */
async function readMetadata(url: string): Promise<Omit<A2aOAuthServer, "scope">> {
    const { status, body } = await fetchJson(url, MAX_METADATA_BYTES);
    if (status < 200 || status >= 300 || !body || typeof body !== "object")
        throw new A2aRemoteError("The agent's sign-in server could not be read.");
    const meta = body as Record<string, unknown>;
    const issuer = metadataString(meta, "issuer");
    const authorizationEndpoint = metadataString(meta, "authorization_endpoint");
    const tokenEndpoint = metadataString(meta, "token_endpoint");
    if (!issuer || !authorizationEndpoint || !tokenEndpoint)
        throw new A2aRemoteError("The agent's sign-in server does not describe itself completely.");
    // The metadata must be the issuer's own (RFC 8414 section 3.3), or a
    // card could name one server and point its sign-in at another.
    const fetchedFrom = new URL(url).href.replace(/\/+$/, "");
    if (!metadataUrlsFor(issuer)?.some((candidate) => candidate === fetchedFrom))
        throw new A2aRemoteError("The agent's sign-in server names itself differently than its address.");
    const methods = meta.code_challenge_methods_supported;
    if (Array.isArray(methods) && !methods.includes("S256"))
        throw new A2aRemoteError("The agent's sign-in server does not support PKCE (S256), which Mike requires.");
    const registration = metadataString(meta, "registration_endpoint");
    return {
        issuer,
        issuerFromMetadata: true,
        authorizationEndpoint: await validateA2aUrl(authorizationEndpoint),
        tokenEndpoint: await validateA2aUrl(tokenEndpoint),
        registrationEndpoint: registration ? await validateA2aUrl(registration) : null,
    };
}

function mergedScope(...lists: (string | string[] | undefined)[]): string {
    const scopes = lists.flatMap((list) => (Array.isArray(list) ? list : (list ?? "").split(/\s+/))).filter(Boolean);
    return [...new Set(scopes)].join(" ").slice(0, 2000);
}

/** Where a person signs in for an agent whose card asks for OAuth. */
export async function resolveA2aOAuthServer(oauth: CardOAuth): Promise<A2aOAuthServer> {
    let server: Omit<A2aOAuthServer, "scope">;
    if (oauth.metadataUrl) server = await readMetadata(oauth.metadataUrl);
    else if (oauth.authorizationUrl && oauth.tokenUrl)
        server = {
            issuer: new URL(oauth.tokenUrl).origin,
            issuerFromMetadata: false,
            authorizationEndpoint: await validateA2aUrl(oauth.authorizationUrl),
            tokenEndpoint: await validateA2aUrl(oauth.tokenUrl),
            registrationEndpoint: null,
        };
    else throw new A2aRemoteError("The agent's card names no sign-in server Mike can use.");
    return { ...server, scope: mergedScope(oauth.scopes) };
}

/**
 * Keep the agent's sign-in server. A different server (or endpoint) than
 * before ends the current sign-in and the client Mike registered there; a
 * client the person entered is kept unless the issuer changed, so its
 * secret is never sent to another server.
 */
export async function saveA2aOAuthServer(db: Db, agentId: string, server: A2aOAuthServer): Promise<void> {
    const current = await loadA2aOAuth(db, agentId);
    const moved =
        current &&
        (!sameIssuer(current.issuer, server.issuer) ||
            current.token_endpoint !== server.tokenEndpoint ||
            current.authorization_endpoint !== server.authorizationEndpoint);
    const issuerChanged = !!current && !sameIssuer(current.issuer, server.issuer);
    const dropClient = !current || issuerChanged || (moved && current.client_source !== "provided");
    const row = {
        agent_id: agentId,
        issuer: server.issuer,
        issuer_from_metadata: server.issuerFromMetadata,
        authorization_endpoint: server.authorizationEndpoint,
        token_endpoint: server.tokenEndpoint,
        registration_endpoint: server.registrationEndpoint,
        scope: server.scope,
        updated_at: iso(Date.now()),
        ...(moved || !current ? signedOut() : {}),
        ...(dropClient
            ? {
                  client_source: null,
                  client_id: null,
                  ...sealed(null, "client_secret"),
              }
            : {}),
    };
    const { error } = await db.from("user_a2a_agent_oauth").upsert(row, { onConflict: "agent_id" });
    if (error) throw error;
}

function signedOut() {
    return {
        grant_id: null,
        ...sealed(null, "access_token"),
        ...sealed(null, "refresh_token"),
        expires_at: null,
        refresh_lease_until: null,
        signed_in_at: null,
    };
}

/**
 * Keep the client the person entered for the agent's sign-in server (null:
 * none, Mike registers itself). A different client ends the sign-in, which
 * the old client issued. `clientSecret` undefined keeps the stored secret
 * for the same client ID; a new client ID without one has no secret.
 */
export async function setA2aOAuthClient(
    db: Db,
    agentId: string,
    client: { clientId: string; clientSecret?: string | null } | null,
): Promise<void> {
    const current = await loadA2aOAuth(db, agentId);
    if (!current) throw new A2aRemoteError("This agent does not take a sign-in.");
    const sameId = current.client_source === "provided" && current.client_id === client?.clientId;
    if (client && sameId && client.clientSecret === undefined) return;
    if (!client && current.client_source !== "provided") return;
    const update = client
        ? {
              client_source: "provided" as const,
              client_id: client.clientId,
              // The old client's secret never goes with a new client ID.
              ...(client.clientSecret === undefined && sameId
                  ? {}
                  : sealed(client.clientSecret ?? null, "client_secret")),
          }
        : { client_source: null, client_id: null, ...sealed(null, "client_secret") };
    const { error } = await db
        .from("user_a2a_agent_oauth")
        .update({ ...update, ...(sameId ? {} : signedOut()), updated_at: iso(Date.now()) })
        .eq("agent_id", agentId);
    if (error) throw error;
}

/** Forget the agent's sign-in server, sign-in and client: its card no longer asks for one. */
export async function forgetA2aOAuth(db: Db, agentId: string): Promise<void> {
    const { error } = await db.from("user_a2a_agent_oauth").delete().eq("agent_id", agentId);
    if (error) throw error;
}

export async function loadA2aOAuth(db: Db, agentId: string): Promise<A2aOAuthRow | null> {
    const { data, error } = await db
        .from("user_a2a_agent_oauth")
        .select(OAUTH_COLUMNS)
        .eq("agent_id", agentId)
        .maybeSingle();
    if (error) throw error;
    return (data as A2aOAuthRow | null) ?? null;
}

/** Whether the person is signed in to the agent: Mike holds a token for them. */
export function isSignedIn(row: Pick<A2aOAuthRow, "encrypted_access_token" | "grant_id"> | null): boolean {
    return !!row?.encrypted_access_token && !!row.grant_id;
}

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------

type ClientCredentials = {
    source: "provided" | "registered";
    clientId: string;
    clientSecret: string | null;
};

function storedClient(row: A2aOAuthRow): ClientCredentials | null {
    if (row.client_source && row.client_id)
        return {
            source: row.client_source,
            clientId: row.client_id,
            clientSecret: decryptString(row.encrypted_client_secret, row.client_secret_iv, row.client_secret_tag),
        };
    return null;
}

/** RFC 7591: Mike registers itself for this redirect URI. */
async function registerClient(row: A2aOAuthRow, redirectUri: string): Promise<ClientCredentials> {
    if (!row.registration_endpoint) throw new A2aOAuthSetupError(row.issuer);
    const { status, body } = await fetchJson(row.registration_endpoint, MAX_TOKEN_RESPONSE_BYTES, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            client_name: "Mike",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
            ...(row.scope ? { scope: row.scope } : {}),
        }),
    });
    const clientId = body && typeof body === "object" ? (body as Record<string, unknown>).client_id : undefined;
    if (status < 200 || status >= 300 || typeof clientId !== "string" || !clientId || clientId.length > 512)
        throw new A2aOAuthSetupError(row.issuer);
    const secret = (body as Record<string, unknown>).client_secret;
    return {
        source: "registered",
        clientId,
        clientSecret: typeof secret === "string" && secret ? secret : null,
    };
}

type SignInState = {
    codeVerifier: string;
    redirectUri: string;
    issuer: string;
    clientSource: ClientCredentials["source"];
    clientId: string;
    clientSecret: string | null;
};

/**
 * Begin a sign-in: the URL to send the person to. The state (hashed) and
 * the PKCE verifier (encrypted) are kept for ten minutes, for this person
 * and agent only.
 */
export async function startA2aSignIn(
    db: Db,
    args: { userId: string; agentId: string; redirectUri: string },
): Promise<{ authorizationUrl: string }> {
    const row = await loadA2aOAuth(db, args.agentId);
    if (!row) throw new A2aRemoteError("This agent does not take a sign-in.");
    // The client the person entered; otherwise Mike registers a new client
    // for every sign-in, because a server may forget a client it registered
    // earlier, and its error page would never come back to Mike. The new
    // client is saved only when the sign-in completes, so a grant still in
    // use keeps the client that issued it until then.
    let client: ClientCredentials | null = row.client_source === "provided" ? storedClient(row) : null;
    if (!client && row.registration_endpoint) client = await registerClient(row, args.redirectUri);
    if (!client) client = storedClient(row);
    if (!client) throw new A2aOAuthSetupError(row.issuer);
    const state = base64Url(crypto.randomBytes(32));
    const codeVerifier = base64Url(crypto.randomBytes(32));
    const challenge = base64Url(crypto.createHash("sha256").update(codeVerifier).digest());
    const config: SignInState = {
        codeVerifier,
        redirectUri: args.redirectUri,
        issuer: row.issuer,
        clientSource: client.source,
        clientId: client.clientId,
        clientSecret: client.source === "registered" ? client.clientSecret : null,
    };
    const box = encryptString(JSON.stringify(config));
    // One sign-in at a time per person and agent.
    const { error: clearError } = await db
        .from("a2a_oauth_states")
        .delete()
        .eq("agent_id", args.agentId)
        .eq("user_id", args.userId);
    if (clearError) throw clearError;
    const { error } = await db.from("a2a_oauth_states").insert({
        state_hash: stateHash(state),
        user_id: args.userId,
        agent_id: args.agentId,
        encrypted_state: box.encrypted,
        state_iv: box.iv,
        state_tag: box.tag,
        expires_at: iso(Date.now() + A2A_OAUTH_STATE_TTL_MS),
    });
    if (error) throw error;
    const url = new URL(row.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", client.clientId);
    url.searchParams.set("redirect_uri", args.redirectUri);
    if (row.scope) url.searchParams.set("scope", row.scope);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    return { authorizationUrl: url.toString() };
}

type TokenResponse = {
    accessToken: string;
    refreshToken: string | null;
    expiresAt: string | null;
    scope: string | null;
};

/** Errors that mean the grant (or the client) is gone: retrying cannot help. */
const PERMANENT_OAUTH_ERRORS = new Set([
    "invalid_grant",
    "invalid_client",
    "unauthorized_client",
    "invalid_request",
    "invalid_scope",
    "unsupported_grant_type",
]);

class TokenEndpointError extends Error {
    constructor(readonly permanent: boolean) {
        super("The token endpoint refused the request.");
    }
}

async function tokenRequest(
    row: A2aOAuthRow,
    client: ClientCredentials,
    params: Record<string, string>,
): Promise<TokenResponse> {
    const form = new URLSearchParams({ ...params, client_id: client.clientId });
    if (client.clientSecret) form.set("client_secret", client.clientSecret);
    let result: { status: number; body: unknown };
    try {
        result = await fetchJson(row.token_endpoint, MAX_TOKEN_RESPONSE_BYTES, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: form.toString(),
        });
    } catch (cause) {
        throw Object.assign(new TokenEndpointError(false), { cause });
    }
    const body = (result.body && typeof result.body === "object" ? result.body : {}) as Record<string, unknown>;
    if (result.status < 200 || result.status >= 300) {
        // Only an OAuth error that says the grant or client is gone is
        // permanent; a proxy's 403, a 404 while the server deploys or a 5xx
        // may pass, and must not sign the person out.
        const code = typeof body.error === "string" ? body.error : null;
        throw new TokenEndpointError(
            (result.status === 400 || result.status === 401) && !!code && PERMANENT_OAUTH_ERRORS.has(code),
        );
    }
    const accessToken = typeof body.access_token === "string" ? body.access_token : "";
    const tokenType = typeof body.token_type === "string" ? body.token_type : "Bearer";
    if (!accessToken || tokenType.toLowerCase() !== "bearer") throw new TokenEndpointError(true);
    const expiresIn = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : null;
    return {
        accessToken,
        refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : null,
        expiresAt: expiresIn ? iso(Date.now() + expiresIn * 1000) : null,
        scope: typeof body.scope === "string" ? body.scope.slice(0, 2000) : null,
    };
}

/**
 * Finish a sign-in with the code the authorization server sent back. Only
 * the person who started it can finish it, once, within ten minutes.
 * Returns the agent signed in to.
 */
export async function completeA2aSignIn(
    db: Db,
    args: { userId: string; state: string; code: string; iss?: string },
): Promise<{ agentId: string }> {
    const { data, error } = await db
        .from("a2a_oauth_states")
        .delete()
        .eq("state_hash", stateHash(args.state))
        .eq("user_id", args.userId)
        .gt("expires_at", iso(Date.now()))
        .select("agent_id, encrypted_state, state_iv, state_tag");
    if (error) throw error;
    const pending = data?.[0] as
        | {
              agent_id: string;
              encrypted_state: string;
              state_iv: string;
              state_tag: string;
          }
        | undefined;
    if (!pending) throw new A2aRemoteError("This sign-in has expired or was already used. Start it again.");
    const decrypted = decryptString(pending.encrypted_state, pending.state_iv, pending.state_tag);
    if (!decrypted) throw new A2aRemoteError("This sign-in could not be read. Start it again.");
    const config = JSON.parse(decrypted) as SignInState;
    const row = await loadA2aOAuth(db, pending.agent_id);
    if (!row || !sameIssuer(row.issuer, config.issuer))
        throw new A2aRemoteError("The agent's sign-in server changed. Start the sign-in again.");
    // RFC 9207: the response names the server that sent it. Only an issuer
    // the server named itself can be compared; one derived from the card's
    // token URL is not its name.
    if (args.iss && row.issuer_from_metadata && !sameIssuer(args.iss, row.issuer))
        throw new A2aRemoteError("The sign-in answer came from another server.");
    // A client the person entered must still be the agent's; its secret
    // stays with the agent, not in the sign-in state.
    const provided = row.client_source === "provided" ? storedClient(row) : null;
    if (
        config.clientSource === "provided"
            ? provided?.clientId !== config.clientId
            : config.clientSource !== "registered" || provided
    )
        throw new A2aRemoteError("Mike's client at the sign-in server changed. Start the sign-in again.");
    const client: ClientCredentials = provided ?? {
        source: "registered",
        clientId: config.clientId,
        clientSecret: config.clientSecret,
    };
    let tokens: TokenResponse;
    try {
        tokens = await tokenRequest(row, client, {
            grant_type: "authorization_code",
            code: args.code,
            redirect_uri: config.redirectUri,
            code_verifier: config.codeVerifier,
        });
    } catch (cause) {
        throw new A2aRemoteError("The sign-in server did not accept the sign-in.", null, { cause });
    }
    const now = Date.now();
    let save = db
        .from("user_a2a_agent_oauth")
        .update({
            ...(client.source === "registered"
                ? {
                      client_source: client.source,
                      client_id: client.clientId,
                      ...sealed(client.clientSecret, "client_secret"),
                  }
                : {}),
            grant_id: randomUUID(),
            ...sealed(tokens.accessToken, "access_token"),
            ...sealed(tokens.refreshToken, "refresh_token"),
            expires_at: tokens.expiresAt,
            ...(tokens.scope ? { scope: tokens.scope } : {}),
            refresh_lease_until: null,
            signed_in_at: iso(now),
            updated_at: iso(now),
        })
        .eq("agent_id", row.agent_id)
        // The server and client the code was exchanged with must still be
        // the agent's: a change while the exchange ran voids this sign-in.
        .eq("token_endpoint", row.token_endpoint);
    for (const column of ["issuer", "client_source", "client_id"] as const) {
        const value = row[column];
        save = value == null ? save.is(column, null) : save.eq(column, value);
    }
    const { data: saved, error: saveError } = await save.select("agent_id");
    if (saveError) throw saveError;
    if (!saved?.length)
        throw new A2aRemoteError("Mike's client at the sign-in server changed. Start the sign-in again.");
    // A sign-in is the person using the agent: its stored credentials are
    // not idle (storedCredentials). A token refresh does not count.
    const { error: touchError } = await db
        .from("user_a2a_agents")
        .update({ updated_at: iso(now) })
        .eq("id", row.agent_id);
    if (touchError) throw touchError;
    return { agentId: row.agent_id };
}

/**
 * Forget the person's tokens for the agent (sign out). With `grantId`, only
 * that sign-in: one the person made meanwhile stays.
 */
export async function signOutOfA2aAgent(db: Db, agentId: string, grantId?: string | null): Promise<void> {
    let query = db
        .from("user_a2a_agent_oauth")
        .update({ ...signedOut(), updated_at: iso(Date.now()) })
        .eq("agent_id", agentId);
    if (grantId) query = query.eq("grant_id", grantId);
    const { error } = await query;
    if (error) throw error;
}

// ---------------------------------------------------------------------------
// Using the sign-in
// ---------------------------------------------------------------------------

function freshEnough(row: A2aOAuthRow, now: number): boolean {
    if (!row.expires_at) return true;
    return Date.parse(row.expires_at) - now > REFRESH_MARGIN_MS;
}

function accessTokenOf(row: A2aOAuthRow): string | null {
    return decryptString(row.encrypted_access_token, row.access_token_iv, row.access_token_tag);
}

async function claimRefresh(db: Db, agentId: string, now: number): Promise<A2aOAuthRow | null> {
    const { data, error } = await db
        .from("user_a2a_agent_oauth")
        .update({ refresh_lease_until: iso(now + LEASE_MS) })
        .eq("agent_id", agentId)
        .or(`refresh_lease_until.is.null,refresh_lease_until.lt.${iso(now)}`)
        .select(OAUTH_COLUMNS);
    if (error) throw error;
    return (data?.[0] as A2aOAuthRow | undefined) ?? null;
}

async function refreshUnderLease(db: Db, row: A2aOAuthRow): Promise<string> {
    const refreshToken = decryptString(row.encrypted_refresh_token, row.refresh_token_iv, row.refresh_token_tag);
    const client = storedClient(row);
    if (!refreshToken || !client) {
        await signOutOfA2aAgent(db, row.agent_id, row.grant_id);
        throw new A2aSignInRequiredError();
    }
    let tokens: TokenResponse;
    try {
        tokens = await tokenRequest(row, client, {
            grant_type: "refresh_token",
            refresh_token: refreshToken,
        });
    } catch (error) {
        if (error instanceof TokenEndpointError && error.permanent) {
            log.warn("a2a.oauth", "refresh refused; the person must sign in again", {
                agentId: row.agent_id,
            });
            await signOutOfA2aAgent(db, row.agent_id, row.grant_id);
            throw new A2aSignInRequiredError();
        }
        await db
            .from("user_a2a_agent_oauth")
            .update({ refresh_lease_until: null })
            .eq("agent_id", row.agent_id)
            .eq("grant_id", row.grant_id);
        throw new A2aRemoteError("The agent's sign-in server could not be reached.", null, { cause: error });
    }
    const { data: renewed, error } = await db
        .from("user_a2a_agent_oauth")
        .update({
            ...sealed(tokens.accessToken, "access_token"),
            // A server that does not rotate refresh tokens keeps the old one valid.
            ...(tokens.refreshToken ? sealed(tokens.refreshToken, "refresh_token") : {}),
            expires_at: tokens.expiresAt,
            refresh_lease_until: null,
            updated_at: iso(Date.now()),
        })
        .eq("agent_id", row.agent_id)
        // A sign-in made while this refresh ran keeps its own tokens.
        .eq("grant_id", row.grant_id)
        .select("agent_id");
    if (error) throw error;
    // Signed out (or in again) while the refresh ran: this grant is gone.
    if (!renewed?.length) throw new A2aSignInRequiredError();
    return tokens.accessToken;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A current access token for the agent, refreshed first when it is about to
 * expire, or when the agent refused it (pass it as `rejected`). Throws A2aSignInRequiredError when the person must sign in (again),
 * and A2aRemoteError when the sign-in server could not be reached (retry
 * later).
 */
export async function a2aAccessToken(
    db: Db,
    agentId: string,
    options: { rejected?: string } = {},
): Promise<string> {
    const started = Date.now();
    for (;;) {
        const row = await loadA2aOAuth(db, agentId);
        if (!row || !isSignedIn(row)) throw new A2aSignInRequiredError();
        const now = Date.now();
        const token = accessTokenOf(row);
        if (!token) throw new A2aSignInRequiredError();
        // A token the agent refused is renewed even before it expires
        // (revoked, or the agent restarted); one renewed meanwhile is used.
        if (freshEnough(row, now) && token !== options.rejected) return token;
        const claimed = await claimRefresh(db, agentId, now);
        if (claimed) return refreshUnderLease(db, claimed);
        // Another process is refreshing: use its token once it is stored.
        if (now - started > LEASE_WAIT_MS)
            throw new A2aRemoteError("The agent's sign-in is being renewed. Try again in a moment.");
        await sleep(LEASE_POLL_MS);
    }
}
