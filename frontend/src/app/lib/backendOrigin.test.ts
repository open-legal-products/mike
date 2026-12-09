import { afterEach, describe, expect, it, vi } from "vitest";
import {
    backendOrigin,
    backendOriginFailureCode,
    warnIfBackendOriginUnusable,
} from "./backendOrigin";

function failureCode(): string | null {
    try {
        backendOrigin();
        return null;
    } catch (error) {
        return backendOriginFailureCode(error);
    }
}

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("backendOrigin", () => {
    it("uses the configured API, without a trailing slash", () => {
        vi.stubEnv("API_BASE_URL", " https://backend.example.test/base/ ");
        expect(backendOrigin()).toBe("https://backend.example.test/base");
    });

    it("falls back to the local API outside production", () => {
        vi.stubEnv("API_BASE_URL", "");
        expect(backendOrigin()).toBe("http://localhost:3001");
    });

    it("refuses to guess in production", () => {
        vi.stubEnv("NODE_ENV", "production");
        vi.stubEnv("API_BASE_URL", "");
        expect(() => backendOrigin()).toThrow("API_BASE_URL is required at runtime.");
    });

    it("rejects an address that is not http or https", () => {
        vi.stubEnv("API_BASE_URL", "ftp://backend.example.test");
        expect(() => backendOrigin()).toThrow("API_BASE_URL must use http or https.");
    });

    it("names a missing production value for the gateway", () => {
        vi.stubEnv("NODE_ENV", "production");
        vi.stubEnv("API_BASE_URL", "  ");
        expect(failureCode()).toBe("api_base_url_missing");
    });

    // `localhost:3001` parses, with "localhost:" as its scheme; a bare host
    // does not parse at all. Both are the same mistake to whoever made it.
    it.each(["localhost:3001", "backend", "ftp://backend.example.test"])(
        "names an unusable value for the gateway: %s",
        (url) => {
            vi.stubEnv("API_BASE_URL", url);
            expect(failureCode()).toBe("api_base_url_invalid");
        },
    );

    // Node's fetch refuses a URL with credentials ("Request cannot be
    // constructed from a URL that includes credentials", quoting them), so
    // the value would fail every proxied request after passing at boot.
    it.each(["http://ops-login:s3cret@backend:3001", "https://ops-login@backend", "http://:s3cret@backend"])(
        "rejects credentials without repeating them: %s",
        (url) => {
            vi.stubEnv("API_BASE_URL", url);
            expect(failureCode()).toBe("api_base_url_invalid");
            expect(backendOrigin).toThrow("API_BASE_URL must not contain a username or password.");
            const log = vi.fn();
            warnIfBackendOriginUnusable(log);
            expect(log.mock.calls[0]?.[0]).not.toMatch(/ops-login|s3cret/);
        },
    );

    // The request path is appended to the value, so it would end up in the
    // query or the fragment instead of the path.
    it.each(["http://backend:3001/?tenant=a", "http://backend:3001/?", "http://backend:3001/#api", "http://backend:3001#"])(
        "rejects a query or fragment: %s",
        (url) => {
            vi.stubEnv("API_BASE_URL", url);
            expect(failureCode()).toBe("api_base_url_invalid");
            expect(backendOrigin).toThrow("API_BASE_URL must not contain a query or fragment.");
        },
    );

    it.each(["http://", "https://:8443"])("rejects an address without a host: %s", (url) => {
        vi.stubEnv("API_BASE_URL", url);
        expect(failureCode()).toBe("api_base_url_invalid");
    });

    it("does not claim an error it did not throw", () => {
        expect(backendOriginFailureCode(new Error("API_BASE_URL is required at runtime."))).toBeNull();
    });
});

describe("warnIfBackendOriginUnusable", () => {
    it("says once at boot what to set, and lets the server start", () => {
        vi.stubEnv("NODE_ENV", "production");
        vi.stubEnv("VERCEL", "");
        vi.stubEnv("API_BASE_URL", "");
        const log = vi.fn();

        expect(() => warnIfBackendOriginUnusable(log)).not.toThrow();

        expect(log).toHaveBeenCalledOnce();
        expect(log.mock.calls[0]?.[0]).toContain("API_BASE_URL is required at runtime.");
        expect(log.mock.calls[0]?.[0]).toContain("API_BASE_URL=http://localhost:3001");
    });

    it("is silent on Vercel, which routes /api to the api service itself", () => {
        vi.stubEnv("NODE_ENV", "production");
        vi.stubEnv("VERCEL", "1");
        vi.stubEnv("API_BASE_URL", "");
        const log = vi.fn();
        warnIfBackendOriginUnusable(log);
        expect(log).not.toHaveBeenCalled();
    });

    it("is silent when the address is usable", () => {
        vi.stubEnv("NODE_ENV", "production");
        vi.stubEnv("API_BASE_URL", "http://backend:3001");
        const log = vi.fn();
        warnIfBackendOriginUnusable(log);
        expect(log).not.toHaveBeenCalled();
    });
});
