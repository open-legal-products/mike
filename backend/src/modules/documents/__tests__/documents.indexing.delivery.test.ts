import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";

const enqueueAppJobDelivery = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/queue/appJobsQueue", () => ({ enqueueAppJobDelivery }));

import { createDocumentVersion, createDocumentVersions, updateDocumentVersion } from "../documents.lifecycle";

const version = { document_id: "doc", storage_path: "key", source: "user_upload", filename: "Lease.pdf" };
const created = { rpc: "create_document_version", data: { id: "v1" } };

beforeEach(() => {
  vi.stubEnv("QUEUE_DRIVER", "redis");
  vi.spyOn(console, "error").mockImplementation(() => {});
  enqueueAppJobDelivery.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("delivery of the text jobs the database queues", () => {
  it("delivers a new version's job, after the two seconds the database holds it", async () => {
    const fake = scriptedDb([created, { table: "db_jobs", data: [{ id: "job-1" }] }]);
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
    expect(enqueueAppJobDelivery).toHaveBeenCalledWith("job-1", { delayMs: 2_250, kind: "document.extract_text" });
    fake.done();
  });

  it("delivers every job of versions created together", async () => {
    const fake = scriptedDb([
      { rpc: "create_document_versions", data: [{ id: "v1" }, { id: "v2" }] },
      { table: "db_jobs", data: [{ id: "job-1" }, { id: "job-2" }] },
    ]);
    await createDocumentVersions(fake.db, [version, version]);
    await vi.waitFor(() =>
      expect(enqueueAppJobDelivery.mock.calls.map(([id]) => id)).toEqual(["job-1", "job-2"]));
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
    await vi.waitFor(() => expect(enqueueAppJobDelivery).toHaveBeenCalledTimes(1));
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

  it("does not hold up the write for a Redis that never answers", async () => {
    enqueueAppJobDelivery.mockReturnValue(new Promise(() => {}));
    const fake = scriptedDb([created, { table: "db_jobs", data: [{ id: "job-1" }] }]);
    expect(await createDocumentVersion(fake.db, version)).toEqual({ data: { id: "v1" }, error: null });
    await vi.waitFor(() => expect(enqueueAppJobDelivery).toHaveBeenCalledTimes(1));
  });

  it.each([
    ["the delivery fails", { data: [{ id: "job-1" }] }],
    ["the job cannot be looked up", { error: { code: "57014", message: "timeout" } }],
  ])("logs it, and leaves the job to the poller, when %s", async (_what, lookup) => {
    enqueueAppJobDelivery.mockRejectedValue(new Error("Connection is closed."));
    const fake = scriptedDb([created, { table: "db_jobs", ...lookup }]);
    expect(await createDocumentVersion(fake.db, version)).toEqual({ data: { id: "v1" }, error: null });
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledTimes(1));
  });

  it("keeps the version when reading it inline fails, for a deployment without workers", async () => {
    vi.stubEnv("DB_JOBS_ENABLED", "false");
    const fake = scriptedDb([created, { table: "db_jobs", error: { code: "57014", message: "sensitive detail" } }]);
    expect(await createDocumentVersion(fake.db, version)).toEqual({ data: { id: "v1" }, error: null });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("sensitive detail");
    fake.done();
  });
});
