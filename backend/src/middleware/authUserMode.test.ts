import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// requireAuth in DB_ACCESS_MODE=user: the token is verified with the
// publishable key, every query the middleware makes goes through the user's
// own client, and that client is what handlers receive. The secret-key client
// must never be built.
const mocks = vi.hoisted(() => ({
  createServerSupabase: vi.fn(() => {
    throw new Error("the secret-key client must not be created in user mode");
  }),
  createClient: vi.fn(),
  getUser: vi.fn(),
  assurance: vi.fn(),
  profile: vi.fn(),
  rpc: vi.fn(),
  syncProfileEmail: vi.fn(),
}));

vi.mock("../lib/supabase", () => ({
  createServerSupabase: mocks.createServerSupabase,
}));
vi.mock("../lib/userLookup", () => ({ syncProfileEmail: mocks.syncProfileEmail }));
vi.mock("@supabase/supabase-js", () => ({ createClient: mocks.createClient }));

import { requireAuth } from "./auth";

const GATE = "g".repeat(64);
const ENV = {
  DB_ACCESS_MODE: "user",
  SUPABASE_URL: "https://project.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "publishable-key",
  SUPABASE_GATE_SECRET: GATE,
};

type ClientOptions = {
  accessToken?: () => Promise<string>;
  global?: { headers?: Record<string, string> };
};

function userQuery() {
  const query = { select: () => query, eq: () => query, maybeSingle: mocks.profile };
  return query;
}

function call(headers: Record<string, string> = { authorization: "Bearer user-token" }) {
  const req = { headers, method: "GET", originalUrl: "/projects" } as unknown as Request;
  const res = { locals: {} as Record<string, unknown>, status: vi.fn().mockReturnThis(), json: vi.fn() };
  const next = vi.fn();
  return { req, res, next, run: () => requireAuth(req as never, res as unknown as Response, next) };
}

describe("requireAuth with DB_ACCESS_MODE=user", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    vi.clearAllMocks();
    for (const [name, value] of Object.entries(ENV)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
    saved.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
    delete process.env.SUPABASE_SECRET_KEY;

    mocks.getUser.mockResolvedValue({
      data: { user: { id: "user-1", email: "User@Example.test", email_confirmed_at: "2026-01-01" } },
      error: null,
    });
    mocks.rpc.mockResolvedValue({
      data: [{ account_deletion_requested_at: null, mfa_on_login: false }],
      error: null,
    });
    mocks.createClient.mockImplementation((_url: string, _key: string, options: ClientOptions) =>
      options?.accessToken
        ? { kind: "user", options, from: userQuery, rpc: mocks.rpc }
        : { kind: "verifier", auth: { getUser: mocks.getUser, mfa: { getAuthenticatorAssuranceLevel: mocks.assurance } } },
    );
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("authenticates without the secret key and hands the handler the user's own client", async () => {
    const { res, next, run } = call();
    await run();

    expect(next).toHaveBeenCalledTimes(1);
    expect(mocks.createServerSupabase).not.toHaveBeenCalled();
    expect(mocks.getUser).toHaveBeenCalledWith("user-token");
    expect(res.locals.userId).toBe("user-1");
    expect(res.locals.userEmail).toBe("user@example.test");

    const db = res.locals.db as { kind: string; options: ClientOptions };
    expect(db.kind).toBe("user");
    // Built from the publishable key, the caller's token and the gate header.
    const userCall = mocks.createClient.mock.calls.find(([, , options]) => options?.accessToken);
    expect(userCall?.[1]).toBe("publishable-key");
    expect(await db.options.accessToken?.()).toBe("user-token");
    expect(db.options.global?.headers).toEqual({ "x-mike-backend": GATE });
  });

  it("makes one database call for the sign-in rules, and never writes the address as the user", async () => {
    const { next, run } = call();
    await run();
    // auth_session_state reports deletion and the MFA preference and copies
    // the address; it is the only call the gate allows before those rules.
    expect(mocks.rpc.mock.calls).toEqual([["auth_session_state"]]);
    expect(mocks.profile).not.toHaveBeenCalled();
    expect(mocks.syncProfileEmail).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("requires the second factor when the account asks for it at sign-in", async () => {
    mocks.rpc.mockResolvedValue({
      data: [{ account_deletion_requested_at: null, mfa_on_login: true }],
      error: null,
    });
    mocks.assurance.mockResolvedValue({
      data: { currentLevel: "aal1", nextLevel: "aal2" },
      error: null,
    });
    const first = call();
    await first.run();
    expect(first.res.status).toHaveBeenCalledWith(403);
    expect(first.next).not.toHaveBeenCalled();

    mocks.assurance.mockResolvedValue({
      data: { currentLevel: "aal2", nextLevel: "aal2" },
      error: null,
    });
    const second = call();
    await second.run();
    expect(second.next).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the sign-in rules cannot be read", async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: "unavailable", code: "57014" } });
    const { res, next, run } = call();
    await run();
    expect(res.status).toHaveBeenCalledWith(500);
    expect(next).not.toHaveBeenCalled();
  });

  it("answers a session that ended between the two lookups as an expired session, not as a fault", async () => {
    // Signed out in another tab, or run out this second: the sign-in still
    // knew the token when it was asked, and the database no longer does.
    mocks.rpc.mockResolvedValue({ data: null, error: { code: "42501", message: "session_not_found" } });
    const { res, next, run } = call();
    await run();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: "session_expired" }));
    expect(next).not.toHaveBeenCalled();
  });

  it("names a gate secret the database does not know, so it pages as one install problem", async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: "42501", message: "direct access to the database API is not allowed" },
    });
    const { res, next, run } = call();
    await run();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(next).not.toHaveBeenCalled();
  });

  it("checks account deletion through the user's client and still refuses a deleted account", async () => {
    mocks.rpc.mockResolvedValue({
      data: [{ account_deletion_requested_at: "2026-10-13", mfa_on_login: false }],
      error: null,
    });
    const { res, next, run } = call();
    await run();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
    expect(mocks.createServerSupabase).not.toHaveBeenCalled();
  });

  it("fails closed when the gate secret is missing", async () => {
    delete process.env.SUPABASE_GATE_SECRET;
    const { res, next, run } = call();
    await run();
    expect(res.status).toHaveBeenCalledWith(500);
    expect(next).not.toHaveBeenCalled();
    expect(res.locals.db).toBeUndefined();
  });

  it("rejects a token the verifier does not recognise before any client is built for it", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null }, error: { name: "AuthApiError", status: 401, message: "bad jwt" } });
    const { res, next, run } = call();
    await run();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
    expect(mocks.createClient.mock.calls.some(([, , options]) => options?.accessToken)).toBe(false);
  });

  it("treats an unconfirmed address as matching nothing", async () => {
    mocks.getUser.mockResolvedValue({ data: { user: { id: "user-1", email: "user@example.test", email_confirmed_at: null } }, error: null });
    const { res, run } = call();
    await run();
    expect(res.locals.userEmail).toBe("");
  });
});
