import { afterEach, describe, expect, it, vi } from "vitest";

import { webSearchAccountFor, webSearchPlanFor } from "../plan";
import {
    DEFAULT_WEB_SEARCH_SETTINGS,
    DESKTOP_WEB_SEARCH_SETTINGS,
    WEB_SEARCH_FAMILY_CHOICES,
    defaultWebSearchSettings,
    parseWebSearchUpdate,
    webSearchFamilyChoices,
    webSearchSettingsFromStored,
    webSearchSettingsResponse,
    webSearchSettingsToStored,
    type WebSearchSettings,
} from "../settings";

const desktop = () => vi.stubEnv("MIKE_DESKTOP_BACKEND", "1");
const web = () => vi.stubEnv("MIKE_DESKTOP_BACKEND", "");

const MODELS = ["claude-sonnet-5-5", "gpt-6.1-sol", "gemini-3.8-flash"] as const;

afterEach(() => vi.unstubAllEnvs());

describe("web search on the desktop backend", () => {
    it("searches DuckDuckGo for every model with nothing set up", () => {
        desktop();
        const settings = webSearchSettingsFromStored(null);

        expect(settings).toEqual({
            enabled: true,
            claude: "duckduckgo",
            openai: "duckduckgo",
            other: "duckduckgo",
        });
        for (const model of MODELS) {
            expect(webSearchPlanFor(settings, model, {})).toBe("duckduckgo");
            expect(webSearchPlanFor(settings, model, null)).toBe("duckduckgo");
        }
        expect(webSearchAccountFor("duckduckgo", {})).toEqual({
            backend: "duckduckgo",
            apiKey: null,
        });
    });

    it("reads a stored choice of the provider's search as DuckDuckGo", () => {
        desktop();
        const settings = webSearchSettingsFromStored({
            enabled: true,
            claude: "provider",
            openai: "provider",
        });

        expect(settings).toEqual(DESKTOP_WEB_SEARCH_SETTINGS);
        expect(webSearchPlanFor(settings, "claude-sonnet-5-5", { brave: "k" })).toBe(
            "duckduckgo",
        );
    });

    it("never plans the provider's search, even from settings built elsewhere", () => {
        desktop();
        const settings: WebSearchSettings = { ...DEFAULT_WEB_SEARCH_SETTINGS, enabled: true };

        expect(webSearchPlanFor(settings, "claude-sonnet-5-5", {})).toBe("duckduckgo");
        expect(webSearchPlanFor(settings, "gpt-6.1-sol", {})).toBe("duckduckgo");
    });

    it("keeps a choice to turn search off, and a keyed service with its key", () => {
        desktop();
        const off = webSearchSettingsFromStored({ enabled: false });
        const brave = webSearchSettingsFromStored({ other: "brave", claude: "off" });

        expect(webSearchPlanFor(off, "gpt-6.1-sol", {})).toBeNull();
        expect(webSearchPlanFor(brave, "gemini-3.8-flash", { brave: "k" })).toBe("brave");
        expect(webSearchPlanFor(brave, "gemini-3.8-flash", {})).toBe("duckduckgo");
        expect(webSearchPlanFor(brave, "claude-sonnet-5-5", { brave: "k" })).toBeNull();
    });

    it("falls back to a saved Brave or Tavily key", () => {
        desktop();
        expect(webSearchAccountFor("duckduckgo", { tavily: "t", deepseek: "d" })).toEqual({
            backend: "duckduckgo",
            apiKey: null,
            fallback: { backend: "tavily", apiKey: "t" },
        });
        expect(
            webSearchAccountFor("duckduckgo", { brave: "b", tavily: "t" }),
        ).toMatchObject({ fallback: { backend: "brave", apiKey: "b" } });
    });

    it("stores only what differs from the desktop defaults", () => {
        desktop();
        expect(webSearchSettingsToStored(DESKTOP_WEB_SEARCH_SETTINGS)).toEqual({});
        expect(
            webSearchSettingsToStored({ ...DESKTOP_WEB_SEARCH_SETTINGS, enabled: false }),
        ).toEqual({ enabled: false });
    });

    it("accepts DuckDuckGo from the settings API and refuses the provider's search", () => {
        desktop();
        expect(parseWebSearchUpdate({ claude: "duckduckgo", other: "duckduckgo" })).toEqual({
            ok: true,
            update: { claude: "duckduckgo", other: "duckduckgo" },
        });
        expect(parseWebSearchUpdate({ openai: "provider" })).toMatchObject({ ok: false });
    });

    it("tells the client which choices it offers", () => {
        desktop();
        expect(webSearchSettingsResponse(DESKTOP_WEB_SEARCH_SETTINGS)).toEqual({
            ...DESKTOP_WEB_SEARCH_SETTINGS,
            choices: webSearchFamilyChoices(),
        });
        expect(webSearchFamilyChoices().claude).not.toContain("provider");
    });
});

describe("web search on a desktop backend put back on the AI SDK", () => {
    const aiSdk = () => {
        desktop();
        vi.stubEnv("MIKE_DESKTOP_MODEL_LAYER", "ai-sdk");
    };

    it("keeps the provider's own search for Claude and OpenAI, and DuckDuckGo for the rest", () => {
        aiSdk();
        const settings = webSearchSettingsFromStored(null);

        expect(settings).toEqual({ enabled: true, claude: "provider", openai: "provider", other: "duckduckgo" });
        expect(webSearchPlanFor(settings, "claude-sonnet-5-5", {})).toBe("provider");
        expect(webSearchPlanFor(settings, "gpt-6.1-sol", {})).toBe("provider");
        expect(webSearchPlanFor(settings, "gemini-3.8-flash", {})).toBe("duckduckgo");
    });

    it("keeps a stored choice of the provider's search, and offers it", () => {
        aiSdk();
        const settings = webSearchSettingsFromStored({ claude: "provider", openai: "duckduckgo" });

        expect(settings.claude).toBe("provider");
        expect(settings.openai).toBe("duckduckgo");
        expect(webSearchSettingsResponse(settings).choices?.claude).toContain("provider");
        expect(webSearchSettingsResponse(settings).choices?.other).not.toContain("provider");
        expect(parseWebSearchUpdate({ openai: "provider" })).toEqual({ ok: true, update: { openai: "provider" } });
    });
});

describe("web search on a web deployment", () => {
    it("is unchanged, and never offers or plans DuckDuckGo", () => {
        web();
        expect(defaultWebSearchSettings()).toBe(DEFAULT_WEB_SEARCH_SETTINGS);
        expect(webSearchFamilyChoices()).toBe(WEB_SEARCH_FAMILY_CHOICES);
        expect(webSearchSettingsFromStored({ claude: "duckduckgo", other: "duckduckgo" })).toEqual(
            DEFAULT_WEB_SEARCH_SETTINGS,
        );
        expect(parseWebSearchUpdate({ other: "duckduckgo" })).toEqual({
            ok: false,
            detail: "other must be one of: brave, tavily, deepseek, off",
        });
        const forced: WebSearchSettings = {
            enabled: true,
            claude: "duckduckgo",
            openai: "duckduckgo",
            other: "duckduckgo",
        };
        for (const model of MODELS) {
            expect(webSearchPlanFor(forced, model, { brave: "k" })).toBeNull();
        }
        expect(webSearchAccountFor("duckduckgo", { brave: "k" })).toBeNull();
        const settings = { ...DEFAULT_WEB_SEARCH_SETTINGS, enabled: true };
        expect(webSearchSettingsResponse(settings)).toBe(settings);
    });
});
