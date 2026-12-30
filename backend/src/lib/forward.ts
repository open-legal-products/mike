import http from "node:http";
import https from "node:https";
import type { RequestHandler } from "express";
import { AppError } from "./appError";
import { sendUpstreamUnavailable } from "./httpError";

/** What is about one connection and not about the request it carries (RFC 9110, 7.6.1). */
const CONNECTION_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer",
  "transfer-encoding", "upgrade",
]);
/** How long the other process may take to begin its answer. */
const ANSWER_MS = 60_000;

/**
 * Pass a request on to another process of this backend as it came, and its
 * answer back: body, cookies and status untouched. Mount it before anything
 * that reads the body.
 *
 * The other process is told who is calling the way a proxy tells it: one
 * address in X-Forwarded-For, the one this process settled on with its own
 * TRUST_PROXY_HOPS, so that it counts this process as the single proxy in
 * front of it whatever stands in front of this one. It must therefore be
 * reachable by this process only.
 */
export function forwardTo(base: string): RequestHandler {
  const target = new URL(base);
  const { request } = target.protocol === "https:" ? https : http;
  const prefix = target.pathname.replace(/\/+$/, "");
  return (req, res) => {
    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined && !CONNECTION_HEADERS.has(name) && name !== "host" && !name.startsWith("x-forwarded-")) headers[name] = value;
    }
    headers["x-forwarded-for"] = req.ip ?? req.socket.remoteAddress ?? "";
    headers["x-forwarded-proto"] = req.protocol;
    if (req.headers.host) headers["x-forwarded-host"] = req.headers.host;
    // One id for the request in both processes' logs.
    const requestId = res.getHeader("x-request-id");
    if (typeof requestId === "string") headers["x-request-id"] = requestId;

    const refuse = (cause: unknown) => {
      if (res.headersSent) return void res.destroy();
      sendUpstreamUnavailable(
        res,
        new AppError("auth.sign_in_unavailable", "the sign-in process could not be reached", { cause }),
        { operation: "auth.forward" },
      );
    };
    const upstream = request(
      {
        protocol: target.protocol, hostname: target.hostname, port: target.port,
        method: req.method, path: `${prefix}${req.baseUrl}${req.url}`, headers, timeout: ANSWER_MS,
      },
      (answer) => {
        for (const [name, value] of Object.entries(answer.headers)) {
          if (value !== undefined && !CONNECTION_HEADERS.has(name) && name !== "x-request-id") res.setHeader(name, value);
        }
        res.status(answer.statusCode ?? 502);
        answer.on("error", () => res.destroy());
        answer.pipe(res);
      },
    );
    upstream.on("timeout", () => upstream.destroy(new Error("the sign-in process did not answer in time")));
    upstream.on("error", refuse);
    // The caller went away: nobody is waiting for the answer.
    res.on("close", () => {
      if (!res.writableEnded) upstream.destroy();
    });
    req.pipe(upstream);
  };
}
