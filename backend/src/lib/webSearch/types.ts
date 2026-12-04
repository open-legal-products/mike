import type { KeylessWebSearchBackend, WebSearchBackend } from "./settings";

export type WebSearchResult = { url: string; title: string; snippet: string };

export type WebPage = {
    url: string;
    title: string | null;
    text: string;
};

/** A search service that runs on an API key, with the key. */
export type KeyedWebSearchAccount = { backend: WebSearchBackend; apiKey: string };

/**
 * The search service Mike uses for a turn, with the key it runs on. A keyless
 * service has none, and may name a keyed account to try when it fails.
 */
export type WebSearchAccount =
    | KeyedWebSearchAccount
    | {
          backend: KeylessWebSearchBackend;
          apiKey: null;
          fallback?: KeyedWebSearchAccount;
      };

export type SearchApiDeps = {
    fetch: typeof fetch;
    signal?: AbortSignal;
};

/** A search service; `Key` is `null` for one that needs no key. */
export type SearchService<Key extends string | null = string> = {
    /** The longest query the service accepts. */
    maxQueryChars: number;
    /** HTTP statuses that mean the key or its plan was refused. */
    rejectedStatuses: readonly number[];
    /** The least time between two requests made with the same key, or by a keyless service. */
    requestSpacingMs?: number;
    search(
        query: string,
        apiKey: Key,
        deps: SearchApiDeps,
    ): Promise<WebSearchResult[]>;
    /** Reads a page on the search service's servers instead of Mike's. */
    read?(url: string, apiKey: Key, deps: SearchApiDeps): Promise<WebPage>;
};
