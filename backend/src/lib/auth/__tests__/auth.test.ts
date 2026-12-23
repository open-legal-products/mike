import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const session = { auth: { getSession: vi.fn(), getUser: vi.fn() } };
  return {
    service: {
      auth: {
        getUser: vi.fn(),
        mfa: { getAuthenticatorAssuranceLevel: vi.fn() },
        admin: { deleteUser: vi.fn(), signOut: vi.fn() },
      },
    },
    session,
    createRequestSupabase: vi.fn(() => session),
  };
});
vi.mock("@supabase/supabase-js", () => ({ createClient: () => mocks.service }));
vi.mock("../../authSession", () => ({ createRequestSupabase: mocks.createRequestSupabase }));

import { createAdminAuth } from "../admin";
import { createRequestAuth } from "../request";

const user = { id: "u1", email: "u1@example.com" };
const refused = { message: "session expired", name: "AuthApiError", status: 401, __isAuthError: true };
const req = {} as Request;
const res = {} as Response;

beforeEach(() => {
  vi.stubEnv("SUPABASE_URL", "https://project.supabase.test");
  vi.stubEnv("SUPABASE_SECRET_KEY", "service-role");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  mocks.createRequestSupabase.mockReturnValue(mocks.session);
});

describe("request auth", () => {
  it("verifies a bearer token with the service client and passes GoTrue's error on untouched", async () => {
    mocks.service.auth.getUser.mockResolvedValueOnce({ data: { user }, error: null });
    expect(await createRequestAuth().verifyToken("token")).toEqual({ user, error: null });
    expect(mocks.service.auth.getUser).toHaveBeenCalledWith("token");

    mocks.service.auth.getUser.mockResolvedValueOnce({ data: { user: null }, error: refused });
    const answer = await createRequestAuth().verifyToken("token");
    expect(answer.user).toBeNull();
    expect(answer.error).toBe(refused);
  });

  it("verifies exactly the token one read of the cookie session returned", async () => {
    mocks.session.auth.getSession.mockResolvedValue({ data: { session: { access_token: "cookie-token" } }, error: null });
    mocks.session.auth.getUser.mockResolvedValue({ data: { user }, error: null });

    const session = await createRequestAuth().verifyCookieSession(req, res);

    expect(mocks.createRequestSupabase).toHaveBeenCalledWith(req, res);
    expect(mocks.session.auth.getSession).toHaveBeenCalledOnce();
    expect(mocks.session.auth.getUser).toHaveBeenCalledWith("cookie-token");
    expect(mocks.service.auth.getUser).not.toHaveBeenCalled();
    expect(session).toEqual({ user, token: "cookie-token", error: null, client: mocks.session });
  });

  it("asks nothing further without a session, and reports why the read failed", async () => {
    mocks.session.auth.getSession.mockResolvedValue({ data: { session: null }, error: refused });
    const session = await createRequestAuth().verifyCookieSession(req, res);
    expect(session).toMatchObject({ user: null, token: "" });
    expect(session.error).toBe(refused);
    expect(mocks.session.auth.getUser).not.toHaveBeenCalled();
  });

  it("reads the assurance level of the token it was given", async () => {
    const answer = { data: { currentLevel: "aal1", nextLevel: "aal2" }, error: null };
    mocks.service.auth.mfa.getAuthenticatorAssuranceLevel.mockResolvedValue(answer);
    expect(await createRequestAuth().assuranceLevel("token")).toBe(answer);
    expect(mocks.service.auth.mfa.getAuthenticatorAssuranceLevel).toHaveBeenCalledWith("token");
  });
});

describe("admin auth", () => {
  it("reaches GoTrue's admin API", async () => {
    mocks.service.auth.admin.deleteUser.mockResolvedValue({ data: { user: null }, error: refused });
    const { error } = await createAdminAuth().deleteUser("u1");
    expect(error).toBe(refused);
    expect(mocks.service.auth.admin.deleteUser).toHaveBeenCalledWith("u1");
  });
});

describe("configuration", () => {
  it("does not depend on the database driver", () => {
    vi.stubEnv("DB_DRIVER", "postgres");
    expect(() => createRequestAuth()).not.toThrow();
    expect(() => createAdminAuth()).not.toThrow();
  });

  it("throws when GoTrue is not configured", () => {
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    expect(() => createRequestAuth()).toThrow("SUPABASE_URL and SUPABASE_SECRET_KEY must be set");
    expect(() => createAdminAuth()).toThrow("SUPABASE_URL and SUPABASE_SECRET_KEY must be set");
  });
});
