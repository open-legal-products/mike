import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnosticErrorTags } from "../../lib/observability/sentryPrivacy";

const mocks = vi.hoisted(() => ({
  syncSkillCatalogOrKeepExisting: vi.fn(),
  reportError: vi.fn(),
  flushSentry: vi.fn().mockResolvedValue(undefined),
  // The real one keeps a marker file between boots; the job only has to call it.
  failBoot: vi.fn(async () => {
    process.exit(1);
  }),
}));

vi.mock("../../instrument", () => ({}));
vi.mock("../../lib/processLifecycle", () => ({ failBoot: mocks.failBoot }));
vi.mock("../../lib/supabase", () => ({ createServerSupabase: () => ({}) }));
vi.mock("../../lib/observability/sentry", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../lib/observability/sentry.js")>();
  return {
    flushSentry: mocks.flushSentry,
    reportError: mocks.reportError,
    setOperation: vi.fn(),
    // The real decision over the stubbed environment, as a compiled install.
    reportsToMikeAsCommunity: () =>
      actual.reportsToMikeAsCommunity(process.env, false),
  };
});
vi.mock("../../lib/skillCatalogSync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/skillCatalogSync.js")>()),
  syncSkillCatalogOrKeepExisting: mocks.syncSkillCatalogOrKeepExisting,
}));

type SyncLibrary = typeof import("../../lib/skillCatalogSync.js");

async function runJob(failure: (library: SyncLibrary) => unknown) {
  // A fresh module graph runs the job again; its error class comes from the
  // same graph so `instanceof` in the job sees it.
  vi.resetModules();
  const library = await import("../../lib/skillCatalogSync.js");
  mocks.syncSkillCatalogOrKeepExisting.mockRejectedValue(failure(library));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const code = await new Promise<number | undefined>((resolve) => {
    vi.spyOn(process, "exit").mockImplementation(((value?: number) => {
      resolve(value);
    }) as never);
    void import("../syncSkills.js");
  });
  return { code, warn, error };
}

describe("skill sync job", () => {
  beforeEach(() => {
    vi.stubEnv("SUPABASE_SECRET_KEY", "service-role-key");
  });

  it("stops before syncing when its own secret is missing, and names it", async () => {
    vi.stubEnv("SUPABASE_SECRET_KEY", "");
    const { code } = await runJob(() => new Error("never reached"));

    expect(code).toBe(1);
    expect(mocks.syncSkillCatalogOrKeepExisting).not.toHaveBeenCalled();
    expect(mocks.failBoot).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "configuration_invalid",
        configurationFields: ["SUPABASE_SECRET_KEY"],
      }),
      "role-secrets",
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    mocks.reportError.mockClear();
    mocks.flushSentry.mockClear();
    mocks.failBoot.mockClear();
    mocks.syncSkillCatalogOrKeepExisting.mockReset();
  });

  function restrictedStorage(library: SyncLibrary) {
    return new library.SkillAssetStorageRestrictedError(
      Object.assign(new Error("restricted"), { status: 402 }),
    );
  }

  function sentryEnv(env: Record<string, string>) {
    for (const name of [
      "SENTRY_DISABLED",
      "MIKE_BUILD_SENTRY_DISABLED",
      "SENTRY_DSN",
      "MIKE_BUILD_SENTRY_DSN",
      "SENTRY_INSTALL",
    ]) {
      vi.stubEnv(name, env[name] ?? "");
    }
  }

  it("tells a community install on the Mike DSN about restricted storage and reports nothing", async () => {
    sentryEnv({});
    const { code, warn, error } = await runJob(restrictedStorage);
    expect(code).toBe(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("HTTP 402"));
    // console.error is bridged to Sentry, so it must stay unused here.
    expect(error).not.toHaveBeenCalled();
    expect(mocks.reportError).not.toHaveBeenCalled();
    expect(mocks.flushSentry).toHaveBeenCalled();
  });

  it.each([
    ["the official deployment", { SENTRY_INSTALL: "official" }],
    ["an install with its own Sentry", { SENTRY_DSN: "https://own@sentry.invalid/1" }],
  ])(
    "tells %s about restricted storage and reports one warning",
    async (_label, env) => {
      sentryEnv(env);
      const { code, warn, error } = await runJob(restrictedStorage);
      expect(code).toBe(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("HTTP 402"));
      expect(error).not.toHaveBeenCalled();
      expect(mocks.reportError).toHaveBeenCalledTimes(1);
      const [reported, context] = mocks.reportError.mock.calls[0];
      expect(context).toEqual({
        tags: { component: "skill-sync" },
        level: "warning",
      });
      expect(reported).toMatchObject({ kind: "skills.sync_failed" });
      expect(diagnosticErrorTags(reported)).toMatchObject({
        error_kind: "skills.sync_failed",
        dependency_status: 402,
      });
      expect(mocks.flushSentry).toHaveBeenCalled();
    },
  );

  it("still reports every other sync failure as fatal", async () => {
    const cause = Object.assign(new Error("unavailable"), { status: 503 });
    const { code } = await runJob(() => cause);
    expect(code).toBe(1);
    expect(mocks.reportError).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "skills.sync_failed", cause }),
      { tags: { component: "skill-sync" }, level: "fatal" },
    );
  });
});
