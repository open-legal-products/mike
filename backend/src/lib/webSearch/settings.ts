import { isDesktopBackend, usesDesktopPi } from "../desktop";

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
// app's Pi layer has no provider search, so it never uses the model
// provider's.
export const DESKTOP_WEB_SEARCH_FAMILY_CHOICES = {
    claude: ["duckduckgo", ...WEB_SEARCH_BACKENDS, "off"],
    openai: ["duckduckgo", ...WEB_SEARCH_BACKENDS, "off"],
    other: ["duckduckgo", ...WEB_SEARCH_BACKENDS, "off"],
} as const;

// A desktop backend put back on the AI SDK (MIKE_DESKTOP_MODEL_LAYER=ai-sdk,
// for comparing the layers) keeps the provider's search for Claude and
// OpenAI, as before Pi, so a comparison measures each layer as it shipped.
const DESKTOP_AI_SDK_WEB_SEARCH_FAMILY_CHOICES = {
    claude: ["provider", ...DESKTOP_WEB_SEARCH_FAMILY_CHOICES.claude],
    openai: ["provider", ...DESKTOP_WEB_SEARCH_FAMILY_CHOICES.openai],
    other: DESKTOP_WEB_SEARCH_FAMILY_CHOICES.other,
} as const;

export type WebSearchFamily = keyof typeof WEB_SEARCH_FAMILY_CHOICES;

export type WebSearchChoice<F extends WebSearchFamily = WebSearchFamily> =
    | (typeof WEB_SEARCH_FAMILY_CHOICES)[F][number]
    | (typeof DESKTOP_WEB_SEARCH_FAMILY_CHOICES)[F][number];

export type WebSearchSettings = { enabled: boolean } & {
    [F in WebSearchFamily]: WebSearchChoice<F>;
};

export type WebSearchFamilyChoices = {
    readonly [F in WebSearchFamily]: readonly WebSearchChoice<F>[];
};

export const DEFAULT_WEB_SEARCH_SETTINGS: WebSearchSettings = {
    enabled: false,
    claude: "provider",
    openai: "provider",
    other: "off",
};

/** Search works on desktop from first launch, with nothing to set up. */
export const DESKTOP_WEB_SEARCH_SETTINGS: WebSearchSettings = {
    enabled: true,
    claude: "duckduckgo",
    openai: "duckduckgo",
    other: "duckduckgo",
};

function desktopFamilyChoices(): WebSearchFamilyChoices {
    return usesDesktopPi()
        ? DESKTOP_WEB_SEARCH_FAMILY_CHOICES
        : DESKTOP_AI_SDK_WEB_SEARCH_FAMILY_CHOICES;
}

/** The choices this backend offers each model family. */
export function webSearchFamilyChoices(): WebSearchFamilyChoices {
    return isDesktopBackend()
        ? desktopFamilyChoices()
        : WEB_SEARCH_FAMILY_CHOICES;
}

/** What someone who has chosen nothing gets on this backend. */
export function defaultWebSearchSettings(): WebSearchSettings {
    if (!isDesktopBackend()) return DEFAULT_WEB_SEARCH_SETTINGS;
    return usesDesktopPi()
        ? DESKTOP_WEB_SEARCH_SETTINGS
        : { ...DESKTOP_WEB_SEARCH_SETTINGS, claude: "provider", openai: "provider" };
}

/**
 * The settings as the API returns them. The desktop backend adds the choices
 * it offers, which differ from the web's; a web response is the settings alone.
 */
export function webSearchSettingsResponse(
    settings: WebSearchSettings,
): WebSearchSettings & { choices?: WebSearchFamilyChoices } {
    return isDesktopBackend()
        ? { ...settings, choices: desktopFamilyChoices() }
        : settings;
}

const WEB_SEARCH_FAMILIES = Object.keys(
    WEB_SEARCH_FAMILY_CHOICES,
) as WebSearchFamily[];

/** Every field a web search update may name. */
export const WEB_SEARCH_FIELDS = ["enabled", ...WEB_SEARCH_FAMILIES] as const;

export type WebSearchField = (typeof WEB_SEARCH_FIELDS)[number];

export function isWebSearchChoice<F extends WebSearchFamily>(
    family: F,
    value: unknown,
): value is WebSearchSettings[F] {
    return (webSearchFamilyChoices()[family] as readonly unknown[]).includes(
        value,
    );
}

/**
 * Settings from a stored JSON value, which holds only the choices that differ
 * from the default (a person's in user_profiles.web_search, an
 * organization's in organizations.web_search). Anything missing or no longer
 * valid reads as its default. On desktop's Pi layer that includes
 * "provider", which reads as DuckDuckGo.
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
    return {
        enabled:
            typeof record.enabled === "boolean"
                ? record.enabled
                : defaults.enabled,
        claude: choice("claude"),
        openai: choice("openai"),
        other: choice("other"),
    };
}

/** The stored form of `settings`: only the choices that differ from the default. */
export function webSearchSettingsToStored(
    settings: WebSearchSettings,
): Record<string, unknown> {
    const defaults = defaultWebSearchSettings();
    const stored: Record<string, unknown> = {};
    for (const field of WEB_SEARCH_FIELDS) {
        if (settings[field] !== defaults[field])
            stored[field] = settings[field];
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
    const unsupported = Object.keys(raw).find(
        (key) => !(WEB_SEARCH_FIELDS as readonly string[]).includes(key),
    );
    if (unsupported) {
        return {
            ok: false,
            detail: `Unsupported web search field: ${unsupported}`,
        };
    }
    if (WEB_SEARCH_FIELDS.every((field) => raw[field] === undefined)) {
        return {
            ok: false,
            detail: `Expected one of: ${WEB_SEARCH_FIELDS.join(", ")}`,
        };
    }
    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
        return { ok: false, detail: "enabled must be a boolean" };
    }
    const update: Partial<WebSearchSettings> =
        raw.enabled !== undefined ? { enabled: raw.enabled } : {};
    for (const family of WEB_SEARCH_FAMILIES) {
        const value = raw[family];
        if (value === undefined) continue;
        if (!isWebSearchChoice(family, value)) {
            return {
                ok: false,
                detail: `${family} must be one of: ${webSearchFamilyChoices()[family].join(", ")}`,
            };
        }
        Object.assign(update, { [family]: value });
    }
    return { ok: true, update };
}
