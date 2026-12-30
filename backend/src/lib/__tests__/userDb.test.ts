import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn((..._args: unknown[]) => ({ kind: "client" })),
  createServerSupabase: vi.fn(() => ({ kind: "admin" })),
}));
vi.mock("@supabase/supabase-js", () => ({ createClient: mocks.createClient }));
vi.mock("../supabase", () => ({ createServerSupabase: mocks.createServerSupabase }));

import { createUserSupabase, requestDb } from "../userDb";

const names = ["DB_ACCESS_MODE", "SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY", "SUPABASE_ANON_KEY", "SUPABASE_GATE_SECRET"];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  vi.clearAllMocks();
  for (const name of names) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  process.env.SUPABASE_URL = "https://project.supabase.co";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable-key";
  process.env.SUPABASE_GATE_SECRET = "g".repeat(64);
});

afterEach(() => {
  for (const name of names) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

describe("createUserSupabase", () => {
  it("builds a client from the publishable key, the user's token and the gate header", async () => {
    createUserSupabase("token-a");
    const [url, key, options] = mocks.createClient.mock.calls[0] as [
      string,
      string,
      { accessToken: () => Promise<string>; global: { headers: Record<string, string> } },
    ];
    expect(url).toBe("https://project.supabase.co");
    expect(key).toBe("publishable-key");
    expect(await options.accessToken()).toBe("token-a");
    expect(options.global.headers).toEqual({ "x-mike-backend": "g".repeat(64) });
  });

  it("never shares a client between tokens", () => {
    createUserSupabase("token-a");
    createUserSupabase("token-b");
    expect(mocks.createClient).toHaveBeenCalledTimes(2);
  });

  it("refuses an empty token and a missing gate secret", () => {
    expect(() => createUserSupabase("")).toThrow(/access token/);
    delete process.env.SUPABASE_GATE_SECRET;
    expect(() => createUserSupabase("token-a")).toThrow(/SUPABASE_GATE_SECRET/);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });
});

describe("requestDb", () => {
  it("returns the request's own client when requireAuth attached one", () => {
    const db = { kind: "user" };
    expect(requestDb({ locals: { db } })).toBe(db);
    expect(mocks.createServerSupabase).not.toHaveBeenCalled();
  });

  it("uses the secret-key client in service mode, as before", () => {
    expect(requestDb({ locals: {} })).toEqual({ kind: "admin" });
  });

  it("in user mode refuses to fall back to the secret key", () => {
    process.env.DB_ACCESS_MODE = "user";
    expect(() => requestDb({ locals: {} })).toThrow(/not behind requireAuth/);
    expect(mocks.createServerSupabase).not.toHaveBeenCalled();
  });
});
