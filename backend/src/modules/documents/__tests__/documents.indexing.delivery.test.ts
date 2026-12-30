import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";

const { enqueueAppJobDelivery, waitForRedisProducer, reportError, sleep } = vi.hoisted(() => ({
  sleep: vi.fn(async (..._args: unknown[]) => {}),
  enqueueAppJobDelivery: vi.fn(),
  waitForRedisProducer: vi.fn(),
  reportError: vi.fn(),
}));
vi.mock("node:timers/promises", () => ({ setTimeout: sleep }));
vi.mock("../../../lib/queue/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/queue/connection")>()),
  waitForRedisProducer,
}));
vi.mock("../../../lib/observability/sentry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/observability/sentry")>()),
  reportError,
}));
vi.mock("../../../lib/queue/appJobsQueue", () => ({ enqueueAppJobDelivery }));

import { createDocumentVersion, createDocumentVersions, updateDocumentVersion } from "../documents.lifecycle";

const version = { document_id: "doc", storage_path: "key", source: "user_upload", filename: "Lease.pdf" };
const job = (id: string, versionId = "v1", created_at = "2026-12-28T10:00:00Z") =>
  ({ id, payload: { versionId }, created_at });
const created = { rpc: "create_document_version", data: { id: "v1" } };

beforeEach(() => {
  vi.stubEnv("QUEUE_DRIVER", "redis");
  vi.spyOn(console, "error").mockImplementation(() => {});
  enqueueAppJobDelivery.mockReset().mockResolvedValue(undefined);
  waitForRedisProducer.mockReset().mockResolvedValue(true);
  reportError.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("delivery of the text jobs the database queues", () => {
  it("delivers a new version's job, after the two seconds the database holds it", async () => {
    const fake = scriptedDb([created, { table: "db_jobs", data: [job("job-1")] }]);
    await createDocumentVersion(fake.db, version);
    await vi.waitFor(() => expect(enqueueAppJobDelivery).toHaveBeenCalledTimes(1));
    expect(fake.calls[1].filters).toEqual(
      expect.arrayContaining([
        ["eq", "kind", "document.extract_text"],
        ["eq", "status", "pending"],
        ["eq", "attempts", 0],
        ["in", "payload->>versionId", ["v1"]],
      ]),
    );
    expect(sleep.mock.calls[0]![0]).toBe(2_250);
    expect(enqueueAppJobDelivery).toHaveBeenCalledWith("job-1", { kind: "document.extract_text" });
    fake.done();
  });

  it("delivers every job of versions created together", async () => {
    const fake = scriptedDb([
      { rpc: "create_document_versions", data: [{ id: "v1" }, { id: "v2" }] },
      { table: "db_jobs", data: [job("job-1"), job("job-2", "v2")] },
    ]);
    await createDocumentVersions(fake.db, [version, version]);
    await vi.waitFor(() =>
      expect(enqueueAppJobDelivery.mock.calls.map(([id]) => id)).toEqual(["job-1", "job-2"]));
    fake.done();
  });

  it("delivers only the newest of the jobs that edits of a version have queued", async () => {
    const fake = scriptedDb([created, { table: "db_jobs", data: [
      job("old"), job("new", "v1", "2026-12-28T10:00:09Z"), job("older", "v1", "2026-12-28T09:00:00Z"),
    ] }]);
    await createDocumentVersion(fake.db, version);
    await vi.waitFor(() => expect(enqueueAppJobDelivery).toHaveBeenCalled());
    expect(enqueueAppJobDelivery.mock.calls.map(([id]) => id)).toEqual(["new"]);
  });

  it("delivers when a version's file is replaced, and asks nothing for a rename", async () => {
    const replaced = scriptedDb([
      { rpc: "update_document_version_file", data: { id: "v1" } },
      // The replaced file's cleanup is looked up first (documents.cleanupJobs.ts).
      { rpc: "pending_document_cleanup_job_ids", data: [] },
      { table: "db_jobs", data: [job("job-1")] },
    ]);
    await updateDocumentVersion(replaced.db, "doc", "v1", { content_sha256: "new" });
    await vi.waitFor(() => expect(enqueueAppJobDelivery).toHaveBeenCalledTimes(1));
    replaced.done();

    const renamed = scriptedDb([
      { rpc: "update_document_version_file", data: { id: "v1" } },
      { rpc: "pending_document_cleanup_job_ids", data: [] },
    ]);
    await updateDocumentVersion(renamed.db, "doc", "v1", { filename: "Lease 2.pdf" });
    expect(enqueueAppJobDelivery).toHaveBeenCalledTimes(1);
    renamed.done();
  });

  it("asks the database nothing without Redis, whose poller finds the job in seconds", async () => {
    vi.stubEnv("QUEUE_DRIVER", "postgres");
    const fake = scriptedDb([created]);
    await createDocumentVersion(fake.db, version);
    expect(enqueueAppJobDelivery).not.toHaveBeenCalled();
    fake.done();
  });

  it("does not hold up the write for a Redis that never answers", async () => {
    enqueueAppJobDelivery.mockReturnValue(new Promise(() => {}));
    const fake = scriptedDb([created, { table: "db_jobs", data: [job("job-1")] }]);
    expect(await createDocumentVersion(fake.db, version)).toEqual({ data: { id: "v1" }, error: null });
    await vi.waitFor(() => expect(enqueueAppJobDelivery).toHaveBeenCalledTimes(1));
  });

  it("holds nothing back for a Redis that is away: one wait, no job looked up", async () => {
    let connected = (_ready: boolean) => {};
    waitForRedisProducer.mockReturnValue(new Promise((resolve) => (connected = resolve)));
    const fake = scriptedDb([created, created, created]);
    for (let i = 0; i < 3; i++) await createDocumentVersion(fake.db, version);
    connected(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(waitForRedisProducer).toHaveBeenCalledTimes(1);
    expect(enqueueAppJobDelivery).not.toHaveBeenCalled();
    fake.done();
  });

  it.each([
    ["the delivery fails", { data: [job("job-1")] }],
    ["the job cannot be looked up", { error: { code: "57014", message: "timeout" } }],
  ])("reports it, and leaves the job to the poller, when %s", async (_what, lookup) => {
    enqueueAppJobDelivery.mockRejectedValue(new Error("Connection is closed."));
    const fake = scriptedDb([created, { table: "db_jobs", ...lookup }]);
    expect(await createDocumentVersion(fake.db, version)).toEqual({ data: { id: "v1" }, error: null });
    await vi.waitFor(() => expect(reportError).toHaveBeenCalledTimes(1));
    const [error, context] = reportError.mock.calls[0];
    expect(error).toMatchObject({ kind: "queue.enqueue_failed", cause: expect.anything() });
    expect(context).toMatchObject({ level: "warning", tags: { job_kind: "document.extract_text" } });
  });

  it("keeps the version when reading it inline fails, for a deployment without workers", async () => {
    vi.stubEnv("DB_JOBS_ENABLED", "false");
    const fake = scriptedDb([created, { table: "db_jobs", error: { code: "57014", message: "sensitive detail" } }]);
    expect(await createDocumentVersion(fake.db, version)).toEqual({ data: { id: "v1" }, error: null });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("sensitive detail");
    fake.done();
  });
});
