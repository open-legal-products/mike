// Credentials for the providers whose keys only work together with a
// non-secret setting: Amazon Bedrock (an API key, or for the deployment an
// IAM access key, scoped to an AWS region),
// Azure OpenAI and Azure AI Foundry (an API key scoped to one Azure resource),
// Google Vertex AI (a service-account key used in one location) and a user's
// own OpenAI-compatible endpoint (a key for one base URL).
//
// A key and its setting always come from the same source. A user's saved key
// travels with the region/endpoint the user saved next to it; the
// deployment's environment key travels with the environment's
// region/endpoint. Mixing them would send a user's key to the operator's
// Azure resource, or the operator's key to a resource the user chose.

import { canonicalHostname, isBlockedHostname } from "../mcp/types";
import { isBlockedIp } from "../privateIp";
import type { ProviderSettings, UserApiKeys } from "./types";

/** An IAM access key, signed with SigV4; only ever the deployment's own. */
export type BedrockAccessKey = {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
};
export type BedrockCredentials =
    | { apiKey: string; region: string }
    | (BedrockAccessKey & { region: string });
export type AzureCredentials = { apiKey: string; endpoint: string };
export type AzureFoundryCredentials = { apiKey: string; endpoint: string };
export type VertexServiceAccount = {
    clientEmail: string;
    privateKey: string;
    privateKeyId?: string;
    project: string;
};
export type VertexCredentials = VertexServiceAccount & { location: string };
export type CustomEndpointCredentials = { apiKey: string; baseUrl: string };

// AWS region codes: "us-east-1", "eu-central-2", "us-gov-west-1",
// "ap-southeast-5". Anything else is rejected rather than interpolated into
// the bedrock-runtime hostname.
const AWS_REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/;

// An Azure resource name is a single DNS label; azureEndpointUrl expands it
// to https://{name}.openai.azure.com.
const AZURE_RESOURCE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

// Full endpoints are limited to Azure's own AI hostnames. The endpoint is a
// user-supplied URL the backend sends requests (and the user's key) to, so an
// open URL would let any user point the server at an arbitrary host.
const AZURE_ENDPOINT_HOST_SUFFIXES = [
    ".openai.azure.com",
    ".cognitiveservices.azure.com",
    ".services.ai.azure.com",
];

// AWS partitions outside the commercial one have their own DNS suffix.
const AWS_PARTITION_DNS_SUFFIXES: ReadonlyArray<[RegExp, string]> = [
    [/^cn-/, "amazonaws.com.cn"],
    [/^us-isob-/, "sc2s.sgov.gov"],
    [/^us-isof-/, "csp.hci.ic.gov"],
    [/^us-iso-/, "c2s.ic.gov"],
    [/^eu-isoe-/, "cloud.adc-e.uk"],
    [/^eusc-/, "amazonaws.eu"],
];

/** The DNS suffix of the partition a (normalized) AWS region belongs to. */
export function awsDnsSuffix(region: string): string {
    return (
        AWS_PARTITION_DNS_SUFFIXES.find(([prefix]) => prefix.test(region))?.[1] ??
        "amazonaws.com"
    );
}

export function normalizeAwsRegion(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const region = value.trim().toLowerCase();
    return AWS_REGION_RE.test(region) ? region : null;
}

/**
 * The AWS origin for a Bedrock service in a region, e.g.
 * https://bedrock-runtime.eu-west-2.amazonaws.com. Built explicitly so the
 * SDK never falls back to AWS_ENDPOINT_URL* from the environment, which would
 * send a user's key to a host the operator configured for something else.
 */
export function bedrockServiceUrl(
    service: "bedrock" | "bedrock-runtime",
    region: string,
): string {
    return `https://${service}.${region}.${awsDnsSuffix(region)}`;
}

/**
 * An Azure OpenAI resource name ("contoso-openai") or an https endpoint on an
 * Azure AI hostname ("https://contoso-openai.openai.azure.com"), normalized
 * without a trailing slash. Returns null for anything else.
 */
export function normalizeAzureEndpoint(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 300) return null;
    if (AZURE_RESOURCE_NAME_RE.test(trimmed)) return trimmed.toLowerCase();

    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return null;
    }
    const hostname = url.hostname.toLowerCase();
    if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.port ||
        url.search ||
        url.hash ||
        !AZURE_ENDPOINT_HOST_SUFFIXES.some(
            (suffix) =>
                hostname.endsWith(suffix) && hostname.length > suffix.length,
        )
    ) {
        return null;
    }
    const path = url.pathname.replace(/\/+$/, "");
    return `https://${hostname}${path}`;
}

/**
 * The Azure AI Foundry resource a key belongs to, as an https origin. Accepts
 * a resource name ("contoso-foundry" → https://contoso-foundry.services.ai.azure.com)
 * or an https URL on an Azure AI hostname; any path is dropped because the
 * adapter appends the API path of the protocol each deployment speaks.
 */
export function normalizeAzureFoundryEndpoint(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (AZURE_RESOURCE_NAME_RE.test(trimmed)) {
        return `https://${trimmed.toLowerCase()}.services.ai.azure.com`;
    }
    const endpoint = normalizeAzureEndpoint(trimmed);
    return endpoint ? new URL(endpoint).origin : null;
}

// Vertex AI locations are a single DNS label interpolated into the API
// hostname: "us-central1", "europe-west4", or the multi-region "global",
// "us" and "eu".
const VERTEX_LOCATION_RE = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$/;

export function normalizeVertexLocation(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const location = value.trim().toLowerCase();
    return VERTEX_LOCATION_RE.test(location) ? location : null;
}

// A project id is interpolated into the request path. Legacy ids carry a
// domain prefix ("example.com:my-project").
const GCP_PROJECT_ID_RE = /^(?:[a-z0-9.-]{1,60}:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const SERVICE_ACCOUNT_EMAIL_RE = /^[^\s@]{1,100}@[a-z0-9.-]{1,150}\.gserviceaccount\.com$/i;
const MAX_SERVICE_ACCOUNT_KEY_LENGTH = 16_000;

/**
 * The fields Mike uses from a Google Cloud service-account key file, or null
 * when the value is not one. Only these fields are read: a key file's own
 * `token_uri` and `universe_domain` are ignored, so a crafted file cannot
 * redirect the token exchange to another host.
 */
export function parseVertexServiceAccount(
    value: unknown,
): VertexServiceAccount | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > MAX_SERVICE_ACCOUNT_KEY_LENGTH) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(trimmed);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return null;
    }
    const record = parsed as Record<string, unknown>;
    const clientEmail = record.client_email;
    const privateKey = record.private_key;
    const project = record.project_id;
    const privateKeyId = record.private_key_id;
    if (
        record.type !== "service_account" ||
        typeof clientEmail !== "string" ||
        !SERVICE_ACCOUNT_EMAIL_RE.test(clientEmail) ||
        typeof privateKey !== "string" ||
        !privateKey.includes("-----BEGIN PRIVATE KEY-----") ||
        typeof project !== "string" ||
        !GCP_PROJECT_ID_RE.test(project)
    ) {
        return null;
    }
    return {
        clientEmail,
        privateKey,
        project,
        ...(typeof privateKeyId === "string" && privateKeyId
            ? { privateKeyId }
            : {}),
    };
}

/**
 * How egress-guard errors name a custom endpoint's URL ("Model endpoint URL
 * resolves to a blocked network address."), for every caller that fetches it.
 */
export const CUSTOM_ENDPOINT_URL_LABEL = "Model endpoint URL";

/**
 * The base URL of a user's own OpenAI-compatible endpoint, without a trailing
 * slash, or null when it is not acceptable. The backend sends requests and
 * the user's key to this URL, so it must be public https: no credentials,
 * query or fragment, and no loopback, private or cloud-metadata host. This
 * is the save-time check; requests additionally go through the DNS-pinning
 * guarded fetch, which rejects a public name that resolves privately.
 */
export function normalizeCustomBaseUrl(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 300) return null;
    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return null;
    }
    const hostname = canonicalHostname(url);
    const literalHost =
        hostname.startsWith("[") && hostname.endsWith("]")
            ? hostname.slice(1, -1)
            : hostname;
    const isIpLiteral = /^[\d.]+$/.test(literalHost) || literalHost.includes(":");
    if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !hostname ||
        isBlockedHostname(hostname) ||
        (isIpLiteral ? isBlockedIp(literalHost) : !hostname.includes("."))
    ) {
        return null;
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

// The host @ai-sdk/azure addresses for a bare resource name
// (createAzure({ resourceName }) -> https://{name}.openai.azure.com/openai).
const AZURE_RESOURCE_NAME_HOST_SUFFIX = ".openai.azure.com";

/**
 * The https URL a normalized Azure OpenAI endpoint (see
 * normalizeAzureEndpoint) is reached at: a bare resource name is
 * https://{name}.openai.azure.com, a URL is itself. The single place that
 * expands a resource name, so the host a request goes to and the host a
 * saved key is bound to (credentialEndpointHost) cannot disagree.
 */
export function azureEndpointUrl(endpoint: string): URL {
    return new URL(
        endpoint.startsWith("https://")
            ? endpoint
            : `https://${endpoint}${AZURE_RESOURCE_NAME_HOST_SUFFIX}`,
    );
}

/**
 * How `createAzure` should address a normalized endpoint. Always an explicit
 * baseURL, built by azureEndpointUrl: for a resource name it is exactly the
 * URL the SDK's own resourceName option would build, and it leaves the SDK
 * no AZURE_RESOURCE_NAME environment fallback to reach for.
 */
export function azureClientTarget(endpoint: string): { baseURL: string } {
    const url = azureEndpointUrl(endpoint);
    const path = url.pathname.replace(/\/+$/, "");
    // A bare host has no API path; the SDK appends /v1 to an /openai base.
    return { baseURL: `${url.origin}${path || "/openai"}` };
}

/** Providers whose setting is the host their key is sent to. */
const ENDPOINT_SCOPED_PROVIDERS = ["azure", "azure-foundry", "custom"] as const;
export type EndpointScopedProvider = (typeof ENDPOINT_SCOPED_PROVIDERS)[number];

export function isEndpointScopedProvider(
    provider: string,
): provider is EndpointScopedProvider {
    return (ENDPOINT_SCOPED_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * The host a key for an endpoint-scoped provider is sent to, read from its
 * normalized settings; null when the settings do not name one. Bedrock
 * regions and Vertex locations are not endpoints in this sense: they only
 * pick a region of the same cloud provider's own API, where the key is the
 * only one valid.
 */
export function credentialEndpointHost(
    provider: EndpointScopedProvider,
    settings: ProviderSettings,
): string | null {
    if (provider === "azure") {
        const endpoint = settings.azure?.endpoint;
        return endpoint ? azureEndpointUrl(endpoint).host : null;
    }
    const value =
        provider === "custom"
            ? settings.custom?.baseUrl
            : settings["azure-foundry"]?.endpoint;
    // Both normalize to an https URL (a Foundry resource name is expanded
    // by normalizeAzureFoundryEndpoint).
    return value ? new URL(value).host : null;
}

export function envBedrockApiKey(): string | null {
    return process.env.AWS_BEARER_TOKEN_BEDROCK?.trim() || null;
}

/**
 * The deployment's IAM access key for Bedrock, from Bedrock's own variables.
 * The standard AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY are never read: a
 * deployment may hold those for object storage, not for model calls.
 */
export function envBedrockAccessKey(): BedrockAccessKey | null {
    const accessKeyId = process.env.BEDROCK_AWS_ACCESS_KEY_ID?.trim();
    const secretAccessKey = process.env.BEDROCK_AWS_SECRET_ACCESS_KEY?.trim();
    if (!accessKeyId || !secretAccessKey) return null;
    const sessionToken = process.env.BEDROCK_AWS_SESSION_TOKEN?.trim();
    return {
        accessKeyId,
        secretAccessKey,
        ...(sessionToken ? { sessionToken } : {}),
    };
}

export function envBedrockRegion(): string | null {
    return normalizeAwsRegion(
        process.env.BEDROCK_AWS_REGION?.trim() || process.env.AWS_REGION,
    );
}

export function envAzureApiKey(): string | null {
    return process.env.AZURE_API_KEY?.trim() || null;
}

export function envAzureEndpoint(): string | null {
    return normalizeAzureEndpoint(
        process.env.AZURE_OPENAI_ENDPOINT?.trim() ||
            process.env.AZURE_RESOURCE_NAME,
    );
}

export function envAzureFoundryCredentials(): AzureFoundryCredentials | null {
    const apiKey = process.env.AZURE_FOUNDRY_API_KEY?.trim();
    const endpoint = normalizeAzureFoundryEndpoint(
        process.env.AZURE_FOUNDRY_ENDPOINT,
    );
    return apiKey && endpoint ? { apiKey, endpoint } : null;
}

/** The deployment's own service-account key, exactly as configured. */
export function envVertexServiceAccountKey(): string | null {
    return process.env.GOOGLE_VERTEX_CREDENTIALS_JSON?.trim() || null;
}

/** The deployment's own Vertex AI credentials, when both halves are valid. */
export function envVertexCredentials(): VertexCredentials | null {
    const account = parseVertexServiceAccount(envVertexServiceAccountKey());
    const location = normalizeVertexLocation(
        process.env.GOOGLE_VERTEX_LOCATION,
    );
    return account && location ? { ...account, location } : null;
}

/**
 * The deployment's own Bedrock credentials, when a key and the region are
 * both set. An API key wins over an access key when both are configured.
 */
export function envBedrockCredentials(): BedrockCredentials | null {
    const region = envBedrockRegion();
    if (!region) return null;
    const apiKey = envBedrockApiKey();
    if (apiKey) return { apiKey, region };
    const accessKey = envBedrockAccessKey();
    return accessKey ? { ...accessKey, region } : null;
}

/** Whether two sets of Bedrock credentials are the same key in the same region. */
export function sameBedrockCredentials(
    a: BedrockCredentials,
    b: BedrockCredentials,
): boolean {
    if (a.region !== b.region) return false;
    if ("apiKey" in a || "apiKey" in b) {
        return "apiKey" in a && "apiKey" in b && a.apiKey === b.apiKey;
    }
    return (
        a.accessKeyId === b.accessKeyId &&
        a.secretAccessKey === b.secretAccessKey &&
        a.sessionToken === b.sessionToken
    );
}

/** The deployment's own Azure OpenAI credentials, when both halves are set. */
export function envAzureCredentials(): AzureCredentials | null {
    const apiKey = envAzureApiKey();
    const endpoint = envAzureEndpoint();
    return apiKey && endpoint ? { apiKey, endpoint } : null;
}

/**
 * True when the user switched the provider off, or saved a key for it whose
 * setting no longer validates. Either way the user has opted out of the
 * deployment's credentials, so there is no environment fallback.
 */
function userTurnedAway(
    apiKeys: UserApiKeys | undefined,
    provider: string,
): boolean {
    return (
        !!apiKeys?.disabledProviders?.includes(provider) ||
        !!apiKeys?.unusableProviders?.includes(provider)
    );
}

/**
 * Bedrock credentials for a request. A key in `apiKeys` must arrive with its
 * region; a key without one is unusable rather than paired with the
 * environment's region. The environment's own entry is read again from the
 * environment, because a deployment's access key is more than the one
 * string `apiKeys` holds for it.
 */
export function bedrockCredentials(
    apiKeys?: UserApiKeys,
): BedrockCredentials | null {
    if (userTurnedAway(apiKeys, "bedrock")) return null;
    const apiKey = apiKeys?.bedrock?.trim();
    if (apiKey && apiKeys?.keySources?.bedrock !== "env") {
        const region = normalizeAwsRegion(
            apiKeys?.providerSettings?.bedrock?.region,
        );
        return region ? { apiKey, region } : null;
    }
    return envBedrockCredentials();
}

/** Azure OpenAI credentials for a request; see bedrockCredentials. */
export function azureCredentials(
    apiKeys?: UserApiKeys,
): AzureCredentials | null {
    if (userTurnedAway(apiKeys, "azure")) return null;
    const apiKey = apiKeys?.azure?.trim();
    if (apiKey) {
        const endpoint = normalizeAzureEndpoint(
            apiKeys?.providerSettings?.azure?.endpoint,
        );
        return endpoint ? { apiKey, endpoint } : null;
    }
    return envAzureCredentials();
}

/** Azure AI Foundry credentials for a request; see bedrockCredentials. */
export function azureFoundryCredentials(
    apiKeys?: UserApiKeys,
): AzureFoundryCredentials | null {
    if (userTurnedAway(apiKeys, "azure-foundry")) return null;
    const apiKey = apiKeys?.["azure-foundry"]?.trim();
    if (apiKey) {
        const endpoint = normalizeAzureFoundryEndpoint(
            apiKeys?.providerSettings?.["azure-foundry"]?.endpoint,
        );
        return endpoint ? { apiKey, endpoint } : null;
    }
    return envAzureFoundryCredentials();
}

/**
 * Vertex AI credentials for a request; see bedrockCredentials. The key is the
 * service-account JSON, which also names the project.
 */
export function vertexCredentials(
    apiKeys?: UserApiKeys,
): VertexCredentials | null {
    if (userTurnedAway(apiKeys, "vertex")) return null;
    const key = apiKeys?.vertex?.trim();
    if (key) {
        const account = parseVertexServiceAccount(key);
        const location = normalizeVertexLocation(
            apiKeys?.providerSettings?.vertex?.location,
        );
        return account && location ? { ...account, location } : null;
    }
    return envVertexCredentials();
}

/**
 * A user's own OpenAI-compatible endpoint. There is no environment fallback:
 * deployments declare shared endpoints in MIKE_MODEL_CONFIG_JSON instead.
 */
export function customEndpointCredentials(
    apiKeys?: UserApiKeys,
): CustomEndpointCredentials | null {
    if (userTurnedAway(apiKeys, "custom")) return null;
    const apiKey = apiKeys?.custom?.trim();
    const baseUrl = normalizeCustomBaseUrl(
        apiKeys?.providerSettings?.custom?.baseUrl,
    );
    return apiKey && baseUrl ? { apiKey, baseUrl } : null;
}
