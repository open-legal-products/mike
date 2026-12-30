import express, { type Response } from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

const sentry = vi.hoisted(() => ({
  reportError: vi.fn((..._args: unknown[]) => "event-1"),
  reportMessage: vi.fn(),
}));
vi.mock("../observability/sentry", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...sentry,
}));

import { AppError } from "../appError";
import { asReportableError, sendInternalError } from "../httpError";
import { protectInternalErrorResponses } from "../../middleware/internalErrorResponse";
import { CLEAR_SESSION_COOKIES, causedBySessionOver, isSessionOver } from "../sessionOver";

// What PostgREST and the direct driver both hand back when the database
// refuses a statement because its session has ended.
const REFUSAL = { code: "42501", details: null, hint: null, message: "session_not_found" };
const EXPIRED = { code: "session_expired", detail: "Invalid or expired session" };

/** A request past requireAuth: in user mode it carries the user's own handle. */
function appThat(answer: (res: Response) => unknown, { actsAsUser = true, source = "cookie" } = {}) {
  const app = express();
  app.use(protectInternalErrorResponses);
  app.get("/data", (_req, res) => {
    if (actsAsUser) res.locals.db = {};
    // As requireAuth leaves it for a cookie session.
    if (source === "cookie") res.locals[CLEAR_SESSION_COOKIES] = () => res.clearCookie("mike-session");
    answer(res);
  });
  return app;
}

describe("a session the database says is over", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("is recognised by the database's own words, wherever in the causes they are", () => {
    expect(isSessionOver(REFUSAL)).toBe(true);
    expect(isSessionOver({ code: "42501", message: "permission denied for table projects" })).toBe(false);
    expect(isSessionOver({ code: "P0001", message: "session_not_found" })).toBe(false);
    expect(causedBySessionOver(new AppError("db.query_failed", "projects lookup failed", { cause: asReportableError(REFUSAL) }))).toBe(true);
    expect(causedBySessionOver(new Error("unrelated"))).toBe(false);
  });

  it("is answered 401 session_expired, with the cookies cleared and nothing reported, when a route fails on it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await request(appThat((res) => sendInternalError(res, new AppError("db.query_failed", "projects lookup failed", { cause: REFUSAL }))))
      .get("/data")
      .set("Cookie", "mike-session=stale");
    expect(response.status).toBe(401);
    expect(response.body).toEqual(EXPIRED);
    expect(String(response.headers["set-cookie"])).toMatch(/mike-session=;/);
    expect(sentry.reportError).not.toHaveBeenCalled();
    expect(sentry.reportMessage).not.toHaveBeenCalled();
  });

  it("is answered the same when a handler passes the refusal on as its own 500", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const response = await request(appThat((res) => res.status(500).json({ detail: REFUSAL.message }))).get("/data");
    expect(response.status).toBe(401);
    expect(response.body).toEqual(EXPIRED);
    expect(sentry.reportMessage).not.toHaveBeenCalled();
  });

  it("leaves a bearer client's cookies alone", async () => {
    const response = await request(appThat((res) => sendInternalError(res, REFUSAL), { source: "bearer" }))
      .get("/data")
      .set("Cookie", "mike-session=other");
    expect(response.status).toBe(401);
    expect(response.headers["set-cookie"]).toBeUndefined();
  });

  it("stays a reported 500 where the request does not act as its user: the secret key has no session to lose", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const thrown = await request(appThat((res) => sendInternalError(res, REFUSAL), { actsAsUser: false })).get("/data");
    expect(thrown.status).toBe(500);
    expect(thrown.body.code).toBe("internal_error");
    expect(sentry.reportError).toHaveBeenCalledTimes(1);
    const written = await request(appThat((res) => res.status(500).json({ detail: REFUSAL.message }), { actsAsUser: false })).get("/data");
    expect(written.status).toBe(500);
  });

  it("does not take another permission failure for an ended session", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await request(appThat((res) => sendInternalError(res, { code: "42501", message: "permission denied for table projects" }))).get("/data");
    expect(response.status).toBe(500);
    expect(sentry.reportError).toHaveBeenCalledTimes(1);
  });
});
