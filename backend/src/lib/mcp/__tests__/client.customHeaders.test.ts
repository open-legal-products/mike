import { describe, expect, it } from "vitest";
import { headersForAuth, validateCustomHeaders } from "../client";

describe("validateCustomHeaders", () => {
    it("accepts valid custom headers and trims header names", () => {
        expect(
            validateCustomHeaders({
                " X-Api-Key ": "secret-123",
                "X-Tenant-Id": "org-42",
            }),
        ).toEqual({
            "X-Api-Key": "secret-123",
            "X-Tenant-Id": "org-42",
        });
    });

    it.each([
        "Host",
        "Transfer-Encoding",
        "Content-Length",
        "Connection",
        "Keep-Alive",
        "Proxy-Authenticate",
        "Proxy-Authorization",
        "Proxy-Connection",
        "TE",
        "Trailer",
        "Upgrade",
    ])("rejects blocked framing/hop-by-hop header %s (case-insensitive)", (name) => {
        expect(() => validateCustomHeaders({ [name]: "value" })).toThrow(
            /Invalid custom header name/,
        );
        expect(() => validateCustomHeaders({ [name.toLowerCase()]: "value" })).toThrow(
            /Invalid custom header name/,
        );
    });

    it("rejects header values containing CR or LF characters", () => {
        expect(() =>
            validateCustomHeaders({ "X-Custom": "ok\r\nX-Injected: bad" }),
        ).toThrow(/CR|LF|line break|control|invalid/i);
        expect(() =>
            validateCustomHeaders({ "X-Custom": "ok\nX-Injected: bad" }),
        ).toThrow(/CR|LF|line break|control|invalid/i);
    });
});

describe("headersForAuth", () => {
    it("drops blocked framing/hop-by-hop headers and CR/LF values already stored in config", () => {
        const headers = headersForAuth({
            bearerToken: "tok-123",
            headers: {
                "X-Tenant-Id": "org-42",
                Host: "evil.example",
                "Transfer-Encoding": "chunked",
                "Content-Length": "0",
                Connection: "keep-alive",
                Upgrade: "websocket",
                "Proxy-Authorization": "Basic abc",
                "X-Injected": "ok\r\nEvil: 1",
            },
        });

        expect(headers).toEqual({
            "X-Tenant-Id": "org-42",
            Authorization: "Bearer tok-123",
        });
    });
});
