import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { refreshDueInMs, tokenLastingForRuns } from "../runAccessToken";

const HOUR = 60 * 60_000;
const NOW = 1_800_000_000_000;

function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "ES256", typ: "JWT" })}.${part(claims)}.sig`;
}

/** A token for `sub` issued `ageMs` ago that lasts `lifetimeMs`. */
function token(lifetimeMs: number, ageMs: number, sub = "u1"): string {
  const iat = (NOW - ageMs) / 1000;
  return jwt({ sub, iat, exp: iat + lifetimeMs / 1000 });
}

function client(answer: { data: unknown; error: unknown } | Error) {
  const refreshSession = vi.fn(async () => {
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return { client: { auth: { refreshSession } } as unknown as SupabaseClient, refreshSession };
}

describe("refreshDueInMs", () => {
  it("keeps the run lifetime left on a token that lasts longer than a run", () => {
    // 12 h token, 4 h runs: due once 8 h have passed.
    expect(refreshDueInMs(token(12 * HOUR, 0), 4 * HOUR, NOW)).toBe(8 * HOUR);
    expect(refreshDueInMs(token(12 * HOUR, 9 * HOUR), 4 * HOUR, NOW)).toBe(-HOUR);
  });

  it("keeps half the lifetime when the token is shorter than a run, so it is not refreshed on every request", () => {
    expect(refreshDueInMs(token(HOUR, 0), 4 * HOUR, NOW)).toBe(HOUR / 2);
  });

  it("is null for a token it cannot read", () => {
    expect(refreshDueInMs("not-a-token", 4 * HOUR, NOW)).toBeNull();
    expect(refreshDueInMs(jwt({ sub: "u1" }), 4 * HOUR, NOW)).toBeNull();
  });
});

describe("tokenLastingForRuns", () => {
  it("leaves a token with enough time left alone", async () => {
    const current = token(12 * HOUR, HOUR);
    const { client: c, refreshSession } = client({ data: { session: null }, error: null });
    expect(await tokenLastingForRuns(c, current, "u1", 4 * HOUR, NOW)).toBe(current);
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it("refreshes a token with too little left and answers the new one", async () => {
    const next = token(12 * HOUR, 0);
    const { client: c, refreshSession } = client({
      data: { session: { access_token: next, user: { id: "u1" } } },
      error: null,
    });
    expect(await tokenLastingForRuns(c, token(12 * HOUR, 10 * HOUR), "u1", 4 * HOUR, NOW)).toBe(next);
    expect(refreshSession).toHaveBeenCalledTimes(1);
  });

  it("keeps the current token when the refresh fails, is refused or belongs to someone else", async () => {
    const current = token(12 * HOUR, 10 * HOUR);
    for (const answer of [
      new Error("network"),
      { data: { session: null }, error: { message: "refresh_token_already_used" } },
      { data: { session: { access_token: token(12 * HOUR, 0, "u2"), user: { id: "u2" } } }, error: null },
    ]) {
      expect(await tokenLastingForRuns(client(answer).client, current, "u1", 4 * HOUR, NOW)).toBe(current);
    }
  });
});
