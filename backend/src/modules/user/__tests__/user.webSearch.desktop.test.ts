import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DESKTOP_WEB_SEARCH_SETTINGS } from "../../../lib/webSearch";
import { loadWebSearchSettings, saveWebSearchSettings } from "../user.webSearch";

function db(result: { data: unknown; error: unknown }) {
    const chain: Record<string, unknown> = {};
    for (const method of ["from", "select", "eq"]) chain[method] = vi.fn(() => chain);
    chain.maybeSingle = vi.fn(async () => result);
    chain.rpc = vi.fn(async () => result);
    return chain as never;
}

describe("web search settings on the desktop backend", () => {
    beforeEach(() => vi.stubEnv("MIKE_DESKTOP_PI_JOURNAL_DIR", "/profile/pi"));
    afterEach(() => vi.unstubAllEnvs());

    it("reads a fresh profile, and one saved before DuckDuckGo, as searching DuckDuckGo", async () => {
        await expect(
            loadWebSearchSettings(db({ data: null, error: null }), "u"),
        ).resolves.toEqual(DESKTOP_WEB_SEARCH_SETTINGS);
        await expect(
            loadWebSearchSettings(
                db({ data: { web_search: { enabled: true, claude: "provider" } }, error: null }),
                "u",
            ),
        ).resolves.toEqual(DESKTOP_WEB_SEARCH_SETTINGS);
    });

    it("stores turning search off, and clears a choice back at the desktop default", async () => {
        const client = db({ data: { enabled: false }, error: null });

        await saveWebSearchSettings(client, "u", { enabled: false, other: "duckduckgo" });

        expect((client as { rpc: ReturnType<typeof vi.fn> }).rpc).toHaveBeenCalledWith(
            "merge_user_web_search",
            { p_user_id: "u", p_patch: { enabled: false, other: null } },
        );
    });
});
