import type { ApiKeyProvider } from "./mikeApi";

/**
 * Which key providers the backend offers: the list its key status names
 * (the desktop backend's), or null when it names none, as a web deployment
 * does, and then every provider is offered.
 */
export type OfferedProviders = readonly ApiKeyProvider[] | null;

export function isProviderOffered(
    provider: ApiKeyProvider,
    offered: OfferedProviders | undefined,
): boolean {
    return !offered || offered.includes(provider);
}

// The backend's last answer, kept per browser so a page that renders before
// the profile arrives lays out the same provider cards it will show.
const STORAGE_KEY = "mike:offered-providers";

export function rememberedOfferedProviders(): OfferedProviders {
    try {
        const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null");
        return Array.isArray(stored) &&
            stored.every((provider) => typeof provider === "string")
            ? (stored as ApiKeyProvider[])
            : null;
    } catch {
        return null;
    }
}

export function rememberOfferedProviders(offered: OfferedProviders): void {
    try {
        if (offered) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(offered));
        else window.localStorage.removeItem(STORAGE_KEY);
    } catch {
        // Only the first paint of a later visit depends on it.
    }
}
