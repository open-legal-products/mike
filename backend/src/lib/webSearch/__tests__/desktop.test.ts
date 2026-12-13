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
    it("uses the provider's own search for Claude, OpenAI and OpenRouter models, DuckDuckGo for the rest", () => {
        desktop();
        const settings = webSearchSettingsFromStored(null);

        expect(settings).toEqual({
            enabled: true,
            restrictToAllowedDomains: false,
            allowedDomains: [],
            claude: "provider",
            openai: "provider",
            openrouter: "provider",
            other: "duckduckgo",
        });
        for (const model of ["claude-sonnet-5-5", "gpt-6.1-sol", "openrouter/anthropic/claude-sonnet-5-5"]) {
            expect(webSearchPlanFor(settings, model, {})).toBe("provider");
        }
        for (const model of ["gemini-3.8-flash", "mistral-large-4", "xai/grok-4.3", "azure/gpt-6.1-sol"]) {
            expect(webSearchPlanFor(settings, model, {})).toBe("duckduckgo");
            expect(webSearchPlanFor(settings, model, null)).toBe("duckduckgo");
        }
        expect(webSearchAccountFor("provider", {})).toBeNull();
        expect(webSearchAccountFor("duckduckgo", {})).toEqual({
            backend: "duckduckgo",
            apiKey: null,
        });
    });

    it("keeps a stored choice of DuckDuckGo or a keyed service for each family", () => {
        desktop();
        const settings = webSearchSettingsFromStored({
            claude: "duckduckgo",
            openai: "brave",
            openrouter: "off",
        });

        expect(webSearchPlanFor(settings, "claude-sonnet-5-5", {})).toBe("duckduckgo");
        expect(webSearchPlanFor(settings, "gpt-6.1-sol", { brave: "k" })).toBe("brave");
        expect(webSearchPlanFor(settings, "openrouter/openai/gpt-6.1-sol", {})).toBeNull();
    });

    it("reads settings without an OpenRouter choice at its default", () => {
        desktop();
        const settings: WebSearchSettings = { ...DEFAULT_WEB_SEARCH_SETTINGS, enabled: true };

        expect(webSearchPlanFor(settings, "openrouter/openai/gpt-6.1-sol", {})).toBe("provider");
        expect(webSearchPlanFor(settings, "claude-sonnet-5-5", {})).toBe("provider");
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

    it("accepts the provider's search where the provider has one, and DuckDuckGo anywhere", () => {
        desktop();
        expect(parseWebSearchUpdate({ claude: "duckduckgo", other: "duckduckgo" })).toEqual({
            ok: true,
            update: { claude: "duckduckgo", other: "duckduckgo" },
        });
        expect(parseWebSearchUpdate({ openai: "provider", openrouter: "brave" })).toEqual({
            ok: true,
            update: { openai: "provider", openrouter: "brave" },
        });
        expect(parseWebSearchUpdate({ other: "provider" })).toMatchObject({ ok: false });
    });

    it("tells the client which choices it offers, the provider's search first", () => {
        desktop();
        expect(webSearchSettingsResponse(DESKTOP_WEB_SEARCH_SETTINGS)).toEqual({
            ...DESKTOP_WEB_SEARCH_SETTINGS,
            choices: webSearchFamilyChoices(),
        });
        for (const family of ["claude", "openai", "openrouter"] as const) {
            expect(webSearchFamilyChoices()[family]?.[0]).toBe("provider");
        }
        expect(webSearchFamilyChoices().other).not.toContain("provider");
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
            restrictToAllowedDomains: false,
            allowedDomains: [],
        };
        for (const model of MODELS) {
            expect(webSearchPlanFor(forced, model, { brave: "k" })).toBeNull();
        }
        expect(webSearchAccountFor("duckduckgo", { brave: "k" })).toBeNull();
        const settings = { ...DEFAULT_WEB_SEARCH_SETTINGS, enabled: true };
        expect(webSearchSettingsResponse(settings)).toBe(settings);
        // OpenRouter models are "other" models on the web, which has no
        // OpenRouter family and takes no choice for one.
        expect(webSearchSettingsFromStored({ openrouter: "provider" })).toEqual(DEFAULT_WEB_SEARCH_SETTINGS);
        expect(parseWebSearchUpdate({ openrouter: "provider" })).toMatchObject({ ok: false });
        expect(
            webSearchPlanFor({ ...settings, other: "brave" }, "openrouter/openai/gpt-6.1-sol", { brave: "k" }),
        ).toBe("brave");
    });
});
