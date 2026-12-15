/**
 * Registry of MCP-server providers that need behavior beyond the OAuth spec.
 *
 * The MCP authorization spec assumes a well-behaved, self-describing server:
 * discovery metadata that matches reality, RFC 7591 dynamic client
 * registration, and standard authorization parameters. Real providers each
 * break those assumptions in their own way (Google needs proprietary
 * offline-access parameters and a manually created OAuth client; its metadata
 * advertises an endpoint path that returns an HTML error page). Rather than
 * scattering `if (isGoogle…)` branches through the OAuth flow and error
 * formatting, each divergence lives here as one table entry, and the rest of
 * the code asks the table.
 */

export type McpOAuthProviderQuirks = {
    /** Stable identifier, used in log lines. */
    id: string;
    /** Human name used in operator-facing messages. */
    displayName: string;
    /**
     * The provider's own MCP server hostnames, matched exactly (lowercased,
     * without a trailing dot). Never a domain suffix: other tenants can host
     * content under the same zone (for example Cloud Storage buckets at
     * `<bucket>.storage.googleapis.com`), and a match attaches the operator's
     * OAuth client to the connector.
     */
    hosts: readonly string[];
    /**
     * Domain whose URLs get this provider's {@link endpointHint}, so a
     * mistyped URL on the provider's domain still gets pointed at the real
     * endpoint. Only text hints use it; credentials follow {@link hosts}.
     */
    hintDomain: string;
    /**
     * The authorization server the operator's OAuth client belongs to. A
     * connector's discovery must name exactly these before that client is
     * presented anywhere, so the client secret only ever reaches this
     * provider's token endpoint.
     */
    authorizationServer: {
        issuer: string;
        authorizationEndpoint: string;
        tokenEndpoint: string;
    };
    /**
     * Environment-variable prefix for a pre-configured OAuth client
     * (`<prefix>_CLIENT_ID`, `<prefix>_CLIENT_SECRET`, `<prefix>_SCOPE`).
     */
    envPrefix: string;
    /** Whether a pre-configured client is incomplete without its secret. */
    requiresClientSecret?: boolean;
    /**
     * Non-standard authorization-request query parameters the provider
     * requires. The MCP SDK builds a spec-compliant authorization URL and has
     * no hook for extras, so these are applied to the finished URL just before
     * the user is redirected to it.
     */
    authorizationParams?: Record<string, string>;
    /**
     * Set for providers that do NOT implement RFC 7591 dynamic client
     * registration. Returns a concise operator-facing explanation shown when
     * OAuth is attempted without a pre-configured client. Detailed,
     * deployment-specific setup steps live in docs/connectors.md.
     */
    setupInstructions?: () => string;
    /**
     * Optional hint appended to concise connector error messages, for
     * provider-specific traps (e.g. a wrong endpoint path that yields an
     * opaque generic error). Returns null when the error doesn't match the
     * trap.
     */
    endpointHint?: (url: URL, httpStatus: number) => string | null;
};

export const MCP_OAUTH_PROVIDERS: readonly McpOAuthProviderQuirks[] = [
    {
        id: "google",
        displayName: "Google",
        hosts: [
            "drivemcp.googleapis.com",
            "gmailmcp.googleapis.com",
            "calendarmcp.googleapis.com",
            "chatmcp.googleapis.com",
            "bigquery.googleapis.com",
        ],
        hintDomain: "googleapis.com",
        authorizationServer: {
            issuer: "https://accounts.google.com",
            authorizationEndpoint:
                "https://accounts.google.com/o/oauth2/v2/auth",
            tokenEndpoint: "https://oauth2.googleapis.com/token",
        },
        envPrefix: "GOOGLE_MCP_OAUTH",
        requiresClientSecret: true,
        // Google only returns a refresh token when the request opts into
        // offline access (`access_type=offline`), and only re-issues one when
        // it is forced to re-prompt for consent (`prompt=consent`). Google
        // does not implement the OIDC `offline_access` scope that the SDK
        // would otherwise handle on its own, so these proprietary parameters
        // are the supported way to obtain a durable refresh token. Without
        // them a Google connector authorizes once and then breaks as soon as
        // the short-lived access token expires.
        authorizationParams: { access_type: "offline", prompt: "consent" },
        setupInstructions: () =>
            "Google MCP requires administrator setup because Google does not " +
            "support dynamic client registration.",
        // Google's MCP endpoints are versioned, and their discovery metadata
        // advertises the UNversioned path (`…/mcp`), so hitting the advertised
        // path yields an opaque generic 400. Users who copy the URL from the
        // metadata (or from Google's own docs) land exactly there.
        endpointHint: (url, httpStatus) =>
            (httpStatus === 400 || httpStatus === 404) &&
            !/\/v\d+(\/|$)/.test(url.pathname)
                ? "Google's MCP endpoints are versioned — check the server URL " +
                  "(for example the Drive MCP endpoint is " +
                  "https://drivemcp.googleapis.com/mcp/v1, not /mcp)."
                : null,
    },
    {
        id: "slack",
        displayName: "Slack",
        // Slack's hosted MCP server lives on mcp.slack.com and is its own
        // issuer, but its authorization and token endpoints live on slack.com.
        hosts: ["mcp.slack.com"],
        hintDomain: "slack.com",
        authorizationServer: {
            issuer: "https://mcp.slack.com",
            authorizationEndpoint: "https://slack.com/oauth/v2_user/authorize",
            tokenEndpoint: "https://slack.com/api/oauth.v2.user.access",
        },
        envPrefix: "SLACK_MCP_OAUTH",
        requiresClientSecret: true,
        // No extra authorization parameters: unlike classic Slack OAuth
        // (which splits bot `scope` from user `user_scope`), the MCP
        // authorization endpoint `slack.com/oauth/v2_user/authorize` takes
        // user scopes in the standard `scope` parameter, which the MCP SDK
        // already fills from the server's protected-resource metadata.
        setupInstructions: () =>
            "Slack MCP requires administrator setup because Slack does not " +
            "support dynamic client registration.",
        // Slack serves exactly one MCP endpoint. Anything else on the
        // slack.com zone answers with a 302 redirect or an HTML page — the
        // SDK then fails with an opaque non-2xx error, so point the user at
        // the real endpoint instead of letting them puzzle over the status.
        endpointHint: (url, httpStatus) =>
            httpStatus >= 300 &&
            httpStatus !== 401 &&
            httpStatus !== 403 &&
            !(url.hostname.toLowerCase() === "mcp.slack.com" &&
                url.pathname === "/mcp")
                ? "Slack's hosted MCP endpoint is https://mcp.slack.com/mcp — " +
                  "other slack.com URLs answer with redirects or HTML error pages."
                : null,
    },
];

/**
 * Normalizes a hostname for provider matching: lowercase, and without the
 * trailing "." of the fully-qualified, absolute DNS form (`googleapis.com.`
 * names the same host as `googleapis.com`; `URL` preserves that dot, and an
 * unstripped absolute form would silently skip every provider quirk).
 */
function normalizedHostname(serverUrl: string | URL): string | null {
    try {
        const url =
            serverUrl instanceof URL ? serverUrl : new URL(serverUrl);
        return url.hostname.toLowerCase().replace(/\.$/, "");
    } catch {
        return null;
    }
}

export function mcpOAuthProviderFor(
    serverUrl: string | URL,
): McpOAuthProviderQuirks | null {
    const hostname = normalizedHostname(serverUrl);
    if (!hostname) return null;
    return (
        MCP_OAUTH_PROVIDERS.find((provider) =>
            provider.hosts.includes(hostname),
        ) ?? null
    );
}

/** The provider whose endpoint hints apply to a URL on its domain. */
export function mcpEndpointHintProviderFor(
    serverUrl: string | URL,
): McpOAuthProviderQuirks | null {
    const hostname = normalizedHostname(serverUrl);
    if (!hostname) return null;
    return (
        MCP_OAUTH_PROVIDERS.find(
            (provider) =>
                hostname === provider.hintDomain ||
                hostname.endsWith(`.${provider.hintDomain}`),
        ) ?? null
    );
}
