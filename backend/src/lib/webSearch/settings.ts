import { isDesktopBackend } from "../desktop";
import { allowedDomainsFromStored, parseAllowedDomains } from "./domains";

/** Search services that run on an API key. */
export const WEB_SEARCH_BACKENDS = ["brave", "tavily", "deepseek"] as const;

export type WebSearchBackend = (typeof WEB_SEARCH_BACKENDS)[number];

export const isWebSearchBackend = (value: string): value is WebSearchBackend =>
    (WEB_SEARCH_BACKENDS as readonly string[]).includes(value);

/** Search services that need no key. Offered on desktop only. */
export const KEYLESS_WEB_SEARCH_BACKENDS = ["duckduckgo"] as const;

export type KeylessWebSearchBackend =
    (typeof KEYLESS_WEB_SEARCH_BACKENDS)[number];

/** Every search service Mike can run itself, keyed or not. */
export type WebSearchService = WebSearchBackend | KeylessWebSearchBackend;

export const isKeylessWebSearchBackend = (
    value: string,
): value is KeylessWebSearchBackend =>
    (KEYLESS_WEB_SEARCH_BACKENDS as readonly string[]).includes(value);

export const WEB_SEARCH_FAMILY_CHOICES = {
    claude: ["provider", ...WEB_SEARCH_BACKENDS, "off"],
    openai: ["provider", ...WEB_SEARCH_BACKENDS, "off"],
    other: [...WEB_SEARCH_BACKENDS, "off"],
} as const;

// A web deployment searches from one server address, which DuckDuckGo would
// soon block; the desktop app searches from each person's own. The desktop
// app's Pi layer runs the provider's own search for Claude, OpenAI and
// OpenRouter models (see llm/pi/webSearch.ts), so those families offer it
// first; OpenRouter models are a family of their own there.
export const DESKTOP_WEB_SEARCH_FAMILY_CHOICES = {
    claude: ["provider", "duckduckgo", ...WEB_SEARCH_BACKENDS, "off"],
    openai: ["provider", "duckduckgo", ...WEB_SEARCH_BACKENDS, "off"],
    openrouter: ["provider", "duckduckgo", ...WEB_SEARCH_BACKENDS, "off"],
    other: ["duckduckgo", ...WEB_SEARCH_BACKENDS, "off"],
} as const;

/** Every model family either backend knows; "openrouter" is the desktop's alone. */
export type WebSearchFamily = keyof typeof DESKTOP_WEB_SEARCH_FAMILY_CHOICES;

/** The families the web offers, which every settings value carries. */
type SharedFamily = keyof typeof WEB_SEARCH_FAMILY_CHOICES;

export type WebSearchChoice<F extends WebSearchFamily = WebSearchFamily> =
    | (F extends SharedFamily
          ? (typeof WEB_SEARCH_FAMILY_CHOICES)[F][number]
          : never)
    | (typeof DESKTOP_WEB_SEARCH_FAMILY_CHOICES)[F][number];

export type WebSearchSettings = {
    enabled: boolean;
    /** When true and `allowedDomains` is non-empty, only search and read those domains. */
    restrictToAllowedDomains: boolean;
    /** Trusted reference domains (e.g. `laws.boe.gov.sa`, `moj.gov.sa`). */
    allowedDomains: string[];
} & {
    [F in SharedFamily]: WebSearchChoice<F>;
} & { openrouter?: WebSearchChoice<"openrouter"> };

export type WebSearchDomainPolicy =
    | { kind: "unrestricted" }
    | { kind: "allowlist"; domains: string[] }
    | { kind: "blocked_empty" };

export function webSearchDomainPolicy(
    settings:
        | Pick<WebSearchSettings, "restrictToAllowedDomains" | "allowedDomains">
        | null
        | undefined,
): WebSearchDomainPolicy {
    if (!settings?.restrictToAllowedDomains) return { kind: "unrestricted" };
    if (settings.allowedDomains?.length) {
        return { kind: "allowlist", domains: settings.allowedDomains };
    }
    return { kind: "blocked_empty" };
}

export function activeAllowedDomains(
    settings:
        | Pick<WebSearchSettings, "restrictToAllowedDomains" | "allowedDomains">
        | null
        | undefined,
): string[] {
    const policy = webSearchDomainPolicy(settings);
    return policy.kind === "allowlist" ? policy.domains : [];
}

export type WebSearchFamilyChoices = {
    readonly [F in SharedFamily]: readonly WebSearchChoice<F>[];
} & { readonly openrouter?: readonly WebSearchChoice<"openrouter">[] };

export const DEFAULT_WEB_SEARCH_SETTINGS: WebSearchSettings = {
    enabled: false,
    restrictToAllowedDomains: false,
    allowedDomains: [],
    claude: "provider",
    openai: "provider",
    other: "off",
};

/**
 * Search works on desktop from first launch, with nothing to set up: the
 * model provider's own search where it has one, DuckDuckGo otherwise.
 */
export const DESKTOP_WEB_SEARCH_SETTINGS: WebSearchSettings = {
    enabled: true,
    restrictToAllowedDomains: false,
    allowedDomains: [],
    claude: "provider",
    openai: "provider",
    openrouter: "provider",
    other: "duckduckgo",
};

/** The choices this backend offers each model family. */
export function webSearchFamilyChoices(): WebSearchFamilyChoices {
    return isDesktopBackend()
        ? DESKTOP_WEB_SEARCH_FAMILY_CHOICES
        : WEB_SEARCH_FAMILY_CHOICES;
}

/** What someone who has chosen nothing gets on this backend. */
export function defaultWebSearchSettings(): WebSearchSettings {
    return isDesktopBackend()
        ? DESKTOP_WEB_SEARCH_SETTINGS
        : DEFAULT_WEB_SEARCH_SETTINGS;
}

/**
 * The settings as the API returns them. The desktop backend adds the choices
 * it offers, which differ from the web's; a web response is the settings alone.
 */
export function webSearchSettingsResponse(
    settings: WebSearchSettings,
): WebSearchSettings & { choices?: WebSearchFamilyChoices } {
    return isDesktopBackend()
        ? { ...settings, choices: DESKTOP_WEB_SEARCH_FAMILY_CHOICES }
        : settings;
}

/** The families this backend offers, in the order it lists them. */
function webSearchFamilies(): WebSearchFamily[] {
    return Object.keys(webSearchFamilyChoices()) as WebSearchFamily[];
}

/** Every field a web search value may hold, on either backend. */
export const WEB_SEARCH_FIELDS = [
    "enabled",
    "restrictToAllowedDomains",
    "allowedDomains",
    ...(Object.keys(DESKTOP_WEB_SEARCH_FAMILY_CHOICES) as WebSearchFamily[]),
] as const;

export type WebSearchField = (typeof WEB_SEARCH_FIELDS)[number];

/** The fields an update to this backend may name. */
function webSearchFields(): WebSearchField[] {
    return [
        "enabled",
        "restrictToAllowedDomains",
        "allowedDomains",
        ...webSearchFamilies(),
    ];
}

export function isWebSearchChoice<F extends WebSearchFamily>(
    family: F,
    value: unknown,
): value is NonNullable<WebSearchSettings[F]> {
    const choices = webSearchFamilyChoices()[family] as
        | readonly unknown[]
        | undefined;
    return !!choices?.includes(value);
}

/**
 * Settings from a stored JSON value, which holds only the choices that differ
 * from the default (a person's in user_profiles.web_search, an
 * organization's in organizations.web_search). Anything missing or no longer
 * valid reads as its default.
 */
export function webSearchSettingsFromStored(stored: unknown): WebSearchSettings {
    const defaults = defaultWebSearchSettings();
    const record =
        stored && typeof stored === "object" && !Array.isArray(stored)
            ? (stored as Record<string, unknown>)
            : {};
    const choice = <F extends WebSearchFamily>(
        family: F,
    ): WebSearchSettings[F] => {
        const value = record[family];
        return isWebSearchChoice(family, value)
            ? value
            : defaults[family];
    };
    const settings: WebSearchSettings = {
        enabled:
            typeof record.enabled === "boolean"
                ? record.enabled
                : defaults.enabled,
        restrictToAllowedDomains:
            typeof record.restrictToAllowedDomains === "boolean"
                ? record.restrictToAllowedDomains
                : defaults.restrictToAllowedDomains,
        allowedDomains: allowedDomainsFromStored(record.allowedDomains),
        claude: choice("claude"),
        openai: choice("openai"),
        other: choice("other"),
    };
    // Only the desktop backend has an OpenRouter family.
    if (webSearchFamilyChoices().openrouter) {
        settings.openrouter = choice("openrouter");
    }
    return settings;
}

/** The stored form of `settings`: only the choices that differ from the default. */
export function webSearchSettingsToStored(
    settings: WebSearchSettings,
): Record<string, unknown> {
    const defaults = defaultWebSearchSettings();
    const stored: Record<string, unknown> = {};
    for (const field of WEB_SEARCH_FIELDS) {
        const value = settings[field];
        if (field === "allowedDomains") {
            if (Array.isArray(value) && value.length > 0) stored[field] = value;
            continue;
        }
        if (value !== defaults[field]) stored[field] = value;
    }
    return stored;
}

/**
 * Validate a partial update: a JSON object naming at least one field, each
 * with an allowed value.
 */
export function parseWebSearchUpdate(
    body: unknown,
):
    | { ok: true; update: Partial<WebSearchSettings> }
    | { ok: false; detail: string } {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return { ok: false, detail: "Expected a JSON object" };
    }
    const raw = body as Record<string, unknown>;
    const fields = webSearchFields();
    const unsupported = Object.keys(raw).find(
        (key) => !(fields as readonly string[]).includes(key),
    );
    if (unsupported) {
        return {
            ok: false,
            detail: `Unsupported web search field: ${unsupported}`,
        };
    }
    if (fields.every((field) => raw[field] === undefined)) {
        return {
            ok: false,
            detail: `Expected one of: ${fields.join(", ")}`,
        };
    }
    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
        return { ok: false, detail: "enabled must be a boolean" };
    }
    if (
        raw.restrictToAllowedDomains !== undefined &&
        typeof raw.restrictToAllowedDomains !== "boolean"
    ) {
        return {
            ok: false,
            detail: "restrictToAllowedDomains must be a boolean",
        };
    }
    const update: Partial<WebSearchSettings> = {};
    if (raw.enabled !== undefined) update.enabled = raw.enabled;
    if (raw.restrictToAllowedDomains !== undefined) {
        update.restrictToAllowedDomains = raw.restrictToAllowedDomains;
    }
    if (raw.allowedDomains !== undefined) {
        const parsedDomains = parseAllowedDomains(raw.allowedDomains);
        if (!parsedDomains.ok) return parsedDomains;
        update.allowedDomains = parsedDomains.domains;
    }
    if (
        update.restrictToAllowedDomains === true &&
        update.allowedDomains !== undefined &&
        update.allowedDomains.length === 0
    ) {
        return {
            ok: false,
            detail: "Add at least one trusted website before restricting web search.",
        };
    }
    for (const family of webSearchFamilies()) {
        const value = raw[family];
        if (value === undefined) continue;
        if (!isWebSearchChoice(family, value)) {
            return {
                ok: false,
                detail: `${family} must be one of: ${webSearchFamilyChoices()[family]?.join(", ")}`,
            };
        }
        Object.assign(update, { [family]: value });
    }
    return { ok: true, update };
}
