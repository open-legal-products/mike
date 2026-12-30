import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// One process serving both modes: DB_ACCESS_MODE stays `service` and a
// resolver moves chosen accounts to user mode. requireAuth decides once per
// request, and the rest of the request sees that decision.
const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  getUser: vi.fn(),
  profile: vi.fn(),
  rpc: vi.fn(),
  syncProfileEmail: vi.fn(),
}));

vi.mock("../lib/userLookup", () => ({ syncProfileEmail: mocks.syncProfileEmail }));
vi.mock("@supabase/supabase-js", () => ({ createClient: mocks.createClient }));

import { requireAuth } from "./auth";
import { createServerSupabase } from "../lib/supabase";
import {
  requestsActAsUser,
  setRequestAccessModeResolver,
} from "../lib/requestAccessMode";

const ENV = {
  SUPABASE_URL: "https://project.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "publishable-key",
  SUPABASE_SECRET_KEY: "secret-key-for-tests",
  SUPABASE_GATE_SECRET: "g".repeat(64),
};

type ClientOptions = { accessToken?: () => Promise<string> };

function query() {
  const q = { select: () => q, eq: () => q, maybeSingle: mocks.profile };
  return q;
}

async function request(userId: string) {
  mocks.getUser.mockResolvedValue({
    data: { user: { id: userId, email: "user@example.test", email_confirmed_at: "2026-01-01" } },
    error: null,
  });
  const req = {
    headers: { authorization: "Bearer user-token" },
    method: "GET",
    originalUrl: "/projects",
  } as unknown as Request;
  const res = { locals: {} as Record<string, unknown>, status: vi.fn().mockReturnThis(), json: vi.fn() };
  const seen: { actsAsUser?: boolean; secretKeyClient?: "allowed" | "refused" } = {};
  await requireAuth(req as never, res as unknown as Response, () => {
    seen.actsAsUser = requestsActAsUser();
    try {
      createServerSupabase();
      seen.secretKeyClient = "allowed";
    } catch {
      seen.secretKeyClient = "refused";
    }
  });
  return { res, seen };
}

describe("requireAuth where a resolver chooses the mode per request", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    vi.clearAllMocks();
    for (const [name, value] of Object.entries({ ...ENV, DB_ACCESS_MODE: undefined })) {
      saved[name] = process.env[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    mocks.profile.mockResolvedValue({ data: { account_deletion_requested_at: null }, error: null });
    mocks.rpc.mockResolvedValue({
      data: [{ account_deletion_requested_at: null, mfa_on_login: false }],
      error: null,
    });
    mocks.syncProfileEmail.mockResolvedValue(null);
    mocks.createClient.mockImplementation((_url: string, key: string, options: ClientOptions) => ({
      kind: options?.accessToken ? "user" : key === ENV.SUPABASE_SECRET_KEY ? "service" : "verifier",
      auth: { getUser: mocks.getUser },
      from: query,
      rpc: mocks.rpc,
    }));
    setRequestAccessModeResolver(({ userId }) => (userId === "moved" ? "user" : "service"));
  });

  afterEach(() => {
    setRequestAccessModeResolver(null);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("gives a moved account its own client and refuses it the secret-key client", async () => {
    const { res, seen } = await request("moved");
    expect((res.locals.db as { kind: string }).kind).toBe("user");
    expect(mocks.rpc.mock.calls).toEqual([["auth_session_state"]]);
    expect(mocks.syncProfileEmail).not.toHaveBeenCalled();
    expect(seen).toEqual({ actsAsUser: true, secretKeyClient: "refused" });
  });

  it("leaves every other account on the secret-key path, as before", async () => {
    const { res, seen } = await request("someone-else");
    expect(res.locals.db).toBeUndefined();
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.syncProfileEmail).toHaveBeenCalledTimes(1);
    expect(seen).toEqual({ actsAsUser: false, secretKeyClient: "allowed" });
  });

  it("answers 500 and runs nothing when an account is moved on a deployment the mode is not for", async () => {
    // The direct driver: startup checks DB_ACCESS_MODE, not what a resolver says later.
    process.env.MIKE_DATABASE_URL = "postgres://mike_app:password@db.example.test:5432/mike";
    try {
      const { res, seen } = await request("moved");
      expect(res.status).toHaveBeenCalledWith(500);
      expect(seen).toEqual({});
      expect(mocks.rpc).not.toHaveBeenCalled();
    } finally {
      delete process.env.MIKE_DATABASE_URL;
    }
  });

  it("answers 500 and runs nothing when the mode cannot be decided", async () => {
    setRequestAccessModeResolver(() => {
      throw new Error("the rollout setting could not be read");
    });
    const { res, seen } = await request("moved");
    expect(res.status).toHaveBeenCalledWith(500);
    expect(seen).toEqual({});
  });
});
