import type { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { currentRequestContext } from "../lib/requestContext";

// requireAuth carries the signed-in user's token through the rest of the
// request, so storage calls can reach the storage broker as that user.
vi.mock("../lib/userLookup", () => ({ syncProfileEmail: async () => null }));
vi.mock("../lib/auth/request", () => ({
  createRequestAuth: () => ({
    verifyToken: async (token: string) => ({
      user: { id: `user-of-${token}`, email: null, email_confirmed_at: null },
      error: null,
    }),
    assuranceLevel: async () => ({ data: { currentLevel: "aal1" }, error: null }),
  }),
}));
vi.mock("../lib/supabase", () => ({
  createServerSupabase: () => ({
    from: () => {
      const builder = {
        select: () => builder,
        eq: () => builder,
        maybeSingle: async () => ({ data: null, error: null }),
      };
      return builder;
    },
  }),
}));
import { requireAuth } from "./auth";

async function contextSeenBy(token: string): Promise<string | undefined> {
  const req = {
    headers: { authorization: `Bearer ${token}` },
    method: "GET",
    originalUrl: "/probe",
    get: () => undefined,
  } as unknown as Request;
  const res = {
    locals: {} as Record<string, unknown>,
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  let seen: Promise<string | undefined> = Promise.resolve(undefined);
  const next = (() => {
    // What a handler sees after awaiting something of its own.
    seen = new Promise((resolve) =>
      setTimeout(() => resolve(currentRequestContext()?.accessToken), 5),
    );
  }) as NextFunction;
  await requireAuth(req as never, res as unknown as Response, next);
  return seen;
}

describe("requireAuth request context", () => {
  it("gives each request its own token, across awaits", async () => {
    const [a, b] = await Promise.all([contextSeenBy("alpha"), contextSeenBy("beta")]);
    expect(a).toBe("alpha");
    expect(b).toBe("beta");
    expect(currentRequestContext()).toBeUndefined();
  });
});
