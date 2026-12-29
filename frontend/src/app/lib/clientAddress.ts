import { subscribe } from "node:diagnostics_channel";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

/**
 * How many proxies stand between this server and its visitors, from
 * WEB_TRUST_PROXY_HOPS: 0 when browsers connect to it directly. When that is
 * not said, or not a count, null, and with the backend's own sign-in
 * (AUTH_DRIVER=builtin) none: that has nothing but the address to tell people
 * who guess apart by, so it is never one they chose themselves. With a proxy
 * nobody mentioned, all its visitors count as one.
 */
export function trustedProxyHops(
    value: string | undefined = process.env.WEB_TRUST_PROXY_HOPS,
    authDriver: string | undefined = process.env.AUTH_DRIVER,
): number | null {
    const hops = value?.trim() ?? "";
    if (/^\d{1,2}$/.test(hops)) return Number(hops);
    return authDriver?.trim().toLowerCase() === "builtin" ? 0 : null;
}

/**
 * The address a request came from. Each trusted proxy adds the address it was
 * sent the request from to the right of X-Forwarded-For, and the last of them
 * is who connected here. Whatever is further left was in the request when it
 * reached the first of them: its sender may have made it up.
 */
export function clientAddress(
    forwardedFor: string | undefined,
    peer: string,
    hops: number,
): string {
    const seen = (forwardedFor ?? "").split(",").map((address) => address.trim()).filter(Boolean);
    const chain = [...seen, peer];
    return chain[Math.max(chain.length - 1 - hops, 0)];
}

/**
 * The API limits guesses by the network they come from, and takes that from
 * X-Forwarded-For. Next only fills the header in when a request has none, so
 * one that reaches this server directly could name any network it liked. With
 * a count of proxies, every request goes on with one address in it, the one
 * this server knows. Without, the header is passed on as it came.
 *
 * Here because a route handler is not shown the connection.
 */
export function rewriteForwardedFor(hops: number | null = trustedProxyHops()): void {
    const said = process.env.WEB_TRUST_PROXY_HOPS?.trim();
    if (said && trustedProxyHops(said, "") === null) {
        console.error(
            `[api-gateway] WEB_TRUST_PROXY_HOPS must be the number of proxies in front of this server, 0 for none. It is ignored, and ${
                hops === null ? "X-Forwarded-For is passed on as it comes" : "nothing in front of this server is trusted"
            }.`,
        );
    }
    if (hops === null) return;
    subscribe("http.server.request.start", (message) => {
        const { request, socket } = message as { request: IncomingMessage; socket: Socket };
        const forwardedFor = request.headers["x-forwarded-for"];
        request.headers["x-forwarded-for"] = clientAddress(
            Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor,
            socket.remoteAddress ?? "",
            hops,
        );
    });
}
