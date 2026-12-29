import { StrictMode } from "react";
import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useMailedToken } from "./useMailedToken";

const open = (url: string) => window.history.replaceState({ kept: true }, "", url);

describe("useMailedToken", () => {
    afterEach(() => open("/"));

    it("takes the token out of the address bar and keeps the rest", () => {
        open("/reset-password?preview=1#token=abc_-123");
        const { result } = renderHook(useMailedToken, { wrapper: StrictMode });
        expect(result.current).toBe("abc_-123");
        expect(window.location.pathname + window.location.search + window.location.hash).toBe("/reset-password?preview=1");
        expect(window.history.state).toEqual({ kept: true });
    });

    it("is null without one, and leaves another fragment alone", () => {
        open("/forgot-password#section");
        expect(renderHook(useMailedToken).result.current).toBeNull();
        expect(window.location.hash).toBe("#section");
    });

    it("still has it when the page was off the screen for a moment, and only that page", () => {
        open("/auth/confirm-email#token=abc");
        const first = renderHook(useMailedToken);
        first.unmount();
        expect(renderHook(useMailedToken).result.current).toBe("abc");
        open("/reset-password");
        expect(renderHook(useMailedToken).result.current).toBeNull();
    });
});
