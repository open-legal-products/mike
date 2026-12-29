// @vitest-environment node
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clientAddress, rewriteForwardedFor, trustedProxyHops } from "./clientAddress";

describe("trustedProxyHops", () => {
    it.each([
        ["0", 0],
        [" 1 ", 1],
        ["12", 12],
        [undefined, null],
        ["", null],
        ["-1", null],
        ["1.5", null],
        ["true", null],
    ])("reads %j as %j", (value, hops) => {
        expect(trustedProxyHops(value, undefined)).toBe(hops);
        expect(trustedProxyHops(value, "supabase")).toBe(hops);
        // Where the API signs people in itself, what is not said is none.
        expect(trustedProxyHops(value, " Builtin ")).toBe(hops ?? 0);
    });
});

describe("clientAddress", () => {
    it.each([
        // Nothing in front: only the connection counts, whatever the request says.
        [undefined, 0, "peer"],
        ["6.6.6.6", 0, "peer"],
        ["6.6.6.6, 7.7.7.7", 0, "peer"],
        // One proxy, which recorded who connected to it on the right.
        ["203.0.113.9", 1, "203.0.113.9"],
        ["6.6.6.6, 203.0.113.9", 1, "203.0.113.9"],
        ["6.6.6.6,, 203.0.113.9, 10.0.0.2", 2, "203.0.113.9"],
        // Fewer proxies than were promised.
        [undefined, 1, "peer"],
        ["203.0.113.9", 3, "203.0.113.9"],
    ])("of %j behind %i proxies is %s", (forwardedFor, hops, address) => {
        expect(clientAddress(forwardedFor, "peer", hops)).toBe(address);
    });
});

describe("rewriteForwardedFor", () => {
    let server: Server | undefined;
    afterEach(() => {
        server?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });
    const seenBy = async (forwardedFor?: string) => {
        server = createServer((request, response) => response.end(String(request.headers["x-forwarded-for"])));
        await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, {
            headers: forwardedFor ? { "X-Forwarded-For": forwardedFor } : {},
        });
        return response.text();
    };

    // In this order: a subscription lasts as long as the process.
    it("passes the header on while nothing is said, and says when a value is no use", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        rewriteForwardedFor();
        expect(error).not.toHaveBeenCalled();
        vi.stubEnv("WEB_TRUST_PROXY_HOPS", "one");
        rewriteForwardedFor();
        expect(error).toHaveBeenCalledOnce();
        expect(await seenBy("6.6.6.6")).toBe("6.6.6.6");
    });

    it("replaces what a browser claims with where it connected from, by default with the built-in sign-in", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        vi.stubEnv("AUTH_DRIVER", "builtin");
        rewriteForwardedFor();
        expect(error).not.toHaveBeenCalled();
        expect(await seenBy("6.6.6.6")).toBe("127.0.0.1");
        server?.close();
        expect(await seenBy()).toBe("127.0.0.1");
        vi.stubEnv("WEB_TRUST_PROXY_HOPS", "one");
        rewriteForwardedFor();
        expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("nothing in front of this server is trusted"));
    });
});
