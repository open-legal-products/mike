import { brave } from "./brave";
import { deepseek } from "./deepseek";
import { duckduckgo } from "./duckduckgo";
import type { KeylessWebSearchBackend, WebSearchBackend } from "./settings";
import { tavily } from "./tavily";
import type { SearchService } from "./types";

export const SEARCH_SERVICES: Record<WebSearchBackend, SearchService> = {
    brave,
    tavily,
    deepseek,
};

export const KEYLESS_SEARCH_SERVICES: Record<
    KeylessWebSearchBackend,
    SearchService<null>
> = { duckduckgo };
