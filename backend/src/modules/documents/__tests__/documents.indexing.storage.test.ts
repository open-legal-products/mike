import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";
import type { DbJob } from "../../../lib/dbq/types";

// The real storage facade and the real Supabase adapter; only HTTP is stubbed.
vi.hoisted(() => {
  process.env.STORAGE_DRIVER = "supabase";
  process.env.SUPABASE_URL = "https://project.supabase.test";
  process.env.SUPABASE_SECRET_KEY = "service-role-key";
});

const sentry = vi.hoisted(() => ({ reportError: vi.fn(), setDiagnosticTags: vi.fn() }));
vi.mock("../../../lib/observability/sentry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/observability/sentry")>();
  sentry.reportError.mockImplementation(actual.reportError);
  return { ...actual, reportError: sentry.reportError, setDiagnosticTags: sentry.setDiagnosticTags };
});

import { processClaimedJob } from "../../../lib/dbq/runner";
import { diagnosticErrorTags } from "../../../lib/observability/sentryPrivacy";
import { handleDocumentExtractText, markDocumentTextFailed, processDocumentTextInline } from "../documents.indexing";

const job = { id: "job", kind: "document.extract_text", payload: { versionId: "v1", revision: "r1" }, status: "running", attempts: 1, max_attempts: 3, run_at: "", claimed_at: null, finished_at: null, last_error: null, dedupe_key: null, result: null, created_at: "" } satisfies DbJob;
const version = { id: "v1", storage_path: "documents/u1/d1/source.pdf", file_type: "pdf", text_revision: "r1", size_bytes: 1000 };

let respond: () => Response;
let respondsMissing = false;
const fetchMock = vi.fn(async () => respond());

beforeEach(() => {
  sentry.reportError.mockClear();
  sentry.setDiagnosticTags.mockClear();
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  delete process.env.STORAGE_DRIVER;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SECRET_KEY;
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const html = (status: number) =>
  new Response("<html><head><title>404 Not Found</title></head><body><center><h1>404 Not Found</h1></center><hr><center>nginx</center></body></html>", {
    status,
    headers: { "content-type": "text/html" },
  });

const diagnosticTags = () => Object.assign({}, ...sentry.setDiagnosticTags.mock.calls.map(([tags]) => tags));

async function runJob() {
  const fake = scriptedDb([
    { table: "document_versions", data: version },
    { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
    // The handler's own failure record (only on a confirmed missing object).
    ...(respondsMissing ? [{ table: "document_version_texts", op: "update", data: [{ version_id: "v1" }] }] : []),
    { table: "db_jobs", op: "update" },
    ...(respondsMissing ? [{ table: "document_version_texts", op: "update" }] : []),
  ]);
  await processClaimedJob(fake.db, { "document.extract_text": handleDocumentExtractText }, job, { "document.extract_text": markDocumentTextFailed });
  fake.done();
  return fake.calls;
}

describe("document text extraction through the Supabase storage adapter", () => {
  it.each([
    ["a gateway's HTML 404", () => html(404), "ambiguous_404"],
    ["a bare 404 with an empty body", () => new Response(null, { status: 404 }), "ambiguous_404"],
    ["a 404 from a proxy that answers JSON about its route", () => json(404, { message: "no Route matched with those values" }), "ambiguous_404"],
    ["a 502 from the gateway", () => html(502), "other"],
  ])("keeps %s retryable with the normal backoff", async (_label, response, failure) => {
    respondsMissing = false;
    respond = response;
    const calls = await runJob();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(calls[2]!.payload).toMatchObject({ status: "pending" });
    expect(calls[2]!.payload).not.toMatchObject({ status: "failed" });
    expect(calls.some((call) => (call.payload as { error_code?: string } | undefined)?.error_code === "source_unavailable")).toBe(false);
    expect(diagnosticTags()).toMatchObject({ storage_failure: failure, storage_backend: "supabase" });
    expect(sentry.reportError).toHaveBeenCalledOnce();
    expect(sentry.reportError.mock.calls[0]![1]).toMatchObject({ level: "warning", tags: { job_kind: "document.extract_text", terminal: false } });
  });

  it.each([
    ["the current server's NoSuchKey answer (HTTP 404)", () => json(404, { statusCode: "404", code: "NoSuchKey", error: "not_found", message: "Object not found" })],
    ["the legacy answer (HTTP 400, statusCode 404, Object not found)", () => json(400, { statusCode: "404", error: "not_found", message: "Object not found" })],
  ])("fails once on %s", async (_label, response) => {
    respondsMissing = true;
    respond = response;
    const calls = await runJob();
    expect(calls[2]!.payload).toMatchObject({ status: "failed", error_code: "source_unavailable" });
    expect(calls[3]!.payload).toMatchObject({ status: "failed", last_error: "document_text_source_unavailable" });
    expect(diagnosticTags()).toMatchObject({ storage_failure: "not_found", storage_backend: "supabase" });
    expect(sentry.reportError).toHaveBeenCalledOnce();
    const [reported, context] = sentry.reportError.mock.calls[0]!;
    expect(diagnosticErrorTags(reported)).toMatchObject({ error_kind: "extraction.source_unavailable" });
    expect(context).toMatchObject({ level: "warning", tags: { job_kind: "document.extract_text", terminal: true } });
  });

  it("keeps a missing bucket a retryable failure, tagged as such", async () => {
    respondsMissing = false;
    respond = () => json(404, { statusCode: "404", code: "NoSuchBucket", error: "Bucket not found", message: "Bucket not found" });
    const calls = await runJob();
    expect(calls[2]!.payload).toMatchObject({ status: "pending" });
    expect(diagnosticTags()).toMatchObject({ storage_failure: "bucket_not_found" });
  });

  it("reports the inline path's missing source with the job path's level and tags", async () => {
    vi.stubEnv("DB_JOBS_ENABLED", "false");
    respond = () => json(404, { statusCode: "404", code: "NoSuchKey", error: "not_found", message: "Object not found" });
    const fake = scriptedDb([
      { table: "db_jobs", data: [{ ...job, status: "pending", attempts: 0 }] },
      { table: "document_versions", data: version },
      { table: "document_version_texts", op: "update", data: { version_id: "v1" } },
      { table: "document_version_texts", op: "update", data: [{ version_id: "v1" }] },
      { table: "document_version_texts", op: "update" },
      { table: "db_jobs", op: "update" },
    ]);
    await processDocumentTextInline(fake.db, ["v1"]);
    fake.done();
    expect(fake.calls[3]!.payload).toMatchObject({ status: "failed", error_code: "source_unavailable" });
    expect(diagnosticTags()).toMatchObject({ storage_failure: "not_found", storage_backend: "supabase" });
    expect(sentry.reportError).toHaveBeenCalledOnce();
    const [reported, context] = sentry.reportError.mock.calls[0]!;
    expect(diagnosticErrorTags(reported)).toMatchObject({ error_kind: "extraction.source_unavailable" });
    expect(context).toMatchObject({ level: "warning", tags: { component: "dbq", job_kind: "document.extract_text", terminal: true } });
    expect(JSON.stringify(context)).not.toMatch(/documents\/u1|source\.pdf/);
  });
});
