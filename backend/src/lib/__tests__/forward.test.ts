import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forwardTo } from "../forward";

// The API passes `/auth` on to the sign-in process with this. Both ends are
// real servers here: what matters is what crosses between them.
const servers: http.Server[] = [];
const listen = (app: http.RequestListener): Promise<string> =>
  new Promise((resolve) => {
    const server = http.createServer(app).listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
    servers.push(server);
  });

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  vi.restoreAllMocks();
});

/** The other process: answers with what it was sent. */
function echo() {
  const seen: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  const app = express();
  app.use(express.text({ type: "*/*" }));
  app.all("/{*path}", (req, res) => {
    seen.push({ method: req.method, url: req.originalUrl, headers: req.headers, body: typeof req.body === "string" ? req.body : "" });
    res.status(req.originalUrl.includes("refused") ? 401 : 200)
      .set("set-cookie", ["mike-session=abc; Path=/; HttpOnly", "other=1; Path=/"])
      .set("x-request-id", "the-other-process-own")
      .json({ code: req.originalUrl.includes("refused") ? "session_expired" : "ok" });
  });
  return { app, seen };
}

function api(target: string, hops = 0) {
  const app = express();
  app.set("trust proxy", hops);
  app.use((_req, res, next) => {
    res.setHeader("x-request-id", "req-from-the-api");
    next();
  });
  app.use("/auth", forwardTo(target));
  // After it: a body parser in front would have eaten what is passed on.
  app.use(express.json());
  app.get("/projects", (_req, res) => res.json({ served: "here" }));
  return app;
}

describe("passing requests on to another process", () => {
  it("sends the request as it came and the answer back untouched", async () => {
    const other = echo();
    const app = api(await listen(other.app));

    const body = JSON.stringify({ email: "a@example.test", password: "kept exactly, with  two spaces" });
    const response = await request(app)
      .post("/auth/login?next=%2Fprojects")
      .set("Content-Type", "application/json")
      .set("Cookie", "mike-session=before")
      .set("Authorization", "Bearer token-of-the-caller")
      .send(body);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ code: "ok" });
    expect(response.headers["set-cookie"]).toEqual(["mike-session=abc; Path=/; HttpOnly", "other=1; Path=/"]);
    // The id the caller sees is the API's, and the other process logged under it too.
    expect(response.headers["x-request-id"]).toBe("req-from-the-api");

    expect(other.seen).toHaveLength(1);
    const [seen] = other.seen;
    expect(seen).toMatchObject({ method: "POST", url: "/auth/login?next=%2Fprojects", body });
    expect(seen.headers).toMatchObject({
      cookie: "mike-session=before",
      authorization: "Bearer token-of-the-caller",
      "content-type": "application/json",
      "x-request-id": "req-from-the-api",
    });
  });

  it("passes a refusal on as the refusal it was", async () => {
    const other = echo();
    const response = await request(api(await listen(other.app))).get("/auth/refused");
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ code: "session_expired" });
  });

  it("says who is calling in one address of its own finding, whatever the caller claims", async () => {
    const other = echo();
    const target = await listen(other.app);

    // Nothing in front of the API: the caller's claims are not believed.
    await request(api(target, 0)).get("/auth/session")
      .set("X-Forwarded-For", "203.0.113.9").set("X-Forwarded-Host", "evil.example").set("X-Forwarded-Proto", "https");
    expect(other.seen[0].headers["x-forwarded-for"]).toMatch(/127\.0\.0\.1$/);
    expect(other.seen[0].headers["x-forwarded-proto"]).toBe("http");
    expect(other.seen[0].headers["x-forwarded-host"]).toMatch(/^127\.0\.0\.1:\d+$/);

    // One proxy in front of the API: its word for the caller is, and only its.
    await request(api(target, 1)).get("/auth/session").set("X-Forwarded-For", "198.51.100.7, 203.0.113.9");
    expect(other.seen[1].headers["x-forwarded-for"]).toBe("203.0.113.9");
  });

  it("leaves every other path to the API", async () => {
    const other = echo();
    const response = await request(api(await listen(other.app))).get("/projects");
    expect(response.body).toEqual({ served: "here" });
    expect(other.seen).toHaveLength(0);
  });

  it("answers 503 with no detail when the other process is not there", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const gone = await listen((_req, res) => res.end());
    await new Promise((done) => servers.pop()!.close(done));

    const response = await request(api(gone)).post("/auth/login").send({ email: "a@example.test" });
    expect(response.status).toBe(503);
    expect(JSON.stringify(response.body)).not.toContain("ECONNREFUSED");
    expect(JSON.stringify(response.body)).not.toContain("127.0.0.1");
  });
});
