import { afterEach, describe, expect, it, vi } from "vitest";
import { diagnosticErrorTags } from "../../lib/observability/sentryPrivacy";

const mocks = vi.hoisted(() => ({
  syncWorkflowCatalogOrKeepExisting: vi.fn(),
  reportError: vi.fn(),
  flushSentry: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../instrument", () => ({}));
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
vi.mock("../../lib/workflowCatalogSync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/workflowCatalogSync.js")>()),
  syncWorkflowCatalogOrKeepExisting: mocks.syncWorkflowCatalogOrKeepExisting,
}));

type SyncLibrary = typeof import("../../lib/workflowCatalogSync.js");

async function runJob(failure: (library: SyncLibrary) => unknown) {
  // A fresh module graph runs the job again; its error class comes from the
  // same graph so `instanceof` in the job sees it.
  vi.resetModules();
  const library = await import("../../lib/workflowCatalogSync.js");
  mocks.syncWorkflowCatalogOrKeepExisting.mockRejectedValue(failure(library));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const code = await new Promise<number | undefined>((resolve) => {
    vi.spyOn(process, "exit").mockImplementation(((value?: number) => {
      resolve(value);
    }) as never);
    void import("../syncWorkflows.js");
  });
  return { code, warn, error };
}

describe("workflow sync job", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    mocks.reportError.mockClear();
    mocks.flushSentry.mockClear();
  });

  function restrictedStorage(library: SyncLibrary) {
    return new library.WorkflowAssetStorageRestrictedError(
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
        tags: { component: "workflow-sync" },
        level: "warning",
      });
      expect(reported).toMatchObject({ kind: "workflows.sync_failed" });
      expect(diagnosticErrorTags(reported)).toMatchObject({
        error_kind: "workflows.sync_failed",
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
      expect.objectContaining({ kind: "workflows.sync_failed", cause }),
      { tags: { component: "workflow-sync" }, level: "fatal" },
    );
  });
});
