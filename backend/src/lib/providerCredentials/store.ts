import type { ApiKeyProvider, ApiKeyOwner, SettingsApiKeyProvider, ApiKeyStatus } from "./types";
export type {
    ApiKeyProvider,
    ApiKeySource,
    ApiKeyOwner,
    SettingsApiKeyProvider,
    ApiKeyStatus,
} from "./types";
import crypto from "crypto";
import { createServerSupabase } from "../supabase";
import type { Db } from "../supabase";
import { firstRow } from "../db/types";
import { requestsActAsUser } from "../requestAccessMode";
import { logError } from "../log";
import { AppError } from "../appError";
import { reportError } from "../observability/sentry";
import { recordStoredCredentialUse } from "../storedCredentials";
import type { ProviderSettings, UserApiKeys } from "../llm";
import {
    envAzureCredentials,
    envAzureFoundryCredentials,
    envBedrockCredentials,
    envVertexCredentials,
    envVertexServiceAccountKey,
    normalizeAwsRegion,
    normalizeAzureEndpoint,
    normalizeAzureFoundryEndpoint,
    normalizeCustomBaseUrl,
    normalizeVertexLocation,
} from "../llm/cloudProviders";
import { WEB_SEARCH_BACKENDS } from "../webSearch";
import { isDesktopBackend, isProviderOffered } from "../desktop";
import {
    type ConnectorOwner,
    personalConnectorOwner,
    workspaceFilter,
} from "../connectorOwner";

const OWNER_TABLE = {
    user: { table: "user_api_keys", column: "user_id" },
    org: { table: "org_api_keys", column: "org_id" },
} as const;

/**
 * A person's own keys and CourtListener token are closed tables in
 * DB_ACCESS_MODE=user: the request reaches them through functions that hand
 * a user only their own ciphertext (20261229_15_rls_accounts.sql). With the
 * secret key the tables are read and written as before.
 */
export function personalCredentialsViaFunctions(owner: { kind: string }): boolean {
    return owner.kind === "user" && requestsActAsUser();
}

/**
 * An organization's keys are a closed table in DB_ACCESS_MODE=user as well:
 * members read them, and its owners and admins change them, through the
 * functions in 20261229_13_rls_orgs.sql.
 */
export function orgCredentialsViaFunctions(owner: { kind: string }): boolean {
    return owner.kind === "org" && requestsActAsUser();
}

async function orgKeyRows(orgId: string, db: Db): Promise<EncryptedKeyRow[]> {
    const { data, error } = await db.rpc("org_api_key_secrets", { p_org_id: orgId });
    if (error) throw error;
    return (data ?? []) as EncryptedKeyRow[];
}

async function personalKeyRows(userId: string, db: Db): Promise<EncryptedKeyRow[]> {
    const { data, error } = await db.rpc("user_api_key_rows", { p_user_id: userId });
    if (error) throw error;
    return (data ?? []) as EncryptedKeyRow[];
}

export const userKeyOwner = (userId: string): ApiKeyOwner => ({
    kind: "user",
    id: userId,
});
export const orgKeyOwner = (orgId: string): ApiKeyOwner => ({
    kind: "org",
    id: orgId,
});

type EncryptedKeyRow = {
    id?: string;
    provider: ApiKeyProvider;
    // Null on a disabled key whose secret the idle cleanup erased
    // (lib/storedCredentials.ts): the row still turns the provider off.
    encrypted_key: string | null;
    iv: string | null;
    auth_tag: string | null;
    settings?: unknown;
    enabled?: boolean;
};

const PROVIDERS: ApiKeyProvider[] = [
    "claude",
    "gemini",
    "openai",
    "mistral",
    "openrouter",
    "vercel",
    "opencode-go",
    "bedrock",
    "azure",
    "azure-foundry",
    "vertex",
    "xai",
    "custom",
    "courtlistener",
    ...WEB_SEARCH_BACKENDS,
];

const SETTINGS_PROVIDERS: readonly SettingsApiKeyProvider[] = [
    "bedrock",
    "azure",
    "azure-foundry",
    "vertex",
    "custom",
];

export function isSettingsApiKeyProvider(
    provider: ApiKeyProvider,
): provider is SettingsApiKeyProvider {
    return (SETTINGS_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * Validate the setting a key must be saved with ({ region }, { endpoint },
 * { location } or { baseUrl }) and return it as a one-entry
 * ProviderSettings, or null when the value is missing or malformed.
 */
export function normalizeProviderSettings(
    provider: SettingsApiKeyProvider,
    value: unknown,
): ProviderSettings | null {
    const record =
        value && typeof value === "object"
            ? (value as Record<string, unknown>)
            : {};
    if (provider === "bedrock") {
        const region = normalizeAwsRegion(record.region);
        return region ? { bedrock: { region } } : null;
    }
    if (provider === "azure") {
        const endpoint = normalizeAzureEndpoint(record.endpoint);
        return endpoint ? { azure: { endpoint } } : null;
    }
    if (provider === "azure-foundry") {
        const endpoint = normalizeAzureFoundryEndpoint(record.endpoint);
        return endpoint ? { "azure-foundry": { endpoint } } : null;
    }
    if (provider === "vertex") {
        const location = normalizeVertexLocation(record.location);
        return location ? { vertex: { location } } : null;
    }
    const baseUrl = normalizeCustomBaseUrl(record.baseUrl);
    return baseUrl ? { custom: { baseUrl } } : null;
}

function envApiKey(provider: ApiKeyProvider): string | null {
    if (!isProviderOffered(provider)) return null;
    switch (provider) {
        case "claude":
            return (
                process.env.ANTHROPIC_API_KEY?.trim() ||
                process.env.CLAUDE_API_KEY?.trim() ||
                null
            );
        case "gemini":
            return process.env.GEMINI_API_KEY?.trim() || null;
        case "mistral":
            return process.env.MISTRAL_API_KEY?.trim() || null;
        case "openai":
            return process.env.OPENAI_API_KEY?.trim() || null;
        case "openrouter":
            return process.env.OPENROUTER_API_KEY?.trim() || null;
        case "vercel":
            return (
                process.env.AI_GATEWAY_API_KEY?.trim() ||
                process.env.VERCEL_AI_GATEWAY_API_KEY?.trim() ||
                null
            );
        case "opencode-go":
            return process.env.OPENCODE_API_KEY?.trim() || null;
        // A cloud key without its region/endpoint cannot be used, so the
        // environment only counts as configured when both halves are set.
        case "bedrock":
            return envBedrockCredentials()?.apiKey ?? null;
        case "azure":
            return envAzureCredentials()?.apiKey ?? null;
        case "azure-foundry":
            return envAzureFoundryCredentials()?.apiKey ?? null;
        case "vertex":
            return envVertexCredentials() ? envVertexServiceAccountKey() : null;
        case "xai":
            return process.env.XAI_API_KEY?.trim() || null;
        // A custom endpoint is always the user's own; deployments declare
        // shared endpoints in MIKE_MODEL_CONFIG_JSON.
        case "custom":
            return null;
        // CourtListener is a connector: each user (or their organization)
        // saves its own token, as with every other connection.
        case "courtlistener":
            return null;
        case "brave":
            return process.env.BRAVE_SEARCH_API_KEY?.trim() || null;
        case "tavily":
            return process.env.TAVILY_API_KEY?.trim() || null;
        case "deepseek":
            return process.env.DEEPSEEK_SEARCH_API_KEY?.trim() || null;
        default:
            return null;
    }
}

export function hasEnvApiKey(provider: ApiKeyProvider): boolean {
    return !!envApiKey(provider);
}

const KEY_SALT = "mike-user-api-keys-v1";
// scryptSync is deliberately slow (~40ms); deriving it on every encrypt and
// decrypt made key reads dominate request latency. The secret and salt are
// fixed for the process lifetime, so cache the derived key per pair.
const derivedKeys = new Map<string, Buffer>();

function encryptionKey(): Buffer {
    const secret = process.env.USER_API_KEYS_ENCRYPTION_SECRET;
    if (!secret) {
        throw Object.assign(new AppError("configuration.encryption_secret_missing", "USER_API_KEYS_ENCRYPTION_SECRET is not configured"), { code: "configuration_invalid", configurationFields: ["USER_API_KEYS_ENCRYPTION_SECRET"] });
    }
    const cacheKey = `${KEY_SALT}:${secret}`;
    const cached = derivedKeys.get(cacheKey);
    if (cached) return cached;
    const derived = crypto.scryptSync(secret, KEY_SALT, 32);
    derivedKeys.set(cacheKey, derived);
    return derived;
}

function encrypt(value: string): Omit<EncryptedKeyRow, "provider"> {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
    const encrypted = Buffer.concat([
        cipher.update(value, "utf8"),
        cipher.final(),
    ]);
    return {
        encrypted_key: encrypted.toString("base64"),
        iv: iv.toString("base64"),
        auth_tag: cipher.getAuthTag().toString("base64"),
    };
}

function decrypt(row: EncryptedKeyRow): string | null {
    if (!row.encrypted_key || !row.iv || !row.auth_tag) return null;
    try {
        const decipher = crypto.createDecipheriv(
            "aes-256-gcm",
            encryptionKey(),
            Buffer.from(row.iv, "base64"),
        );
        decipher.setAuthTag(Buffer.from(row.auth_tag, "base64"));
        const decrypted = Buffer.concat([
            decipher.update(Buffer.from(row.encrypted_key, "base64")),
            decipher.final(),
        ]);
        return decrypted.toString("utf8");
    } catch (err) {
        reportError(err, { tags: { operation: "credentials.decrypt", component: "provider-credentials" } });
        logError("user-api-keys", err, {
            detail: "failed to decrypt stored key",
            provider: row.provider,
        });
        return null;
    }
}

/** A provider this backend offers: one it does not is as unknown as a misspelt one. */
function isProvider(value: string): value is ApiKeyProvider {
    return (PROVIDERS as string[]).includes(value) && isProviderOffered(value);
}

export function normalizeApiKeyProvider(value: string): ApiKeyProvider | null {
    return isProvider(value) ? value : null;
}

export function getUserApiKeyStatus(
    userId: string,
    db: Db = createServerSupabase(),
): Promise<ApiKeyStatus> {
    return getApiKeyStatusFor(userKeyOwner(userId), db);
}

/**
 * Which providers `owner` has a usable key for, without any secret. For an
 * organization this is what its admins see in settings; the deployment's
 * environment keys are reported for both, since they sit under either.
 */
export async function getApiKeyStatusFor(
    owner: ApiKeyOwner,
    db: Db = createServerSupabase(),
): Promise<ApiKeyStatus> {
    const status = envApiKeyStatus();
    if (personalCredentialsViaFunctions(owner)) {
        const rows = await ownKeyStatusRows(db);
        overlayStatusRows(status, rows.filter((row) => row.source === "key"), owner.kind);
        const courtListener = rows.find((row) => row.source === "courtlistener");
        overlayCourtListenerStatus(status, {
            enabled: courtListener ? courtListener.enabled !== false : true,
            token: courtListener?.has_secret ? STORED_SECRET : null,
        });
        return status;
    }
    overlayStatusRows(status, await loadStatusRows(owner, db), owner.kind);
    if (owner.kind === "user")
        overlayCourtListenerStatus(
            status,
            await readCourtListenerConnection(personalConnectorOwner(owner.id), db),
        );
    return status;
}

/** Stands for a stored token in a status that never reads the token. */
const STORED_SECRET = "stored";

type OwnStatusRow = StatusRow & { source: unknown; has_secret: unknown };

/**
 * The signed-in user's own key status, from a function that returns no key
 * material (20261229_11). A session that still owes its second factor may
 * call it, which the functions returning ciphertext refuse, so the profile
 * loads before the code is entered.
 */
async function ownKeyStatusRows(db: Db): Promise<OwnStatusRow[]> {
    const { data, error } = await db.rpc("own_api_key_status");
    if (error) throw error;
    return (data ?? []) as OwnStatusRow[];
}

/**
 * What a member can run inside an organization, without any secret: the
 * status counterpart of getEffectiveApiKeys, built from the same layers in
 * the same order, so the model picker and the request agree. `sources` says
 * whose key a provider would run on.
 */
export async function getEffectiveApiKeyStatus(
    userId: string,
    orgId: string,
    db: Db = createServerSupabase(),
): Promise<ApiKeyStatus> {
    if (!(await isOrgMember(userId, orgId, db)))
        return getUserApiKeyStatus(userId, db);
    const status = envApiKeyStatus();
    overlayCourtListenerStatus(
        status,
        await readCourtListenerConnection({ userId, orgId }, db),
    );
    overlayStatusRows(
        status,
        await loadStatusRows(orgKeyOwner(orgId), db),
        "org",
    );
    return status;
}

type StatusRow = { provider: unknown; settings: unknown; enabled: unknown };

async function loadStatusRows(owner: ApiKeyOwner, db: Db): Promise<StatusRow[]> {
    if (personalCredentialsViaFunctions(owner))
        return (await personalKeyRows(owner.id, db)).map(({ provider, settings, enabled }) => ({
            provider,
            settings,
            enabled,
        }));
    if (orgCredentialsViaFunctions(owner)) {
        const { data, error } = await db.rpc("org_api_key_status", { p_org_id: owner.id });
        if (error) throw error;
        return (data ?? []) as StatusRow[];
    }
    const { table, column } = OWNER_TABLE[owner.kind];
    const { data, error } = await db
        .from(table)
        .select("provider, settings, enabled")
        .eq(column, owner.id);
    if (error) {
        if (owner.kind === "org" && isMissingOrgKeySchema(error)) return [];
        throw error;
    }
    return (data ?? []) as StatusRow[];
}

/** The deployment's own keys, as a status: what sits under every owner. */
function envApiKeyStatus(): ApiKeyStatus {
    const status: ApiKeyStatus = {
        claude: false,
        gemini: false,
        openai: false,
        mistral: false,
        openrouter: false,
        vercel: false,
        "opencode-go": false,
        bedrock: false,
        azure: false,
        "azure-foundry": false,
        vertex: false,
        xai: false,
        custom: false,
        courtlistener: false,
        brave: false,
        tavily: false,
        deepseek: false,
        sources: {
            claude: null,
            gemini: null,
            openai: null,
            mistral: null,
            openrouter: null,
            vercel: null,
            "opencode-go": null,
            bedrock: null,
            azure: null,
            "azure-foundry": null,
            vertex: null,
            xai: null,
            custom: null,
            courtlistener: null,
            brave: null,
            tavily: null,
            deepseek: null,
        },
        settings: {},
        enabled: {},
    };

    for (const provider of PROVIDERS) {
        if (hasEnvApiKey(provider)) {
            status[provider] = true;
            status.sources[provider] = "env";
        }
    }
    if (isDesktopBackend()) status.providers = PROVIDERS.filter(isProviderOffered);
    return status;
}

/** Lay one owner's saved rows over `status`, in place (see overlayKeyRows). */
function overlayStatusRows(
    status: ApiKeyStatus,
    rows: StatusRow[],
    kind: ApiKeyOwner["kind"],
): void {
    for (const row of rows) {
        const provider = normalizeApiKeyProvider(String(row.provider));
        if (!provider) continue;
        status.enabled[provider] = row.enabled !== false;
        // This owner's row is the newer answer: an earlier layer's setting
        // for the provider does not describe the key that will run.
        if (isSettingsApiKeyProvider(provider))
            delete (status.settings as Record<string, unknown>)[provider];
        if (row.enabled === false) {
            status[provider] = false;
            status.sources[provider] = kind;
        }
        if (isSettingsApiKeyProvider(provider)) {
            // A saved key without a valid setting cannot be used; report it
            // as not configured rather than as a key that will fail later.
            // Not as the environment's key either: getUserApiKeys does not
            // fall back to it for this user (see unusableProviders).
            const settings = normalizeProviderSettings(provider, row.settings);
            if (!settings) {
                status[provider] = false;
                status.sources[provider] = null;
                continue;
            }
            Object.assign(status.settings, settings);
        }
        status[provider] = row.enabled !== false;
        status.sources[provider] = kind;
    }
}

/** The deployment's own keys: what everybody has before any saved key. */
function envApiKeys(): UserApiKeys {
    const apiKeys: UserApiKeys = {
        claude: envApiKey("claude"),
        gemini: envApiKey("gemini"),
        openai: envApiKey("openai"),
        mistral: envApiKey("mistral"),
        openrouter: envApiKey("openrouter"),
        vercel: envApiKey("vercel"),
        "opencode-go": envApiKey("opencode-go"),
        bedrock: envApiKey("bedrock"),
        azure: envApiKey("azure"),
        "azure-foundry": envApiKey("azure-foundry"),
        vertex: envApiKey("vertex"),
        xai: envApiKey("xai"),
        custom: envApiKey("custom"),
        courtlistener: envApiKey("courtlistener"),
        brave: envApiKey("brave"),
        tavily: envApiKey("tavily"),
        deepseek: envApiKey("deepseek"),
    };
    const envBedrock = envBedrockCredentials();
    const envAzure = envAzureCredentials();
    const envAzureFoundry = envAzureFoundryCredentials();
    const envVertex = envVertexCredentials();
    apiKeys.providerSettings = {
        bedrock: envBedrock ? { region: envBedrock.region } : null,
        azure: envAzure ? { endpoint: envAzure.endpoint } : null,
        "azure-foundry": envAzureFoundry
            ? { endpoint: envAzureFoundry.endpoint }
            : null,
        vertex: envVertex ? { location: envVertex.location } : null,
        custom: null,
    };
    apiKeys.keySources = {};
    for (const provider of PROVIDERS) {
        if (apiKeys[provider]) apiKeys.keySources[provider] = "env";
    }
    return apiKeys;
}

async function loadKeyRows(
    owner: ApiKeyOwner,
    db: Db,
): Promise<EncryptedKeyRow[]> {
    if (personalCredentialsViaFunctions(owner)) return personalKeyRows(owner.id, db);
    if (orgCredentialsViaFunctions(owner)) return orgKeyRows(owner.id, db);
    const { table, column } = OWNER_TABLE[owner.kind];
    const { data, error } = await db
        .from(table)
        .select("id, provider, encrypted_key, iv, auth_tag, settings, enabled")
        .eq(column, owner.id);
    if (error) {
        if (owner.kind === "org" && isMissingOrgKeySchema(error)) return [];
        throw error;
    }
    return (data ?? []) as EncryptedKeyRow[];
}

// Deploy-before-migrate tolerance for organization keys (20261012_02). A
// direct connection reports a missing table or column as 42P01 / 42703;
// PostgREST reports one missing from its schema cache as PGRST205 /
// PGRST204. Until the migration lands an organization simply has no keys of
// its own.
function isMissingOrgKeySchema(error: unknown): boolean {
    const code = (error as { code?: unknown } | null)?.code;
    return (
        code === "42P01" ||
        code === "42703" ||
        code === "PGRST205" ||
        code === "PGRST204"
    );
}

/**
 * Whether an organization's keys apply to one person: not when they are not
 * a member, or the organization is gone.
 */
async function isOrgMember(
    userId: string,
    orgId: string,
    db: Db,
): Promise<boolean> {
    const { data, error } = await db
        .from("org_members")
        .select("org_id, organizations!inner(id)")
        .is("organizations.deleted_at", null)
        .eq("org_id", orgId)
        .eq("user_id", userId)
        .maybeSingle();
    if (error) throw error;
    return !!data;
}

const without = <T,>(
    list: readonly T[] | undefined,
    value: T,
): T[] | undefined => {
    const next = (list ?? []).filter((item) => item !== value);
    return next.length > 0 ? next : undefined;
};

/**
 * Lay one owner's saved keys over `apiKeys`, in place. With `recordUseIn`,
 * each one handed on is recorded as used there (lib/storedCredentials.ts);
 * null is a read that hands no key to any work. Each row REPLACES
 * whatever was there for its provider, key and setting together, so a saved
 * key never runs against somebody else's region or resource:
 *
 *   - a usable key takes the provider over
 *   - a disabled key turns the provider off, underlying keys included
 *   - a key whose setting no longer validates makes the provider unusable,
 *     and the keys beneath it must not quietly take its place
 *
 * Any earlier layer's verdict on the provider is cleared first: this owner's
 * row is the newer answer.
 */
function overlayKeyRows(
    apiKeys: UserApiKeys,
    rows: EncryptedKeyRow[],
    kind: ApiKeyOwner["kind"],
    recordUseIn: Db | null,
): void {
    const providerSettings: ProviderSettings = (apiKeys.providerSettings ??=
        {});
    const keySources = (apiKeys.keySources ??= {});
    for (const row of rows) {
        const provider = normalizeApiKeyProvider(row.provider);
        if (!provider) continue;
        if (row.enabled === false) {
            apiKeys[provider] = null;
            delete keySources[provider];
            apiKeys.unusableProviders = without(
                apiKeys.unusableProviders,
                provider,
            );
            apiKeys.disabledProviders = [
                ...(without(apiKeys.disabledProviders, provider) ?? []),
                provider,
            ];
            if (isSettingsApiKeyProvider(provider)) providerSettings[provider] = null;
            continue;
        }
        const savedKey = decrypt(row)?.trim() || null;
        if (!savedKey) continue;
        apiKeys.disabledProviders = without(apiKeys.disabledProviders, provider);
        apiKeys.unusableProviders = without(apiKeys.unusableProviders, provider);
        if (isSettingsApiKeyProvider(provider)) {
            // The saved key replaces the underlying key AND setting, so it
            // never runs against the operator's region or resource.
            const settings = normalizeProviderSettings(provider, row.settings);
            if (!settings) {
                // The saved key is unusable without its setting, and the
                // pair beneath must not quietly take its place: drop both
                // and mark the provider so cloudProviders.ts does not fall
                // back to the deployment's credentials either.
                apiKeys[provider] = null;
                delete keySources[provider];
                providerSettings[provider] = null;
                apiKeys.unusableProviders = [
                    ...(apiKeys.unusableProviders ?? []),
                    provider,
                ];
                continue;
            }
            Object.assign(providerSettings, settings);
        }
        apiKeys[provider] = savedKey;
        keySources[provider] = kind;
        if (recordUseIn)
            recordStoredCredentialUse(recordUseIn, OWNER_TABLE[kind].table, row.id);
    }
}

/**
 * `recordUse: false` is for a caller that only looks at which keys exist (a
 * model list built without calling any provider) and hands none to work:
 * such a read must not keep an unused credential from going idle. Loading
 * keys to run work records every saved key in the set, whichever provider
 * the work then calls.
 */
export type ApiKeyLoadOptions = { recordUse?: boolean };

export async function getUserApiKeys(
    userId: string,
    db: Db = createServerSupabase(),
    options: ApiKeyLoadOptions = {},
): Promise<UserApiKeys> {
    const recordUseIn = options.recordUse === false ? null : db;
    const apiKeys = envApiKeys();
    overlayKeyRows(
        apiKeys,
        await loadKeyRows(userKeyOwner(userId), db),
        "user",
        recordUseIn,
    );
    overlayCourtListenerKey(
        apiKeys,
        await readCourtListenerConnection(personalConnectorOwner(userId), db),
        recordUseIn,
    );
    return apiKeys;
}

/**
 * The keys a piece of work runs on.
 *
 * Personal work (`orgId` null) runs on the caller's keys, as it always has.
 * Work inside an organization runs only on centrally provided keys: the
 * organization's key for a provider when it has one — the firm pays for it,
 * under the firm's terms with the provider — and the deployment's
 * otherwise. A member's own key never touches the organization's work. Their
 * own CourtListener token for the organization still applies: it is a
 * connector they set up in that workspace, not a model key.
 *
 * `orgId` comes from the content being worked on, which the caller has
 * already been authorised for. Membership is checked again here anyway: an
 * organization's key is a credential, and handing it to somebody on the
 * strength of an id alone is the wrong default.
 */
export async function getEffectiveApiKeys(
    userId: string,
    orgId: string | null | undefined,
    db: Db = createServerSupabase(),
    options: ApiKeyLoadOptions = {},
): Promise<UserApiKeys> {
    if (!orgId) return getUserApiKeys(userId, db, options);

    if (!(await isOrgMember(userId, orgId, db)))
        return getUserApiKeys(userId, db, options);

    const recordUseIn = options.recordUse === false ? null : db;
    const apiKeys = envApiKeys();
    // The member's own CourtListener token for this organization, never
    // their Personal one.
    overlayCourtListenerKey(
        apiKeys,
        await readCourtListenerConnection({ userId, orgId }, db),
        recordUseIn,
    );
    overlayKeyRows(
        apiKeys,
        await loadKeyRows(orgKeyOwner(orgId), db),
        "org",
        recordUseIn,
    );
    return apiKeys;
}

export function saveUserApiKey(
    userId: string,
    provider: ApiKeyProvider,
    value: string | null,
    db: Db = createServerSupabase(),
    settings: ProviderSettings = {},
): Promise<void> {
    return saveApiKeyFor(userKeyOwner(userId), provider, value, db, settings);
}

/**
 * Save, replace or (with an empty value) remove `owner`'s key for a
 * provider. `savedBy` is recorded on an organization's key, as provenance.
 */
export async function saveApiKeyFor(
    owner: ApiKeyOwner,
    provider: ApiKeyProvider,
    value: string | null,
    db: Db = createServerSupabase(),
    settings: ProviderSettings = {},
    savedBy?: string,
): Promise<void> {
    const { table, column } = OWNER_TABLE[owner.kind];
    const normalized = value?.trim() || null;
    if (personalCredentialsViaFunctions(owner)) {
        const sealed = normalized ? encrypt(normalized) : null;
        const { error } = sealed
            ? await db.rpc("save_user_api_key", {
                  p_user_id: owner.id,
                  p_provider: provider,
                  p_encrypted_key: sealed.encrypted_key,
                  p_iv: sealed.iv,
                  p_auth_tag: sealed.auth_tag,
                  p_settings: isSettingsApiKeyProvider(provider)
                      ? (settings[provider] ?? null)
                      : null,
              })
            : await db.rpc("delete_user_api_key", {
                  p_user_id: owner.id,
                  p_provider: provider,
              });
        if (error) throw error;
        return;
    }
    if (orgCredentialsViaFunctions(owner)) {
        // The functions check that the caller administers the organization,
        // and record the caller as the key's last saver.
        const sealed = normalized ? encrypt(normalized) : null;
        const { error } = sealed
            ? await db.rpc("save_org_api_key", {
                  p_org_id: owner.id,
                  p_provider: provider,
                  p_encrypted_key: sealed.encrypted_key,
                  p_iv: sealed.iv,
                  p_auth_tag: sealed.auth_tag,
                  p_settings: isSettingsApiKeyProvider(provider)
                      ? (settings[provider] ?? null)
                      : null,
                  p_saved_by: savedBy ?? null,
              })
            : await db.rpc("delete_org_api_key", {
                  p_org_id: owner.id,
                  p_provider: provider,
              });
        if (error) throw error;
        return;
    }
    if (!normalized) {
        const { error } = await db
            .from(table)
            .delete()
            .eq(column, owner.id)
            .eq("provider", provider);
        if (error) throw error;
        return;
    }

    const { error } = await db.from(table).upsert(
        {
            [column]: owner.id,
            ...(owner.kind === "org" && savedBy
                ? { updated_by: savedBy }
                : {}),
            provider,
            ...encrypt(normalized),
            settings: isSettingsApiKeyProvider(provider)
                ? (settings[provider] ?? null)
                : null,
            // A new key is a request to use it: without this, ON CONFLICT
            // keeps a previous enabled=false and the provider stays off.
            enabled: true,
            updated_at: new Date().toISOString(),
        },
        { onConflict: `${column},provider` },
    );
    if (error) throw error;
}

/**
 * The raw settings column saved with a key, wrapped so "no key saved"
 * (null) is distinguishable from "a key saved without valid settings".
 */
export async function getSavedApiKeySettings(
    owner: ApiKeyOwner,
    provider: SettingsApiKeyProvider,
    db: Db = createServerSupabase(),
): Promise<{ settings: unknown } | null> {
    if (personalCredentialsViaFunctions(owner)) {
        const row = (await personalKeyRows(owner.id, db)).find(
            (candidate) => candidate.provider === provider,
        );
        return row ? { settings: row.settings } : null;
    }
    if (orgCredentialsViaFunctions(owner)) {
        const { data, error } = await db.rpc("org_api_key_status", { p_org_id: owner.id });
        if (error) throw error;
        const row = ((data ?? []) as StatusRow[]).find(
            (candidate) => candidate.provider === provider,
        );
        return row ? { settings: row.settings } : null;
    }
    const { table, column } = OWNER_TABLE[owner.kind];
    const { data, error } = await db
        .from(table)
        .select("settings")
        .eq(column, owner.id)
        .eq("provider", provider)
        .maybeSingle();
    if (error) throw error;
    return data ? { settings: (data as { settings?: unknown }).settings } : null;
}

/**
 * Change the setting saved with an existing key (a region, endpoint,
 * location or base URL) without re-entering the key. Returns false when the
 * owner has no saved key for the provider.
 */
export async function updateApiKeySettings(
    owner: ApiKeyOwner,
    provider: SettingsApiKeyProvider,
    settings: ProviderSettings,
    db: Db = createServerSupabase(),
): Promise<boolean> {
    const { table, column } = OWNER_TABLE[owner.kind];
    const value = settings[provider];
    if (!value) throw new Error(`Missing ${provider} settings`);
    if (personalCredentialsViaFunctions(owner)) {
        const { data, error } = await db.rpc("update_user_api_key_settings", {
            p_user_id: owner.id,
            p_provider: provider,
            p_settings: value,
        });
        if (error) throw error;
        return data === true;
    }
    if (orgCredentialsViaFunctions(owner)) {
        const { data, error } = await db.rpc("update_org_api_key_settings", {
            p_org_id: owner.id,
            p_provider: provider,
            p_settings: value,
        });
        if (error) throw error;
        return data === true;
    }
    const { data, error } = await db
        .from(table)
        .update({ settings: value, updated_at: new Date().toISOString() })
        .eq(column, owner.id)
        .eq("provider", provider)
        .select("provider");
    if (error) throw error;
    return (data ?? []).length > 0;
}

// ---------------------------------------------------------------------------
// CourtListener is a connector, so a person's own token belongs to one
// workspace (user_courtlistener_connections, 20261022_01) rather than sitting
// with their provider keys. An organization's token stays in org_api_keys and
// is laid over the member's like any of its keys. The table shares this
// file's encryption.
// ---------------------------------------------------------------------------

export type CourtListenerConnection = {
    /** The on/off switch; on until the person turns it off. */
    enabled: boolean;
    /** The person's own token for the workspace. */
    token: string | null;
};

const WITHOUT_COURTLISTENER: CourtListenerConnection = {
    enabled: true,
    token: null,
};

type CourtListenerRow = {
    id?: string;
    enabled: boolean | null;
    encrypted_key: string | null;
    iv: string | null;
    auth_tag: string | null;
};

/**
 * "unmigrated" until 20261022_01 lands: the token is then still a
 * user_api_keys row, and the overlays below leave whatever it gave alone.
 */
async function readCourtListenerConnection(
    owner: ConnectorOwner,
    db: Db,
): Promise<(CourtListenerConnection & { id?: string }) | "unmigrated"> {
    const { data, error } = personalCredentialsViaFunctions({ kind: "user" })
        ? await firstRow(
              db.rpc("courtlistener_connection_row", {
                  p_user_id: owner.userId,
                  p_org_id: owner.orgId,
              }),
          )
        : await db
              .from("user_courtlistener_connections")
              .select("id, enabled, encrypted_key, iv, auth_tag")
              .eq("user_id", owner.userId)
              .filter(...workspaceFilter(owner))
              .maybeSingle();
    if (error) {
        if (isMissingOrgKeySchema(error)) return "unmigrated";
        throw error;
    }
    const row = data as CourtListenerRow | null;
    if (!row) return WITHOUT_COURTLISTENER;
    return {
        id: row.id,
        enabled: row.enabled !== false,
        token:
            row.encrypted_key && row.iv && row.auth_tag
                ? decrypt({
                      provider: "courtlistener",
                      encrypted_key: row.encrypted_key,
                      iv: row.iv,
                      auth_tag: row.auth_tag,
                  })?.trim() || null
                : null,
    };
}

export async function loadCourtListenerConnection(
    owner: ConnectorOwner,
    db: Db = createServerSupabase(),
): Promise<CourtListenerConnection> {
    const connection = await readCourtListenerConnection(owner, db);
    return connection === "unmigrated"
        ? WITHOUT_COURTLISTENER
        : { enabled: connection.enabled, token: connection.token };
}

/**
 * Change `owner`'s switch, token, or both, creating their connection for
 * the workspace on first use. A null or blank token removes theirs.
 */
export async function saveCourtListenerConnection(
    owner: ConnectorOwner,
    patch: { enabled?: boolean; token?: string | null },
    db: Db = createServerSupabase(),
): Promise<void> {
    if (personalCredentialsViaFunctions({ kind: "user" })) {
        const token =
            patch.token === undefined ? undefined : patch.token?.trim() || null;
        const encrypted = token ? encrypt(token) : null;
        const { error } = await db.rpc("save_courtlistener_connection", {
            p_user_id: owner.userId,
            p_org_id: owner.orgId,
            p_enabled: typeof patch.enabled === "boolean" ? patch.enabled : null,
            p_set_token: token !== undefined,
            p_encrypted_key: encrypted?.encrypted_key ?? null,
            p_iv: encrypted?.iv ?? null,
            p_auth_tag: encrypted?.auth_tag ?? null,
        });
        if (error) throw error;
        return;
    }
    const row: Record<string, unknown> = {
        user_id: owner.userId,
        org_id: owner.orgId,
        updated_at: new Date().toISOString(),
    };
    if (typeof patch.enabled === "boolean") row.enabled = patch.enabled;
    if (patch.token !== undefined) {
        const token = patch.token?.trim() || null;
        if (token) {
            const { encrypted_key, iv, auth_tag } = encrypt(token);
            Object.assign(row, { encrypted_key, iv, auth_tag });
        } else {
            Object.assign(row, { encrypted_key: null, iv: null, auth_tag: null });
        }
    }
    const { error } = await db
        .from("user_courtlistener_connections")
        .upsert(row, { onConflict: "user_id,org_id" });
    if (error) throw error;
}

function overlayCourtListenerKey(
    apiKeys: UserApiKeys,
    connection: (CourtListenerConnection & { id?: string }) | "unmigrated",
    recordUseIn: Db | null,
): void {
    if (connection === "unmigrated") return;
    apiKeys.courtlistener = connection.token;
    const keySources = (apiKeys.keySources ??= {});
    if (connection.token) {
        keySources.courtlistener = "user";
        if (recordUseIn)
            recordStoredCredentialUse(
                recordUseIn,
                "user_courtlistener_connections",
                connection.id,
            );
    } else delete keySources.courtlistener;
}

function overlayCourtListenerStatus(
    status: ApiKeyStatus,
    connection: CourtListenerConnection | "unmigrated",
): void {
    if (connection === "unmigrated") return;
    status.courtlistener = !!connection.token;
    status.sources.courtlistener = connection.token ? "user" : null;
    delete status.enabled.courtlistener;
}
