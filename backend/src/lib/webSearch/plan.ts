import { isDesktopBackend } from "../desktop";
import { providerForModel } from "../llm/models";
import { isCliAccountMarker } from "../providerAuth/types";
import { defaultWebSearchSettings, webSearchDomainPolicy } from "./settings";
import type {
    WebSearchBackend,
    WebSearchFamily,
    WebSearchService,
    WebSearchSettings,
} from "./settings";
import type { KeyedWebSearchAccount, WebSearchAccount } from "./types";

export type WebSearchPlan = "provider" | WebSearchService;

export type WebSearchKeys = Partial<Record<WebSearchBackend, string | null>> & {
    claude?: string | null;
};

// Gemini has a search tool too, but Google requires its search suggestions to
// be shown wherever results are used, so Mike does not offer it. OpenRouter
// models search with OpenRouter's own tool on desktop only: the web's
// OpenRouter adapter has none, so there they are "other" models.
function familyOf(model: string): WebSearchFamily {
    try {
        const provider = providerForModel(model);
        if (provider === "claude" || provider === "openai") return provider;
        if (provider === "openrouter" && isDesktopBackend()) return provider;
    } catch {
        // An unknown model has no provider search of its own.
    }
    return "other";
}

// Backends Mike enforces domain allowlists on directly (either natively or
// with site: scoping + strict URL filtering).
const ENFORCED_KEYED_BACKENDS: readonly WebSearchBackend[] = [
    "tavily",
    "brave",
    "deepseek",
];

function enforcedFallbackFor(
    keys: WebSearchKeys | null | undefined,
): WebSearchPlan | null {
    const keyed = ENFORCED_KEYED_BACKENDS.find((backend) => !!keys?.[backend]);
    if (keyed) return keyed;
    if (isDesktopBackend()) return "duckduckgo";
    return null;
}

export function webSearchPlanFor(
    settings: WebSearchSettings,
    model: string,
    keys: WebSearchKeys | null | undefined,
): WebSearchPlan | null {
    if (!settings.enabled) return null;
    const policy = webSearchDomainPolicy(settings);
    // Never fall back to open web search when domain restriction is enabled
    // with an empty website list.
    if (policy.kind === "blocked_empty") return null;

    const family = familyOf(model);
    const choice = settings[family] ?? defaultWebSearchSettings()[family];
    if (!choice || choice === "off") return null;

    // Claude CLI runs Mike's own tools rather than Anthropic's server-side
    // web_search_20250305 tool; route "provider" search to a Mike-enforced
    // search backend so web search + trusted domains work on CLI subscriptions.
    if (
        family === "claude" &&
        choice === "provider" &&
        isCliAccountMarker(keys?.claude)
    ) {
        return enforcedFallbackFor(keys);
    }

    // OpenRouter's provider search tool does not accept domain allowlists.
    // When restriction is active, route to a Mike-enforced backend if available
    // or fail closed instead of silently running unrestricted open search.
    if (
        policy.kind === "allowlist" &&
        family === "openrouter" &&
        choice === "provider"
    ) {
        return enforcedFallbackFor(keys);
    }

    if (isDesktopBackend()) return desktopPlanFor(choice, keys);
    if (choice === "provider") return "provider";
    if (choice === "duckduckgo") return null;
    return keys?.[choice] ? choice : null;
}

/**
 * Human-readable explanation when web search is enabled in Settings but
 * blocked by trusted-website policy (empty list or unsupported provider tool).
 */
export function webSearchBlockedReason(
    settings: WebSearchSettings,
    model: string,
    keys: WebSearchKeys | null | undefined,
): string | null {
    if (!settings.enabled) return null;
    const policy = webSearchDomainPolicy(settings);
    if (policy.kind === "blocked_empty") {
        return "Web search is currently paused because trusted-website restriction is enabled with no websites listed. Add at least one domain in Settings → Features → Web Search.";
    }
    const family = familyOf(model);
    const choice = settings[family] ?? defaultWebSearchSettings()[family];
    if (
        family === "claude" &&
        choice === "provider" &&
        isCliAccountMarker(keys?.claude) &&
        !enforcedFallbackFor(keys)
    ) {
        return "Web search with a Claude CLI account on a server uses Tavily, Brave, or DeepSeek. Add a search API key in Settings → Features → Web Search.";
    }
    if (policy.kind === "allowlist") {
        if (family === "openrouter" && choice === "provider" && !enforcedFallbackFor(keys)) {
            return "Web search is paused because OpenRouter's built-in search cannot enforce trusted-website restrictions. Choose Tavily, Brave, DeepSeek, or DuckDuckGo in Settings → Features → Web Search.";
        }
    }
    return null;
}

/**
 * On desktop search never depends on set-up: a keyed service without its
 * key searches DuckDuckGo instead. "provider" is offered only to the
 * families whose provider the Pi layer searches with.
 */
function desktopPlanFor(
    choice: Exclude<NonNullable<WebSearchSettings[WebSearchFamily]>, "off">,
    keys: WebSearchKeys | null | undefined,
): WebSearchPlan {
    if (choice === "provider") return "provider";
    if (choice === "duckduckgo") return "duckduckgo";
    return keys?.[choice] ? choice : "duckduckgo";
}

// Tried in this order when DuckDuckGo fails.
const KEYLESS_FALLBACKS = ["brave", "tavily"] as const;

/** Mike's search service for a plan, or null when the model searches by itself. */
export function webSearchAccountFor(
    plan: WebSearchPlan | null,
    keys: WebSearchKeys | null | undefined,
): WebSearchAccount | null {
    if (!plan || plan === "provider") return null;
    if (plan === "duckduckgo") {
        if (!isDesktopBackend()) return null;
        const fallback = KEYLESS_FALLBACKS.map(
            (backend): KeyedWebSearchAccount | null => {
                const apiKey = keys?.[backend];
                return apiKey ? { backend, apiKey } : null;
            },
        ).find((account) => account !== null);
        return fallback
            ? { backend: plan, apiKey: null, fallback }
            : { backend: plan, apiKey: null };
    }
    const apiKey = keys?.[plan];
    return apiKey ? { backend: plan, apiKey } : null;
}
