import { beforeEach, describe, expect, it, vi } from "vitest";
import { getApiKeyUsage, resolveUsageRange } from "../usage.service";

const { getOrgRoleOrThrow, isPersonalOrg } = vi.hoisted(() => ({
  getOrgRoleOrThrow: vi.fn(),
  isPersonalOrg: vi.fn(),
}));
vi.mock("../../../lib/access", () => ({
  getOrgRoleOrThrow: (...args: unknown[]) => getOrgRoleOrThrow(...args),
  isOrgAdmin: (role: string | null) => role === "owner" || role === "admin",
}));
vi.mock("../../../lib/personalOrgs", () => ({
  isPersonalOrg: (...args: unknown[]) => isPersonalOrg(...args),
}));


const ORG = "11111111-1111-4111-8111-111111111111";

type Filter = [string, string, unknown];

/** A fake client: usage rows filtered as PostgREST would, and profiles. */
function fakeDb(rows: Record<string, unknown>[], profiles: Record<string, unknown>[] = []) {
  const filters: Filter[][] = [];
  const db = {
    from(table: string) {
      const applied: Filter[] = [];
      filters.push(applied);
      const source = table === "api_key_usage_daily" ? rows : profiles;
      const matches = (row: Record<string, unknown>) =>
        applied.every(([op, column, value]) => {
          const actual = row[column] ?? null;
          if (op === "eq") return actual === value;
          if (op === "is") return actual === value;
          if (op === "gte") return String(actual) >= String(value);
          if (op === "lte") return String(actual) <= String(value);
          if (op === "gt") return Number(actual) > Number(value);
          if (op === "in") return (value as unknown[]).includes(actual);
          return true;
        });
      let limit = Infinity;
      const builder = {
        select: () => builder,
        eq: (c: string, v: unknown) => (applied.push(["eq", c, v]), builder),
        is: (c: string, v: unknown) => (applied.push(["is", c, v]), builder),
        gte: (c: string, v: unknown) => (applied.push(["gte", c, v]), builder),
        lte: (c: string, v: unknown) => (applied.push(["lte", c, v]), builder),
        gt: (c: string, v: unknown) => (applied.push(["gt", c, v]), builder),
        in: (c: string, v: unknown) => (applied.push(["in", c, v]), builder),
        order: () => builder,
        limit: (n: number) => ((limit = n), builder),
        then: (resolve: (value: unknown) => void) =>
          resolve({ data: source.filter(matches).slice(0, limit), error: null }),
      };
      return builder;
    },
  };
  return { db: db as never, filters };
}

const row = (over: Record<string, unknown>) => ({
  id: 1,
  user_id: "user-1",
  org_id: ORG,
  day: "2026-12-02",
  model: "claude-sonnet-5-5",
  provider: "claude",
  key_source: "org",
  surface: "chat",
  requests: 2,
  input_tokens: 1_000,
  output_tokens: 100,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  ...over,
});

const ROWS = [
  row({ id: 1 }),
  row({ id: 2, user_id: "user-2", day: "2026-12-03", surface: "tabular_extract", requests: 1 }),
  row({ id: 3, user_id: "user-2", model: "ollama/qwen3.6", provider: "ollama", key_source: "env" }),
  row({ id: 4, org_id: null, user_id: "user-1" }),
  row({ id: 5, day: "2026-11-30" }),
];
const query = { org_id: ORG, from: "2026-12-01", to: "2027-01-01" };

beforeEach(() => {
  getOrgRoleOrThrow.mockReset();
  isPersonalOrg.mockReset().mockResolvedValue(false);
});

describe("getApiKeyUsage", () => {
  it("shows an organization's owners and admins everyone's usage, by member", async () => {
    getOrgRoleOrThrow.mockResolvedValue("admin");
    const { db } = fakeDb(ROWS, [
      { user_id: "user-1", email: "ada@example.com", display_name: "Ada" },
    ]);

    const result = await getApiKeyUsage(db, { userId: "user-1", query });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const usage = result.data;
    expect(usage.own_only).toBe(false);
    expect(usage.totals).toMatchObject({ requests: 5, input_tokens: 3_000, output_tokens: 300 });
    // Two Sonnet rows at $2/M in and $10/M out; Ollama has no price.
    expect(usage.totals.cost_micros).toBe(2 * (2_000 + 1_000));
    // The total mixes the two, so its amount is marked as part of the whole;
    // a group that is all priced, or all unpriced, is not.
    expect(usage.totals.cost_partial).toBe(true);
    expect(usage.by_member.map((m) => m.cost_partial)).toEqual([true, false]);
    expect(usage.by_model.map((m) => m.cost_partial)).toEqual([false, false]);
    expect(usage.by_provider.map((p) => [p.label, p.cost_micros === null, p.cost_partial])).toEqual([
      ["Anthropic", false, false],
      ["Ollama", true, false],
    ]);
    expect(usage.by_day.map((d) => d.key)).toEqual(["2026-12-02", "2026-12-03"]);
    expect(usage.by_provider.map((p) => p.label)).toEqual(["Anthropic", "Ollama"]);
    expect(usage.by_model.find((m) => m.key === "ollama/qwen3.6")?.cost_micros).toBeNull();
    expect(usage.by_feature.map((f) => f.label)).toEqual(["Assistant", "Tabular review"]);
    expect(usage.by_key_source.map((k) => k.label)).toEqual(["Organization key", "Deployment key"]);
    expect(usage.by_member).toEqual([
      expect.objectContaining({ user_id: "user-2", label: "Former member", email: null, requests: 3 }),
      expect.objectContaining({ user_id: "user-1", label: "Ada", email: "ada@example.com", requests: 2 }),
    ]);
  });

  it("shows a plain member only their own usage in the organization", async () => {
    getOrgRoleOrThrow.mockResolvedValue("member");
    const { db } = fakeDb(ROWS);

    const result = await getApiKeyUsage(db, { userId: "user-2", query });

    expect(result.ok && result.data.own_only).toBe(true);
    if (!result.ok) return;
    expect(result.data.totals.requests).toBe(3);
    expect(result.data.by_member).toEqual([]);
  });

  it("says nothing about an organization the caller is not in", async () => {
    getOrgRoleOrThrow.mockResolvedValue(null);
    const { db, filters } = fakeDb(ROWS);

    const result = await getApiKeyUsage(db, { userId: "user-9", query });

    expect(result).toMatchObject({ ok: false, kind: "not_found" });
    expect(filters).toEqual([]);
  });

  it("shows the caller's own usage in Personal", async () => {
    const { db } = fakeDb(ROWS);

    const result = await getApiKeyUsage(db, {
      userId: "user-1",
      query: { from: "2026-12-01", to: "2027-01-01" },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.org_id).toBeNull();
    expect(result.data.totals.requests).toBe(2);
    expect(getOrgRoleOrThrow).not.toHaveBeenCalled();
  });

  it("refuses a malformed range", async () => {
    const { db } = fakeDb(ROWS);
    const result = await getApiKeyUsage(db, {
      userId: "user-1",
      query: { from: "2027-01-01", to: "2026-12-01" },
    });
    expect(result).toMatchObject({ ok: false, kind: "validation" });
  });
});

describe("resolveUsageRange", () => {
  const now = new Date("2026-12-09T15:30:00Z");

  it("defaults to the current calendar month, days to come included", () => {
    expect(resolveUsageRange({}, now)).toEqual({
      from: new Date("2026-12-01T00:00:00Z"),
      to: new Date("2027-01-01T00:00:00Z"),
    });
  });

  it("widens a range to the whole UTC days it touches", () => {
    expect(
      resolveUsageRange({ from: "2026-12-02T08:00:00Z", to: "2026-12-09T15:30:00Z" }, now),
    ).toEqual({
      from: new Date("2026-12-02T00:00:00Z"),
      to: new Date("2026-12-10T00:00:00Z"),
    });
  });

  it.each([
    [{ from: "2026-02-30" }],
    [{ from: "yesterday" }],
    [{ from: "2024-01-01", to: "2026-01-01" }],
  ])("refuses %j", (range) => {
    expect(resolveUsageRange(range, now)).toBeNull();
  });
});
