import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";

const { enqueueAppJobDelivery, reportError } = vi.hoisted(() => ({
  enqueueAppJobDelivery: vi.fn(),
  reportError: vi.fn(),
}));
vi.mock("../../../lib/queue/appJobsQueue", () => ({ enqueueAppJobDelivery }));
vi.mock("../../../lib/observability/sentry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/observability/sentry")>()),
  reportError,
}));

import { createDocumentVersion, createDocumentVersions, updateDocumentVersion } from "../documents.lifecycle";

const version = { document_id: "doc", storage_path: "key", source: "user_upload", filename: "Lease.pdf" };
const created = { rpc: "create_document_version", data: { id: "v1" } };

beforeEach(() => {
  vi.stubEnv("QUEUE_DRIVER", "redis");
  vi.spyOn(console, "error").mockImplementation(() => {});
  enqueueAppJobDelivery.mockReset().mockResolvedValue(undefined);
  reportError.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("delivery of the text jobs the database queues", () => {
  it("delivers a new version's job, after the two seconds the database holds it", async () => {
    const fake = scriptedDb([created, { table: "db_jobs", data: [{ id: "job-1" }] }]);
    await createDocumentVersion(fake.db, version);
    expect(fake.calls[1].filters).toEqual(
      expect.arrayContaining([
        ["eq", "kind", "document.extract_text"],
        ["eq", "status", "pending"],
        ["eq", "attempts", 0],
        ["in", "payload->>versionId", ["v1"]],
      ]),
    );
    expect(enqueueAppJobDelivery).toHaveBeenCalledExactlyOnceWith("job-1", { delayMs: 2_250 });
    fake.done();
  });

  it("delivers every job of versions created together", async () => {
    const fake = scriptedDb([
      { rpc: "create_document_versions", data: [{ id: "v1" }, { id: "v2" }] },
      { table: "db_jobs", data: [{ id: "job-1" }, { id: "job-2" }] },
    ]);
    await createDocumentVersions(fake.db, [version, version]);
    expect(enqueueAppJobDelivery.mock.calls.map(([id]) => id)).toEqual(["job-1", "job-2"]);
    fake.done();
  });

  it("delivers when a version's file is replaced, and asks nothing for a rename", async () => {
    const replaced = scriptedDb([
      { table: "document_versions", op: "update", data: { id: "v1" } },
      // The replaced file's cleanup is looked up first (documents.cleanupJobs.ts).
      { table: "db_jobs", data: [] },
      { table: "db_jobs", data: [{ id: "job-1" }] },
    ]);
    await updateDocumentVersion(replaced.db, "doc", "v1", { content_sha256: "new" });
    expect(enqueueAppJobDelivery).toHaveBeenCalledTimes(1);
    replaced.done();

    const renamed = scriptedDb([
      { table: "document_versions", op: "update", data: { id: "v1" } },
      { table: "db_jobs", data: [] },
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

  it("still reports the version created when the delivery fails", async () => {
    enqueueAppJobDelivery.mockRejectedValue(new Error("Connection is closed."));
    const fake = scriptedDb([created, { table: "db_jobs", data: [{ id: "job-1" }] }]);
    expect(await createDocumentVersion(fake.db, version)).toEqual({ data: { id: "v1" }, error: null });
    expect(reportError).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "queue.enqueue_failed" }),
      expect.objectContaining({ tags: expect.objectContaining({ job_kind: "document.extract_text" }) }),
    );
  });

  it("still reports the version created when its job cannot be looked up", async () => {
    const fake = scriptedDb([created, { table: "db_jobs", error: { code: "57014", message: "timeout" } }]);
    expect(await createDocumentVersion(fake.db, version)).toEqual({ data: { id: "v1" }, error: null });
    expect(enqueueAppJobDelivery).not.toHaveBeenCalled();
  });
});
