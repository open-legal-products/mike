import { isDesktopBackend } from "../desktop";
import { providerForModel } from "../llm/models";
import { defaultWebSearchSettings } from "./settings";
import type {
    WebSearchBackend,
    WebSearchFamily,
    WebSearchService,
    WebSearchSettings,
} from "./settings";
import type { KeyedWebSearchAccount, WebSearchAccount } from "./types";

export type WebSearchPlan = "provider" | WebSearchService;

export type WebSearchKeys = Partial<Record<WebSearchBackend, string | null>>;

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

export function webSearchPlanFor(
    settings: WebSearchSettings,
    model: string,
    keys: WebSearchKeys | null | undefined,
): WebSearchPlan | null {
    if (!settings.enabled) return null;
    const family = familyOf(model);
    const choice = settings[family] ?? defaultWebSearchSettings()[family];
    if (!choice || choice === "off") return null;
    if (isDesktopBackend()) return desktopPlanFor(choice, keys);
    if (choice === "provider") return "provider";
    if (choice === "duckduckgo") return null;
    return keys?.[choice] ? choice : null;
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
