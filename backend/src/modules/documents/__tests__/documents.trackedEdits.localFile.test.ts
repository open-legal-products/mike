import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";

// The desktop app: a proposal made of the person's file records what the
// file said, so accepting it later can tell a file changed in another
// program. A proposal that cannot record that is not made.

const order = vi.hoisted(() => [] as string[]);
const storage = vi.hoisted(() => ({
  downloadFile: vi.fn(async () => new TextEncoder().encode("what the file says").buffer),
  uploadFile: vi.fn(async () => void order.push("proposal written")),
  deleteFileBestEffort: vi.fn(),
  createDownloadUrl: async () => "https://example.test/download",
}));
const lifecycle = vi.hoisted(() => ({
  createDocumentVersion: vi.fn(async () => {
    order.push("version created");
    return { data: { id: "proposal", version_number: 2 }, error: null };
  }),
  activateDocumentVersion: vi.fn(async () => ({ activated: true, error: null })),
  updateDocumentVersion: vi.fn(),
}));
const local = vi.hoisted(() => ({
  noteProposalBase: vi.fn(),
  withLocalDocumentLock: vi.fn(async (_id: string, work: () => Promise<unknown>) => work()),
}));
const sentry = vi.hoisted(() => ({ reportError: vi.fn() }));

vi.mock("../../../lib/storage", () => storage);
vi.mock("../../../lib/access", () => ({
  ensureDocAccess: async () => ({ ok: true, projectRole: "owner" }),
  can: () => true,
}));
vi.mock("../../../lib/docxEditEngine", () => ({
  applyDocxEdits: async () => ({
    bytes: Buffer.from("with one change"),
    changes: [{ id: "c1", del_w_id: "d1", ins_w_id: "i1", deleted_text: "a", inserted_text: "b", wIds: ["d1", "i1"], op: "replace" }],
    errors: [],
    replay: null,
  }),
}));
vi.mock("../../../lib/documentVersions", async (original) => ({
  ...(await original<object>()),
  loadActiveVersion: async () => ({ id: "file-version", storage_path: "documents/u/d/source.docx", filename: "Lease.docx" }),
}));
vi.mock("../../../lib/observability/sentry", () => sentry);
vi.mock("../documents.lifecycle", () => lifecycle);
vi.mock("../documents.localFile", () => local);

import { applyTrackedEditsToDocument } from "../documents.trackedEdits";

const EDIT = { find: "a", replace: "b", context_before: "", context_after: "", reason: "Replace a" };
const READS = [
  { table: "documents", data: { id: "doc-1", user_id: "user-1", project_id: null, org_id: null, skill_id: null } },
  { table: "user_profiles", data: { display_name: "A", email: "a@example.test" } },
];
const propose = (db: Parameters<typeof applyTrackedEditsToDocument>[0]["db"]) =>
  applyTrackedEditsToDocument({ documentId: "doc-1", userId: "user-1", edits: [EDIT], db });

afterEach(() => {
  vi.clearAllMocks();
  order.length = 0;
});

describe("a proposal made of a document that is a file", () => {
  it("is not made when what the file said cannot be recorded", async () => {
    local.noteProposalBase.mockRejectedValue(new Error("local file: recording what the file said failed"));
    const fake = scriptedDb(READS);

    expect(await propose(fake.db)).toEqual({ ok: false, error: "Failed to record document version." });

    // Nothing was written: no object, no version, no edits to accept.
    expect(storage.uploadFile).not.toHaveBeenCalled();
    expect(lifecycle.createDocumentVersion).not.toHaveBeenCalled();
    expect(sentry.reportError).toHaveBeenCalledOnce();
    fake.done();
  });

  it("records what the file said before anything of the proposal is written", async () => {
    local.noteProposalBase.mockImplementation(async () => void order.push("base recorded"));
    const fake = scriptedDb([
      ...READS,
      { table: "document_versions", data: { filename: "Lease.docx" } },
      { table: "document_edits", op: "insert", data: [{ id: "e1", change_id: "c1" }] },
    ]);

    await propose(fake.db);

    expect(order.slice(0, 2)).toEqual(["base recorded", "proposal written"]);
    expect(local.noteProposalBase).toHaveBeenCalledExactlyOnceWith(fake.db, "doc-1", {
      storagePath: "documents/u/d/source.docx",
      sha256: createHash("sha256").update("what the file says").digest("hex"),
    });
    // One at a time for the document, so a proposal is never made while
    // another is being decided or closed.
    expect(local.withLocalDocumentLock).toHaveBeenCalledWith("doc-1", expect.any(Function));
  });
});
