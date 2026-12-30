import type { Request, Response } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), open: vi.fn() }));
vi.mock("../../db/userLogin", () => ({
  createUserDirectDb: (identity: unknown) => {
    mocks.open(identity);
    return { rpc: mocks.rpc };
  },
}));

import { authCookieName } from "../../authSession";
import { databaseRequestAuth, verifySessionLookup } from "../databaseSession";

// An API beside a sign-in process asks the database whose session a token is.
// It has nothing else to ask with, so what matters here is what it makes of
// each answer.
const TOKEN = "Ab3".repeat(10) + "Zz";
const row = (over: Record<string, unknown> = {}) => ({
  user_id: "user-1", email: "a@example.test", email_confirmed: true, aal: "aal1", second_factor: null, ...over,
});
const refusal = (code: string, message: string) => ({ data: null, error: { code, message }, status: 403 });

beforeEach(() => {
  mocks.rpc.mockReset();
  mocks.open.mockReset();
  vi.stubEnv("AUTH_SESSION_MAX_DAYS", "7");
});

describe("a session asked of the database", () => {
  it("hands the database the token itself, on the login that acts only as a user", async () => {
    mocks.rpc.mockResolvedValue({ data: [row()], error: null });
    const { user, error } = await databaseRequestAuth().verifyToken(TOKEN);
    expect(error).toBeNull();
    expect(user).toMatchObject({ id: "user-1", email: "a@example.test", factors: [] });
    expect(user?.email_confirmed_at).toBeTruthy();
    expect(mocks.open).toHaveBeenCalledWith({ scheme: "session", credential: TOKEN });
    // With how old the deployment lets a session get.
    expect(mocks.rpc).toHaveBeenCalledWith("auth_session_identity", { p_max_seconds: 7 * 86_400 });
  });

  it("does not ask about what cannot be a session's token", async () => {
    for (const token of ["", "short", `${TOKEN}x`, "eyJhbGciOiJIUzI1NiJ9.e30.x", `${TOKEN.slice(0, -1)}-`]) {
      const { user, error } = await databaseRequestAuth().verifyToken(token);
      expect(user).toBeNull();
      expect(error).toMatchObject({ status: 403, code: "session_not_found" });
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("takes a refusal, and no row, for a session that is over", async () => {
    mocks.rpc.mockResolvedValueOnce(refusal("42501", "session_not_found"));
    expect((await databaseRequestAuth().verifyToken(TOKEN)).error).toMatchObject({ status: 403, code: "session_not_found" });
    // Ended for its age by the call itself.
    mocks.rpc.mockResolvedValueOnce({ data: [], error: null });
    expect((await databaseRequestAuth().verifyToken(TOKEN)).error).toMatchObject({ status: 403, code: "session_not_found" });
  });

  it("does not take an outage or a missing secret for a refusal", async () => {
    mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: "57014", message: "canceling statement" }, status: 500 });
    const outage = await databaseRequestAuth().verifyToken(TOKEN);
    expect(outage.user).toBeNull();
    expect(outage.error?.status).toBeGreaterThanOrEqual(500);

    mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: "55000", message: "session_secret_not_registered" }, status: 500 });
    const unregistered = await databaseRequestAuth().verifyToken(TOKEN);
    expect(unregistered.error).toMatchObject({ status: 500 });
    expect(unregistered.error?.message).toContain("migrate.sh session-secret");
  });

  it("reads the session from the cookie, and hands back no client of its own", async () => {
    mocks.rpc.mockResolvedValue({ data: [row()], error: null });
    // The latest login's cookie is the one that counts.
    const req = { headers: { cookie: `${authCookieName()}-1=stale; ${authCookieName()}-2=${TOKEN}` } } as unknown as Request;
    const found = await databaseRequestAuth().verifyCookieSession(req, {} as Response);
    expect(found).toMatchObject({ token: TOKEN, client: null, error: null });
    expect(found.user?.id).toBe("user-1");
    expect(mocks.open).toHaveBeenCalledWith({ scheme: "session", credential: TOKEN });
    const nobody = await databaseRequestAuth().verifyCookieSession({ headers: {} } as unknown as Request, {} as Response);
    expect(nobody).toEqual({ user: null, token: "", error: null, client: null });
  });

  it("says what a session has proved and what its account could", async () => {
    const level = async (over: Record<string, unknown>) => {
      mocks.rpc.mockResolvedValueOnce({ data: [row(over)], error: null });
      return (await databaseRequestAuth().assuranceLevel(TOKEN)).data;
    };
    expect(await level({})).toEqual({ currentLevel: "aal1", nextLevel: "aal1" });
    // An authenticator never confirmed asks nothing of anybody.
    expect(await level({ second_factor: false })).toEqual({ currentLevel: "aal1", nextLevel: "aal1" });
    expect(await level({ second_factor: true })).toEqual({ currentLevel: "aal1", nextLevel: "aal2" });
    expect(await level({ second_factor: true, aal: "aal2" })).toEqual({ currentLevel: "aal2", nextLevel: "aal2" });

    mocks.rpc.mockResolvedValueOnce({ data: [row({ second_factor: true })], error: null });
    expect((await databaseRequestAuth().verifyToken(TOKEN)).user?.factors).toEqual([{ factor_type: "totp", status: "verified" }]);
  });

  it("ends the account's sessions as the user, and is told when that needs the second factor", async () => {
    mocks.rpc.mockResolvedValueOnce({ data: 2, error: null });
    expect(await databaseRequestAuth().endSessions(TOKEN)).toEqual({ error: null });
    expect(mocks.rpc).toHaveBeenCalledWith("auth_end_own_sessions");

    mocks.rpc.mockResolvedValueOnce(refusal("42501", "insufficient_aal"));
    expect((await databaseRequestAuth().endSessions(TOKEN)).error).toMatchObject({ status: 403, code: "insufficient_aal" });
    mocks.rpc.mockResolvedValueOnce(refusal("42501", "session_not_found"));
    expect((await databaseRequestAuth().endSessions(TOKEN)).error).toMatchObject({ code: "session_not_found" });
  });

  it("starts only where the database can verify a session at all", async () => {
    mocks.rpc.mockResolvedValueOnce(refusal("42501", "session_not_found"));
    await expect(verifySessionLookup()).resolves.toBeUndefined();

    mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: "55000", message: "session_secret_not_registered" }, status: 500 });
    await expect(verifySessionLookup()).rejects.toMatchObject({ code: "configuration_invalid" });
  });
});
