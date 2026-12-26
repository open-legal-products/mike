import crypto from "crypto";
import {
    auth as runMcpOAuth,
    type OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
    OAuthClientInformationMixed,
    OAuthClientMetadata,
    OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthDiscoveryState } from "@modelcontextprotocol/sdk/client/auth.js";
import { AppError } from "../appError";
import { createServerSupabase } from "../supabase";
import {
    authConfigPatch,
    base64Url,
    decryptAuthConfig,
    decryptString,
    encryptString,
    guardedFetch,
    loadConnector,
    stateHash,
    validateRemoteMcpUrl,
} from "./client";
import { ConnectorSetupError } from "./errors";
import {
    MCP_OAUTH_PROVIDERS,
    mcpOAuthProviderFor,
    type McpOAuthProviderQuirks,
} from "./providers";
import {
    CLIENT_INFO,
    OAUTH_STATE_TTL_MS,
    type ConnectorRow,
    type Db,
    type OAuthMetadata,
    type OAuthStateConfig,
    type OAuthTokenRow,
} from "./types";

export class McpOAuthRequiredError extends AppError {
    code = "oauth_required";
    /**
     * Whether re-running the same refresh could ever succeed. False only when
     * the authorization server had a transport-level or 5xx/429 hiccup; true
     * (the default, and every pre-existing throw site) when the grant itself
     * is dead — invalid_grant, invalid_client, a revoked or absent refresh
     * token — and nothing short of the user reconnecting will fix it.
     *
     * Nothing on the request path reads this: it exists so the background
     * mcp.refresh_token job can tell "retry me" from "stop retrying", instead
     * of burning its whole attempt budget replaying a rejected grant.
     */
    readonly permanent: boolean;
    /** The RFC 6749 `error` code from the token endpoint, when it sent one. */
    readonly oauthErrorCode: string | null;
    constructor(
        message = "OAuth authorization is required for this MCP server.",
        options: { permanent?: boolean; oauthErrorCode?: string | null } = {},
    ) {
        super("mcp.oauth_required", message);
        this.permanent = options.permanent ?? true;
        this.oauthErrorCode = options.oauthErrorCode ?? null;
    }
}

function parseWwwAuthenticate(value: string | null): string | null {
    if (!value) return null;
    const match = value.match(/resource_metadata=(?:"([^"]+)"|([^,\s]+))/i);
    return match?.[1] ?? match?.[2] ?? null;
}

async function fetchJson(url: string, init?: RequestInit) {
    // Route through the shared guarded egress helper so this call gets the same
    // HTTPS-only / private-IP / connect-time-pinned / no-redirect protections as
    // the connector transport (closes the raw-fetch SSRF gap in OAuth discovery).
    const response = await guardedFetch(url, init);
    if (!response.ok) {
        throw new Error(`Failed to fetch OAuth metadata (${response.status}).`);
    }
    const parsed = await response.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("OAuth metadata response was not an object.");
    }
    return parsed as Record<string, unknown>;
}

async function discoverProtectedResourceMetadataUrl(serverUrl: string) {
    // The MCP server URL is attacker-influenced, so both discovery probes go
    // through the shared guarded egress helper rather than raw fetch (previously
    // an unvalidated SSRF sink).
    const attempts: Array<() => Promise<Response>> = [
        () => guardedFetch(serverUrl, { method: "GET" }),
        () =>
            guardedFetch(serverUrl, {
                method: "POST",
                headers: {
                    Accept: "application/json, text/event-stream",
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: "oauth-discovery",
                    method: "initialize",
                    params: {
                        protocolVersion: "2025-06-18",
                        capabilities: {},
                        clientInfo: CLIENT_INFO,
                    },
                }),
            }),
    ];
    for (const attempt of attempts) {
        const response = await attempt();
        if (response.status === 401) {
            const metadataUrl = parseWwwAuthenticate(
                response.headers.get("www-authenticate"),
            );
            if (metadataUrl) return new URL(metadataUrl, serverUrl).toString();
        }
    }

    const url = new URL(serverUrl);
    const candidates = [
        `${url.origin}/.well-known/oauth-protected-resource${url.pathname}`,
        `${url.origin}/.well-known/oauth-protected-resource`,
    ];
    for (const candidate of candidates) {
        try {
            await fetchJson(candidate);
            return candidate;
        } catch {
            // Try the next well-known form.
        }
    }
    throw new McpOAuthRequiredError();
}

/**
 * Best-effort variant of {@link discoverProtectedResourceMetadataUrl} for
 * seeding the MCP SDK's discovery.
 *
 * The SDK's own RFC 9728 lookup tries the path-aware well-known form first
 * (`/.well-known/oauth-protected-resource/mcp`) and only falls back to the
 * root form on a 4xx. Slack answers the path-aware form with a 302 (an HTML
 * page), so the SDK never reaches the root document that actually exists —
 * it silently proceeds with no resource metadata, which drops both the
 * `scope` (resolved from the metadata's scopes_supported) and the RFC 8707
 * `resource` parameter from the authorization request. Slack then rejects
 * the scopeless request outright ("No scopes requested").
 *
 * Our own prober handles that server shape: it prefers the URL advertised in
 * the 401 WWW-Authenticate challenge and otherwise tries BOTH well-known
 * forms. Handing the resulting URL to the SDK via `resourceMetadataUrl`
 * makes its discovery deterministic. Returns undefined when the server has
 * no discoverable metadata — the SDK then behaves exactly as before.
 */
async function seedResourceMetadataUrl(
    serverUrl: string,
): Promise<URL | undefined> {
    try {
        return new URL(await discoverProtectedResourceMetadataUrl(serverUrl));
    } catch {
        return undefined;
    }
}

/**
 * The scopes to ask for when the MCP server lists its own and its
 * authorization server offers `offline_access`: the server's scopes plus
 * `offline_access`, so the sign-in returns a refresh token and renews itself
 * instead of expiring with its first access token. Undefined leaves the scope
 * to the SDK (the server's scopes as they are), as before: when the server
 * lists none, when the authorization server does not offer `offline_access`
 * (Google and Slack, which have their own way to ask), or when either
 * document cannot be read.
 */
async function scopeWithOfflineAccess(
    resourceMetadataUrl: URL | undefined,
): Promise<string | undefined> {
    if (!resourceMetadataUrl) return undefined;
    try {
        const resource = await fetchJson(resourceMetadataUrl.toString());
        const scopes = Array.isArray(resource.scopes_supported)
            ? resource.scopes_supported.filter(
                  (scope): scope is string => typeof scope === "string" && scope.length > 0,
              )
            : [];
        const servers = resource.authorization_servers;
        const authorizationServer =
            Array.isArray(servers) && typeof servers[0] === "string" ? servers[0] : null;
        if (!scopes.length || !authorizationServer) return undefined;
        if (scopes.includes("offline_access")) return undefined;
        const metadata = await fetchAuthorizationServerMetadata(authorizationServer);
        const offered =
            Array.isArray(metadata.scopes_supported) &&
            metadata.scopes_supported.includes("offline_access");
        return offered ? [...scopes, "offline_access"].join(" ") : undefined;
    } catch {
        return undefined;
    }
}

async function fetchAuthorizationServerMetadata(
    authorizationServer: string,
): Promise<Record<string, unknown>> {
    const trimmed = authorizationServer.replace(/\/+$/, "");
    const candidates = authorizationServer.includes("/.well-known/")
        ? [authorizationServer]
        : [
              `${trimmed}/.well-known/oauth-authorization-server`,
              `${trimmed}/.well-known/openid-configuration`,
              authorizationServer,
          ];
    let lastError: unknown = null;
    for (const candidate of candidates) {
        try {
            return await fetchJson(candidate);
        } catch (err) {
            lastError = err;
        }
    }
    throw lastError instanceof Error
        ? lastError
        : new Error("Failed to discover OAuth authorization server metadata.");
}

export async function discoverOAuthMetadata(serverUrl: string): Promise<OAuthMetadata> {
    const metadataUrl = await discoverProtectedResourceMetadataUrl(serverUrl);
    const resourceMetadata = await fetchJson(metadataUrl);
    const authServers = resourceMetadata.authorization_servers;
    const authorizationServer =
        Array.isArray(authServers) && typeof authServers[0] === "string"
            ? authServers[0]
            : null;
    if (!authorizationServer) {
        throw new Error("MCP server did not advertise an OAuth authorization server.");
    }
    const authMetadata = await fetchAuthorizationServerMetadata(authorizationServer);
    const authorizationEndpoint = authMetadata.authorization_endpoint;
    const tokenEndpoint = authMetadata.token_endpoint;
    if (
        typeof authorizationEndpoint !== "string" ||
        typeof tokenEndpoint !== "string"
    ) {
        throw new Error("OAuth authorization server metadata is missing endpoints.");
    }
    return {
        authorizationServer,
        authorizationEndpoint,
        tokenEndpoint,
        registrationEndpoint:
            typeof authMetadata.registration_endpoint === "string"
                ? authMetadata.registration_endpoint
                : undefined,
        scopesSupported: Array.isArray(authMetadata.scopes_supported)
            ? authMetadata.scopes_supported.filter(
                  (scope): scope is string => typeof scope === "string",
              )
            : undefined,
    };
}

/**
 * Non-standard authorization-request parameters a given provider requires
 * (from the provider registry in providers.ts).
 *
 * The MCP SDK builds a spec-compliant authorization URL and exposes no hook for
 * adding provider-specific query parameters, so these are applied in
 * {@link DbMcpOAuthProvider.redirectToAuthorization} — the one point at which
 * the provider is handed the fully-built URL before the user is sent to it.
 */
export function providerAuthorizationParams(
    serverUrl: string,
): Record<string, string> {
    return mcpOAuthProviderFor(serverUrl)?.authorizationParams ?? {};
}

function oauthClientEnvFor(serverUrl: string) {
    const provider = mcpOAuthProviderFor(serverUrl);
    const prefix = provider?.envPrefix;
    return {
        clientId: prefix ? process.env[`${prefix}_CLIENT_ID`] : undefined,
        clientSecret: prefix
            ? process.env[`${prefix}_CLIENT_SECRET`]
            : undefined,
        scope:
            (prefix ? process.env[`${prefix}_SCOPE`] : undefined) ||
            process.env.MCP_OAUTH_DEFAULT_SCOPE,
    };
}

/**
 * The scopes the person entered for this connector, or else the ones the
 * operator configured. The person's scopes are asked for exactly as entered:
 * nothing is added to them.
 */
/**
 * The settings a sign-in belongs to: another client, other scopes or another
 * server origin need a new one.
 */
export function oauthSettingsKey(connector: ConnectorRow): string {
    return JSON.stringify([
        connector.oauth_client_id ?? null,
        connector.oauth_scopes ?? null,
        new URL(connector.server_url).origin,
    ]);
}

function configuredScope(connector: ConnectorRow): string | undefined {
    return connector.oauth_scopes?.trim() || oauthClientEnvFor(connector.server_url).scope || undefined;
}

function hasConfiguredCredential(value: string | undefined): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

/** The provider whose operator-configured OAuth client has this client_id. */
function operatorClientProvider(
    clientId: string | null | undefined,
): McpOAuthProviderQuirks | null {
    if (!clientId) return null;
    return (
        MCP_OAUTH_PROVIDERS.find((provider) => {
            const configured = process.env[`${provider.envPrefix}_CLIENT_ID`];
            return (
                hasConfiguredCredential(configured) &&
                configured.trim() === clientId.trim()
            );
        }) ?? null
    );
}

function sameUrl(a: string | undefined, b: string) {
    if (!a) return false;
    try {
        return new URL(a).href === new URL(b).href;
    } catch {
        return false;
    }
}

export class McpOAuthUntrustedServerError extends AppError {
    code = "oauth_untrusted_server";
    constructor(provider: McpOAuthProviderQuirks) {
        super(
            "mcp.setup_failed",
            `The connector's OAuth discovery does not name ${provider.displayName}'s authorization server.`,
        );
    }
}

/**
 * Refuses discovery results that would send an operator OAuth client to an
 * authorization server it was not issued by. Applies to the provider the
 * connector URL belongs to and, separately, to the provider whose operator
 * client is already stored for the connector, so neither a look-alike URL nor
 * a stored copy of the client can reach another token endpoint.
 */
function assertPinnedAuthorizationServer(
    providers: Array<McpOAuthProviderQuirks | null>,
    state: OAuthDiscoveryState,
) {
    const metadata = state.authorizationServerMetadata;
    for (const provider of providers) {
        if (!provider) continue;
        const pin = provider.authorizationServer;
        if (
            !sameUrl(state.authorizationServerUrl, pin.issuer) ||
            (metadata?.issuer !== undefined &&
                !sameUrl(metadata.issuer, pin.issuer)) ||
            metadata?.token_endpoint !== pin.tokenEndpoint ||
            metadata?.authorization_endpoint !== pin.authorizationEndpoint
        ) {
            throw new McpOAuthUntrustedServerError(provider);
        }
    }
}

/**
 * Returns operator setup guidance when a known provider cannot use dynamic
 * client registration and this deployment has no OAuth client configured.
 * Creation calls this before inserting a connector; OAuth start repeats the
 * check in case configuration changes between those requests.
 */
export function mcpConnectorSetupInstructions(
    serverUrl: string,
): string | null {
    const provider = mcpOAuthProviderFor(serverUrl);
    if (!provider?.setupInstructions) return null;
    const env = oauthClientEnvFor(serverUrl);
    if (
        hasConfiguredCredential(env.clientId) &&
        (!provider.requiresClientSecret ||
            hasConfiguredCredential(env.clientSecret))
    ) {
        return null;
    }
    return provider.setupInstructions();
}

export async function loadOAuthToken(connectorId: string, db: Db) {
    const { data, error } = await db
        .from("user_mcp_oauth_tokens")
        .select("*")
        .eq("connector_id", connectorId)
        .maybeSingle();
    if (error) throw error;
    return (data as OAuthTokenRow | null) ?? null;
}

function tokenSecretPatch(prefix: string, value?: string | null) {
    if (!value) {
        return {
            [`encrypted_${prefix}`]: null,
            [`${prefix}_iv`]: null,
            [`${prefix}_tag`]: null,
        };
    }
    const encrypted = encryptString(value);
    return {
        [`encrypted_${prefix}`]: encrypted.encrypted,
        [`${prefix}_iv`]: encrypted.iv,
        [`${prefix}_tag`]: encrypted.tag,
    };
}

/**
 * The OAuth client the person entered for this connector, if any. It takes
 * precedence over dynamic registration and over an operator client: the
 * person entered it because the server's administrator registered Mike there.
 */
function providedClient(
    connector: ConnectorRow,
): OAuthClientInformationMixed | undefined {
    const clientId = connector.oauth_client_id?.trim();
    const hasSecret = !!connector.encrypted_oauth_client_secret;
    // An ID without the secret its provider requires (Google, Slack) is not
    // a client Mike can use: the operator's client, if any, still applies.
    if (!isCompleteMcpOAuthClient({ serverUrl: connector.server_url, clientId, hasSecret })) return undefined;
    const clientSecret = hasSecret
        ? decryptString(
              connector.encrypted_oauth_client_secret ?? null,
              connector.oauth_client_secret_iv ?? null,
              connector.oauth_client_secret_tag ?? null,
          )
        : null;
    // A secret that no longer decrypts (the encryption key changed) would
    // otherwise be dropped silently, and the server would refuse the client.
    if (hasSecret && !clientSecret) {
        throw new ConnectorSetupError(
            "Mike can no longer read this connector's client secret. Enter it again in the connector's settings.",
        );
    }
    return { client_id: clientId!, ...(clientSecret ? { client_secret: clientSecret } : {}) };
}

/**
 * Whether an entered client is complete enough for the server's provider:
 * Google and Slack issue only confidential clients, so theirs needs a secret.
 */
export function isCompleteMcpOAuthClient(client: {
    serverUrl: string;
    clientId: string | null | undefined;
    hasSecret: boolean;
}): boolean {
    if (!client.clientId?.trim()) return false;
    return (
        !mcpOAuthProviderFor(client.serverUrl)?.requiresClientSecret ||
        client.hasSecret
    );
}

/**
 * Keeps the connector's sign-in in step with a change to its entered client.
 * A sign-in belongs to the client it was made with: another client (or going
 * back to registration) signs the connector out. A new secret for the same
 * client replaces the copy refreshes use, so the sign-in keeps working.
 */
export async function applyMcpOAuthClientChange(
    db: Db,
    connectorId: string,
    change: { clientChanged: boolean; clientId: string | null; clientSecret?: string | null },
    options: {
        /**
         * Off for the sweep after the settings are saved: a pending sign-in
         * may already be for the new settings, and one for the old settings
         * is refused at its callback anyway.
         */
        pendingStates?: boolean;
    } = {},
) {
    if (change.clientChanged) {
        // A sign-in started with the old settings must not finish either.
        if (options.pendingStates !== false) {
            const { error: stateError } = await db
                .from("user_mcp_oauth_states")
                .delete()
                .eq("connector_id", connectorId);
            if (stateError) throw stateError;
        }
        const { error } = await db
            .from("user_mcp_oauth_tokens")
            .delete()
            .eq("connector_id", connectorId);
        if (error) throw error;
        return;
    }
    if (change.clientSecret === undefined || !change.clientId) return;
    const { error } = await db
        .from("user_mcp_oauth_tokens")
        .update({
            ...tokenSecretPatch("client_secret", change.clientSecret),
            updated_at: new Date().toISOString(),
        })
        .eq("connector_id", connectorId)
        .eq("client_id", change.clientId);
    if (error) throw error;
}

/** The answer for a server that has no client for Mike and cannot register one. */
function registrationUnavailable(serverUrl: string) {
    let host = serverUrl;
    try {
        host = new URL(serverUrl).host;
    } catch {
        // The URL was validated before; keep the raw value if it is odd.
    }
    return new ConnectorSetupError(
        `${host} does not let Mike register itself. Ask its administrator for a client for Mike, then enter its client ID in the connector's settings.`,
    );
}

/**
 * Stores a refreshed token over the grant it was refreshed from. An update,
 * never an insert: a settings change that signed the connector out deleted
 * the row, and a refresh that was in flight must not bring it back, nor
 * overwrite a newer grant.
 */
async function storeOAuthToken(
    connectorId: string,
    grantId: string | undefined,
    config: Omit<OAuthStateConfig, "codeVerifier" | "redirectUri">,
    token: Record<string, unknown>,
    db: Db,
) {
    const expiresIn =
        typeof token.expires_in === "number" ? token.expires_in : null;
    const accessToken =
        typeof token.access_token === "string" ? token.access_token : null;
    if (!accessToken) throw new Error("OAuth token response did not include an access token.");
    const refreshToken =
        typeof token.refresh_token === "string" ? token.refresh_token : undefined;
    const existing = await loadOAuthToken(connectorId, db);
    const existingRefresh = existing
        ? decryptString(
              existing.encrypted_refresh_token,
              existing.refresh_token_iv,
              existing.refresh_token_tag,
          )
        : null;
    // No client_id or client secret: a refresh does not change the client,
    // and a secret replaced while it was in flight must stay replaced.
    const row = {
        connector_id: connectorId,
        ...tokenSecretPatch("access_token", accessToken),
        ...tokenSecretPatch("refresh_token", refreshToken ?? existingRefresh),
        token_type:
            typeof token.token_type === "string" ? token.token_type : "Bearer",
        scope: typeof token.scope === "string" ? token.scope : config.scope ?? null,
        expires_at: expiresIn
            ? new Date(Date.now() + expiresIn * 1000).toISOString()
            : null,
        authorization_server: config.authorizationServer,
        token_endpoint: config.tokenEndpoint,
        resource: config.resource,
        updated_at: new Date().toISOString(),
    };
    let write = db
        .from("user_mcp_oauth_tokens")
        .update(row)
        .eq("connector_id", connectorId);
    if (grantId) write = write.eq("grant_id", grantId);
    const { data: written, error } = await write.select("connector_id");
    if (error) throw error;
    if (!written?.length) {
        throw new McpOAuthRequiredError("OAuth reconnect is required for this MCP server.");
    }
    // No updated_at: this runs only on a token refresh, which the background
    // job does with nobody using the connector, and the idle cleanup
    // (lib/storedCredentials.ts) reads the connector's updated_at as its
    // owner's last change. A refresh every hour would keep an abandoned
    // connector for ever.
    const { error: connectorError } = await db
        .from("user_mcp_connectors")
        .update({
            auth_type: "oauth",
            encrypted_auth_config: null,
            auth_config_iv: null,
            auth_config_tag: null,
        })
        .eq("id", connectorId);
    if (connectorError) throw connectorError;
}

/**
 * Pull the RFC 6749 `error` code out of a token-endpoint error response. The
 * spec puts it in a JSON body ({"error":"invalid_grant"}); anything else is
 * treated as "no code", and the HTTP status decides on its own.
 */
function oauthErrorCodeFrom(body: string): string | null {
    try {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        return typeof parsed.error === "string" ? parsed.error : null;
    } catch {
        return null;
    }
}

/**
 * Codes that mean the grant is gone for good. `invalid_grant` is the one the
 * spec reserves for an expired/revoked/rejected refresh token, and the rest
 * describe a client registration that no longer works — replaying the request
 * gets the identical rejection every time.
 */
const PERMANENT_OAUTH_ERROR_CODES = new Set([
    "invalid_grant",
    "invalid_client",
    "unauthorized_client",
    "invalid_request",
    "invalid_scope",
    "unsupported_grant_type",
]);

export async function refreshOAuthAccessToken(row: OAuthTokenRow, db: Db) {
    const refreshToken = decryptString(
        row.encrypted_refresh_token,
        row.refresh_token_iv,
        row.refresh_token_tag,
    );
    if (!refreshToken || !row.token_endpoint || !row.client_id) {
        throw new McpOAuthRequiredError("OAuth reconnect is required for this MCP server.");
    }
    const operatorProvider = operatorClientProvider(row.client_id);
    if (
        operatorProvider &&
        row.token_endpoint !== operatorProvider.authorizationServer.tokenEndpoint
    ) {
        throw new McpOAuthRequiredError("OAuth reconnect is required for this MCP server.");
    }
    const clientSecret = decryptString(
        row.encrypted_client_secret,
        row.client_secret_iv,
        row.client_secret_tag,
    );
    const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: row.client_id,
    });
    if (clientSecret) body.set("client_secret", clientSecret);
    if (row.resource) body.set("resource", row.resource);
    const response = await guardedFetch(row.token_endpoint, {
        method: "POST",
        headers: {
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded",
        },
        body,
    });
    if (!response.ok) {
        // Same error class and same user-facing message as before — only the
        // retryability metadata is new. A 5xx/429 is the authorization server
        // having a bad minute, so the background refresh job may try again;
        // any other status (or an explicit invalid_grant-family code) means
        // the grant is dead and retrying just replays the rejection.
        const detail = await response.text().catch(() => "");
        const oauthErrorCode = oauthErrorCodeFrom(detail);
        const transient =
            (response.status >= 500 || response.status === 429) &&
            !(oauthErrorCode && PERMANENT_OAUTH_ERROR_CODES.has(oauthErrorCode));
        throw new McpOAuthRequiredError(
            "OAuth token refresh failed. Please reconnect.",
            { permanent: !transient, oauthErrorCode },
        );
    }
    const token = (await response.json()) as Record<string, unknown>;
    await storeOAuthToken(
        row.connector_id,
        row.grant_id,
        {
            authorizationServer: row.authorization_server ?? "",
            tokenEndpoint: row.token_endpoint,
            clientId: row.client_id,
            clientSecret: clientSecret ?? undefined,
            resource: row.resource ?? "",
            scope: row.scope ?? undefined,
        },
        token,
        db,
    );
    const updated = await loadOAuthToken(row.connector_id, db);
    if (!updated) throw new McpOAuthRequiredError();
    return updated;
}

export class DbMcpOAuthProvider implements OAuthClientProvider {
    public lastAuthorizeUrl: URL | null = null;
    /**
     * The grant whose tokens `tokens()` last handed the SDK: a refresh it
     * answers is stored over that grant only, never over a newer one.
     */
    private refreshedGrantId: string | null = null;

    constructor(
        private readonly db: Db,
        private readonly connector: ConnectorRow,
        private readonly userId: string,
        private readonly mode: "initiate" | "use",
        private readonly redirectUri: string,
        private readonly stateToken = base64Url(crypto.randomBytes(32)),
        /**
         * The callback leg: tokens are saved only while its pending state
         * still exists, so a settings change that removed it while the code
         * was being exchanged keeps the connector signed out.
         */
        private readonly consumeStateOnSave = false,
    ) {}

    get redirectUrl() {
        return this.redirectUri;
    }

    get clientMetadata(): OAuthClientMetadata {
        const env = oauthClientEnvFor(this.connector.server_url);
        const scope = configuredScope(this.connector);
        return {
            client_name: "Mike",
            redirect_uris: [this.redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: env.clientSecret
                ? "client_secret_post"
                : "none",
            ...(scope ? { scope } : {}),
        };
    }

    state() {
        return this.stateToken;
    }

    /**
     * Called by the SDK after discovery and before it reads, registers or
     * presents any client credential, with the authorization server and
     * metadata it is about to use for the authorization and token requests.
     */
    async saveDiscoveryState(state: OAuthDiscoveryState) {
        const stored = await loadOAuthToken(this.connector.id, this.db);
        assertPinnedAuthorizationServer(
            [
                mcpOAuthProviderFor(this.connector.server_url),
                operatorClientProvider(stored?.client_id),
            ],
            state,
        );
        // The SDK registers Mike when it has no client. A server that offers
        // no registration endpoint would fail that deep inside the SDK with a
        // message nobody can act on; say what the person can do instead.
        if (
            state.authorizationServerMetadata &&
            !state.authorizationServerMetadata.registration_endpoint &&
            !(await this.clientInformation())
        ) {
            throw registrationUnavailable(this.connector.server_url);
        }
    }

    async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
        const provided = providedClient(this.connector);
        if (provided) return provided;
        const token = await loadOAuthToken(this.connector.id, this.db);
        if (token?.client_id) {
            const clientSecret = decryptString(
                token.encrypted_client_secret,
                token.client_secret_iv,
                token.client_secret_tag,
            );
            return {
                client_id: token.client_id,
                ...(clientSecret ? { client_secret: clientSecret } : {}),
            };
        }
        const env = oauthClientEnvFor(this.connector.server_url);
        if (!env.clientId) return undefined;
        return {
            client_id: env.clientId,
            ...(env.clientSecret ? { client_secret: env.clientSecret } : {}),
        };
    }

    async saveClientInformation(info: OAuthClientInformationMixed) {
        const clientSecret =
            "client_secret" in info && typeof info.client_secret === "string"
                ? info.client_secret
                : undefined;
        const row = {
            connector_id: this.connector.id,
            client_id: info.client_id,
            ...tokenSecretPatch("client_secret", clientSecret),
            updated_at: new Date().toISOString(),
        };
        // Only a refresh runs in "use" mode, which never registers a client
        // and only hands back the one it used: writing it would recreate a
        // row a settings change removed, or put back a replaced secret.
        if (this.mode === "use") return;
        const { error } = await this.db
            .from("user_mcp_oauth_tokens")
            .upsert(row, { onConflict: "connector_id" });
        if (error) throw error;
    }

    async tokens(): Promise<OAuthTokens | undefined> {
        const row = await loadOAuthToken(this.connector.id, this.db);
        if (!row?.encrypted_access_token) return undefined;
        const accessToken = decryptString(
            row.encrypted_access_token,
            row.access_token_iv,
            row.access_token_tag,
        );
        if (!accessToken) return undefined;
        this.refreshedGrantId = row.grant_id ?? null;
        const refreshToken = decryptString(
            row.encrypted_refresh_token,
            row.refresh_token_iv,
            row.refresh_token_tag,
        );
        const expiresAt = row.expires_at ? Date.parse(row.expires_at) : null;
        const expiresIn = expiresAt
            ? Math.max(0, Math.floor((expiresAt - Date.now()) / 1000))
            : undefined;
        return {
            access_token: accessToken,
            token_type: row.token_type ?? "Bearer",
            ...(refreshToken ? { refresh_token: refreshToken } : {}),
            ...(row.scope ? { scope: row.scope } : {}),
            ...(expiresIn !== undefined ? { expires_in: expiresIn } : {}),
        };
    }

    async saveTokens(tokens: OAuthTokens) {
        if (this.consumeStateOnSave) {
            const { data: consumed, error: stateError } = await this.db
                .from("user_mcp_oauth_states")
                .delete()
                .eq("state_hash", stateHash(this.stateToken))
                .select("id");
            if (stateError) throw stateError;
            if (!consumed?.length) throw new Error("OAuth state is invalid or expired.");
        }
        const existing = await loadOAuthToken(this.connector.id, this.db);
        const existingRefresh = existing
            ? decryptString(
                  existing.encrypted_refresh_token,
                  existing.refresh_token_iv,
                  existing.refresh_token_tag,
              )
            : null;
        const clientInfo = await this.clientInformation();
        const expiresIn =
            typeof tokens.expires_in === "number" ? tokens.expires_in : null;
        const grantId = this.mode === "initiate" ? crypto.randomUUID() : null;
        const row = {
            connector_id: this.connector.id,
            ...(grantId ? { grant_id: grantId } : {}),
            ...tokenSecretPatch("access_token", tokens.access_token),
            ...tokenSecretPatch(
                "refresh_token",
                tokens.refresh_token ?? existingRefresh,
            ),
            token_type: tokens.token_type ?? "Bearer",
            scope: tokens.scope ?? configuredScope(this.connector) ?? null,
            expires_at: expiresIn
                ? new Date(Date.now() + expiresIn * 1000).toISOString()
                : null,
            client_id: clientInfo?.client_id ?? null,
            ...tokenSecretPatch(
                "client_secret",
                "client_secret" in (clientInfo ?? {}) &&
                    typeof clientInfo?.client_secret === "string"
                    ? clientInfo.client_secret
                    : undefined,
            ),
            resource: new URL(this.connector.server_url).toString(),
            updated_at: new Date().toISOString(),
        };
        if (this.mode === "use") {
            // A refresh: update the grant it refreshed, like
            // `storeOAuthToken`, so it neither brings back a grant a settings
            // change removed nor writes back a client secret replaced since.
            const {
                client_id: _clientId,
                encrypted_client_secret: _secret,
                client_secret_iv: _secretIv,
                client_secret_tag: _secretTag,
                ...refreshed
            } = row as Record<string, unknown>;
            if (!this.refreshedGrantId) throw new McpOAuthRequiredError();
            const { data: written, error } = await this.db
                .from("user_mcp_oauth_tokens")
                .update(refreshed)
                .eq("connector_id", this.connector.id)
                .eq("grant_id", this.refreshedGrantId)
                .select("connector_id");
            if (error) throw error;
            if (!written?.length) throw new McpOAuthRequiredError();
        } else {
            const { error } = await this.db
                .from("user_mcp_oauth_tokens")
                .upsert(row, { onConflict: "connector_id" });
            if (error) throw error;
        }
        if (this.consumeStateOnSave && grantId) {
            // A settings change between reading the state and this write has
            // already swept the tokens; it must not find this grant after it.
            let changed = true;
            try {
                const current = await loadConnector(this.userId, this.connector.id, this.db);
                changed = oauthSettingsKey(current) !== oauthSettingsKey(this.connector);
            } catch {
                // Settings that cannot be read are not known to match: sign
                // out rather than keep an unverified grant.
            }
            if (changed) {
                const { error: sweepError } = await this.db
                    .from("user_mcp_oauth_tokens")
                    .delete()
                    .eq("connector_id", this.connector.id)
                    .eq("grant_id", grantId);
                if (sweepError) throw sweepError;
                throw new Error("OAuth state is invalid or expired.");
            }
        }
        const authConfig = decryptAuthConfig(this.connector);
        const { error: connectorError } = await this.db
            .from("user_mcp_connectors")
            .update({
                auth_type: "oauth",
                ...authConfigPatch({ headers: authConfig.headers }),
                updated_at: new Date().toISOString(),
            })
            .eq("id", this.connector.id)
            .eq("user_id", this.userId);
        if (connectorError) throw connectorError;
    }

    async redirectToAuthorization(authorizationUrl: URL) {
        if (this.mode !== "initiate") {
            throw new McpOAuthRequiredError();
        }
        // Apply any provider-specific authorization parameters the SDK cannot
        // express on its own (e.g. Google's offline-access flags). Using `set`
        // keeps the SDK's own parameters intact and avoids duplicates.
        for (const [key, value] of Object.entries(
            providerAuthorizationParams(this.connector.server_url),
        )) {
            authorizationUrl.searchParams.set(key, value);
        }
        this.lastAuthorizeUrl = authorizationUrl;
    }

    async saveCodeVerifier(codeVerifier: string) {
        const encrypted = encryptString(
            JSON.stringify({
                codeVerifier,
                redirectUri: this.redirectUri,
                settings: oauthSettingsKey(this.connector),
            } satisfies OAuthStateConfig),
        );
        await this.db.from("user_mcp_oauth_states").delete().eq(
            "state_hash",
            stateHash(this.stateToken),
        );
        const { error } = await this.db.from("user_mcp_oauth_states").insert({
            user_id: this.userId,
            connector_id: this.connector.id,
            state_hash: stateHash(this.stateToken),
            encrypted_state_config: encrypted.encrypted,
            state_config_iv: encrypted.iv,
            state_config_tag: encrypted.tag,
            expires_at: new Date(Date.now() + OAUTH_STATE_TTL_MS).toISOString(),
        });
        if (error) throw error;
    }

    async codeVerifier() {
        const { data, error } = await this.db
            .from("user_mcp_oauth_states")
            .select("encrypted_state_config, state_config_iv, state_config_tag")
            .eq("state_hash", stateHash(this.stateToken))
            .gt("expires_at", new Date().toISOString())
            .maybeSingle();
        if (error) throw error;
        if (!data) throw new Error("OAuth state is invalid or expired.");
        const decrypted = decryptString(
            String(data.encrypted_state_config),
            String(data.state_config_iv),
            String(data.state_config_tag),
        );
        if (!decrypted) throw new Error("OAuth state could not be decrypted.");
        const parsed = JSON.parse(decrypted) as OAuthStateConfig;
        return parsed.codeVerifier;
    }

    async validateResourceURL(serverUrl: string | URL, resource?: string) {
        await validateRemoteMcpUrl(String(serverUrl));
        if (!resource) return undefined;
        await validateRemoteMcpUrl(resource);
        return new URL(resource);
    }

    async invalidateCredentials(
        scope: "all" | "client" | "tokens" | "verifier" | "discovery",
    ) {
        if (scope === "verifier") {
            await this.db
                .from("user_mcp_oauth_states")
                .delete()
                .eq("state_hash", stateHash(this.stateToken));
            return;
        }
        if (scope === "all") {
            await this.db
                .from("user_mcp_oauth_tokens")
                .delete()
                .eq("connector_id", this.connector.id);
            return;
        }
        if (scope === "tokens") {
            // Null only the token columns instead of deleting the row. The row
            // does double duty: besides tokens it stores the client_id /
            // client_secret that `saveClientInformation` persisted after RFC
            // 7591 dynamic client registration. Deleting the whole row here
            // (mid-auth, right before the interactive redirect) would make
            // `clientInformation()` come back empty on the OAuth callback leg,
            // and the SDK refuses to exchange the authorization code without
            // the registered client — permanently breaking DCR-based servers.
            // `oauthConnected` only checks `encrypted_access_token`, so nulling
            // the token columns is exactly enough to keep it honest.
            await this.db
                .from("user_mcp_oauth_tokens")
                .update({
                    ...tokenSecretPatch("access_token"),
                    ...tokenSecretPatch("refresh_token"),
                    token_type: null,
                    scope: null,
                    expires_at: null,
                    updated_at: new Date().toISOString(),
                })
                .eq("connector_id", this.connector.id);
        }
    }
}

export async function startUserMcpConnectorOAuth(
    userId: string,
    connectorId: string,
    redirectUri: string,
    db: Db = createServerSupabase(),
): Promise<{ authorizationUrl: string | null; alreadyAuthorized: boolean }> {
    const connector = await loadConnector(userId, connectorId, db);
    const provider = new DbMcpOAuthProvider(
        db,
        connector,
        userId,
        "initiate",
        redirectUri,
    );
    // Some providers (Google, Slack) do not implement RFC 7591 dynamic client
    // registration, so without a pre-configured OAuth client the SDK's normal
    // "no client? register one" fallback dead-ends deep inside the flow with a
    // message no operator can act on. Fail here instead, with the provider's
    // concise setup guidance. Deployment-specific steps live in the connector
    // guide linked by the frontend warning.
    const setupInstructions = mcpConnectorSetupInstructions(
        connector.server_url,
    );
    if (
        setupInstructions &&
        !isCompleteMcpOAuthClient({
            serverUrl: connector.server_url,
            clientId: connector.oauth_client_id,
            hasSecret: !!connector.encrypted_oauth_client_secret,
        })
    ) {
        const stored = await loadOAuthToken(connector.id, db);
        const provider = mcpOAuthProviderFor(connector.server_url);
        if (
            !stored?.client_id ||
            (provider?.requiresClientSecret &&
                !stored.encrypted_client_secret)
        ) {
            throw new ConnectorSetupError(setupInstructions);
        }
    }
    // Scope is intentionally left to the SDK when not explicitly configured: it
    // resolves it as `scope || resourceMetadata.scopes_supported ||
    // clientMetadata.scope`, i.e. it already falls back to the scopes the MCP
    // server advertises in its protected-resource metadata. Passing a scope
    // derived from the *authorization server* metadata here would wrongly take
    // priority over that and request the wrong scopes (e.g. Google's generic
    // OIDC scopes instead of the Drive/Gmail scopes the connector needs).
    // For that fallback to actually fire, the SDK must FIND the resource
    // metadata — which its own discovery can miss (see
    // seedResourceMetadataUrl), so seed it with the URL we discover ourselves.
    // The one addition is `offline_access`, when the authorization server
    // offers it: without it the sign-in has no refresh token and lapses with
    // its first access token (scopeWithOfflineAccess).
    const resourceMetadataUrl = await seedResourceMetadataUrl(
        connector.server_url,
    );
    const scope = configuredScope(connector) || (await scopeWithOfflineAccess(resourceMetadataUrl));
    const result = await runMcpOAuth(provider, {
        serverUrl: connector.server_url,
        ...(scope ? { scope } : {}),
        ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
        fetchFn: guardedFetch,
    });
    if (result === "AUTHORIZED") {
        return { authorizationUrl: null, alreadyAuthorized: true };
    }
    if (!provider.lastAuthorizeUrl) {
        throw new Error("OAuth authorization URL was not returned by the MCP SDK.");
    }
    // We are about to send the user through an interactive authorization
    // redirect, which means the SDK did not (and could not) complete the flow
    // from stored credentials — typically because the only token row is an
    // expired access token with no usable refresh token. That stale row must
    // not survive: `oauthConnected` (client.ts) is `!!encrypted_access_token`
    // with no expiry check, so leaving the row in place makes the frontend
    // completion poll resolve immediately on a token that is already dead,
    // closing the consent popup mid-flow and looping the connector forever.
    // Invalidating "tokens" here makes `oauthConnected` an honest "this
    // authorization attempt has completed" signal: it flips to true only once a
    // fresh token is persisted by the OAuth callback.
    await provider.invalidateCredentials("tokens");
    return {
        authorizationUrl: provider.lastAuthorizeUrl.toString(),
        alreadyAuthorized: false,
    };
}

export async function completeMcpConnectorOAuthAuthorization(
    completingUserId: string,
    state: string,
    code: string,
    db: Db = createServerSupabase(),
): Promise<{ userId: string; connectorId: string }> {
    // The state only links the provider's answer to a pending authorization;
    // only the signed-in user who started it may complete it.
    const { data, error } = await db
        .from("user_mcp_oauth_states")
        .select("*")
        .eq("state_hash", stateHash(state))
        .eq("user_id", completingUserId)
        .gt("expires_at", new Date().toISOString())
        .maybeSingle();
    if (error) throw error;
    if (!data) throw new Error("OAuth state is invalid or expired.");
    const row = data as {
        id: string;
        user_id: string;
        connector_id: string;
        encrypted_state_config: string;
        state_config_iv: string;
        state_config_tag: string;
    };
    const decrypted = decryptString(
        row.encrypted_state_config,
        row.state_config_iv,
        row.state_config_tag,
    );
    if (!decrypted) throw new Error("OAuth state could not be decrypted.");
    const config = JSON.parse(decrypted) as OAuthStateConfig;
    const connector = await loadConnector(row.user_id, row.connector_id, db);
    // Started for other settings (a start that stored its state after a
    // settings change swept the pending ones): that sign-in is void.
    if (config.settings !== undefined && config.settings !== oauthSettingsKey(connector)) {
        await db.from("user_mcp_oauth_states").delete().eq("id", row.id);
        throw new Error("OAuth state is invalid or expired.");
    }
    const provider = new DbMcpOAuthProvider(
        db,
        connector,
        row.user_id,
        "initiate",
        config.redirectUri,
        state,
        true,
    );
    // Seed discovery on the code-exchange leg too: RFC 8707 wants the same
    // `resource` indicator in the token request as in the authorization
    // request, and without the metadata the SDK would omit it here even
    // though the authorization leg (seeded above) included it.
    const resourceMetadataUrl = await seedResourceMetadataUrl(
        connector.server_url,
    );
    const result = await runMcpOAuth(provider, {
        serverUrl: connector.server_url,
        authorizationCode: code,
        ...(resourceMetadataUrl ? { resourceMetadataUrl } : {}),
        fetchFn: guardedFetch,
    });
    if (result !== "AUTHORIZED") {
        throw new Error("OAuth authorization did not complete.");
    }
    await db.from("user_mcp_oauth_states").delete().eq("id", row.id);
    return { userId: row.user_id, connectorId: row.connector_id };
}
