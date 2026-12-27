import { afterEach, describe, expect, it, vi } from "vitest";
import {
    isProviderOffered,
    rememberOfferedProviders,
    rememberedOfferedProviders,
} from "./offeredProviders";

const KEY = "mike:offered-providers";

afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
});

describe("offered providers", () => {
    it("offers every provider when the backend names none", () => {
        expect(isProviderOffered("vercel", null)).toBe(true);
        expect(isProviderOffered("vercel", ["openai"])).toBe(false);
        expect(isProviderOffered("openai", ["openai"])).toBe(true);
    });

    it("remembers the backend's answer and forgets it when there is none", () => {
        rememberOfferedProviders(["openai", "claude"]);
        expect(rememberedOfferedProviders()).toEqual(["openai", "claude"]);
        rememberOfferedProviders(null);
        expect(window.localStorage.getItem(KEY)).toBeNull();
        expect(rememberedOfferedProviders()).toBeNull();
    });

    it("ignores a stored value that is not a list of provider names", () => {
        window.localStorage.setItem(KEY, "{not json");
        expect(rememberedOfferedProviders()).toBeNull();
        window.localStorage.setItem(KEY, JSON.stringify({ openai: true }));
        expect(rememberedOfferedProviders()).toBeNull();
        window.localStorage.setItem(KEY, JSON.stringify(["openai", 3]));
        expect(rememberedOfferedProviders()).toBeNull();
    });

    it("carries on when the browser refuses storage", () => {
        vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new Error("quota");
        });
        expect(() => rememberOfferedProviders(["openai"])).not.toThrow();
    });
});
