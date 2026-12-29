import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verifyDatabase: vi.fn(),
  backfillDocumentText: vi.fn(async () => 3),
  failBoot: vi.fn(async () => {}),
}));
vi.mock("../../instrument", () => ({}));
vi.mock("../../lib/db", () => ({ verifyDatabase: mocks.verifyDatabase }));
vi.mock("../../lib/supabase", () => ({ createServerSupabase: () => ({}) }));
vi.mock("../../lib/processLifecycle", () => ({ failBoot: mocks.failBoot }));
vi.mock("../../modules/documents/documents.service", () => ({ backfillDocumentText: mocks.backfillDocumentText }));

it("queues nothing over a connection the server and worker would refuse to start with", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const refusal = Object.assign(new Error("it is a superuser"), { code: "configuration_invalid" });
  mocks.verifyDatabase.mockRejectedValueOnce(refusal);
  await import("../backfillDocumentText.js");
  await vi.waitFor(() => expect(mocks.failBoot).toHaveBeenCalledWith(refusal, "database-role"));
  expect(mocks.backfillDocumentText).not.toHaveBeenCalled();

  vi.resetModules();
  await import("../backfillDocumentText.js");
  await vi.waitFor(() => expect(log).toHaveBeenCalledWith("Queued 3 document text extractions."));
  log.mockRestore();
});
