import { beforeEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../../../../__tests__/helpers/scriptedDb";
import type { Db } from "../../../../../lib/supabase";
const mocks = vi.hoisted(() => ({
  reportError: vi.fn(),
  active: vi.fn(),
  downloadFile: vi.fn(),
  uploadFile: vi.fn(),
  deleteFileBestEffort: vi.fn(),
  apply: vi.fn(),
  docAccess: vi.fn(),
}));
// Only the verdict is stubbed; `can` stays real so the role policy under test
// is the production one.
vi.mock("../../../../../lib/observability/sentry", async original => ({
  ...(await original<typeof import("../../../../../lib/observability/sentry")>()),
  reportError: mocks.reportError,
}));
vi.mock("../../../../../lib/access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../../lib/access")>()),
  ensureDocAccess: mocks.docAccess,
}));
vi.mock("../../../../../lib/documentVersions", () => ({
  loadActiveVersion: mocks.active,
  contentSha256: () => "hash",
}));
vi.mock("../../../../../lib/storage", () => ({
  downloadFile: mocks.downloadFile,
  uploadFile: mocks.uploadFile,
  deleteFileBestEffort: mocks.deleteFileBestEffort,
}));
vi.mock("../../../../../lib/docxEditEngine", () => ({
  applyDocxEdits: mocks.apply,
}));
vi.mock("../../../../../lib/downloadTokens", () => ({
  buildDownloadUrl: (path: string, filename: string) =>
    `download:${filename}:${path}`,
}));
import { runEditDocument } from "../documentOps";
import { applyTrackedEditsToDocument } from "../../../../documents/documents.service";
const change = {
  index: 0,
  op: "replace",
  wIds: ["del", "ins"],
  id: "change",
  delId: "del",
  insId: "ins",
  deletedText: "old",
  insertedText: "new",
  contextBefore: "before",
  contextAfter: "after",
  reason: "clarify",
};
const editRow = {
  id: "edit",
  change_id: "change",
  deleted_text: "old",
  inserted_text: "new",
  context_before: "before",
  context_after: "after",
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.docAccess.mockResolvedValue({
    ok: true,
    isCreator: false,
    orgRole: null,
    projectRole: "editor",
  });
  mocks.active.mockResolvedValue({
    id: "active",
    filename: "Renamed.docx",
    storage_path: "current",
  });
  mocks.downloadFile.mockResolvedValue(new ArrayBuffer(4));
  mocks.apply.mockResolvedValue({
    bytes: Buffer.from("edited"),
    changes: [change],
    errors: [],
    replay: null,
  });
});
const initial = () => [
  { table: "documents", data: { id: "doc" } },
  { table: "user_profiles", data: { display_name: "Author" } },
];
function newVersionDb(
  options: {
    editsFail?: boolean;
    createFail?: boolean;
    activation?: boolean;
  } = {},
) {
  const fake = scriptedDb([
    ...initial(),
    { table: "document_versions", data: { filename: "Renamed.docx" } },
    ...(!options.createFail
      ? [
          {
            table: "document_edits",
            op: "insert",
            data: options.editsFail ? null : [editRow],
            error: options.editsFail ? { message: "edit insert failed" } : null,
          },
        ]
      : []),
  ]);
  const rpc = vi.fn(async (name: string, params: Record<string, unknown>) => {
    if (name === "create_document_version") {
      expect(fake.calls.some((call) => call.table === "document_edits")).toBe(
        false,
      );
      expect(params.p_activate).toBe(false);
      return options.createFail
        ? { data: null, error: { message: "version insert failed" } }
        : { data: { id: "version", version_number: 9 }, error: null };
    }
    expect(name).toBe("activate_document_version");
    expect(fake.calls.at(-1)?.table).toBe("document_edits");
    return { data: options.activation !== false, error: null };
  });
  const db = { ...fake.db, rpc } as unknown as Db;
  return { ...fake, db, rpc };
}
const run = (
  db: Db,
  reuseVersion?: {
    versionId: string;
    versionNumber: number;
    storagePath: string;
  },
) =>
  runEditDocument({
    db,
    documentId: "doc",
    userId: "actor",
    userEmail: "actor@example.com",
    edits: [],
    reuseVersion,
  });
describe("assistant document-edit authorization", () => {
  // The turn-level `allowDocumentMutation` gate is decided from the chat's
  // container; an attachment can come from anywhere the caller can READ. The
  // write itself must be authorized against the specific document.
  const docRow = {
    id: "doc",
    user_id: "owner",
    project_id: "project",
    org_id: null,
    skill_id: null,
  };

  it("refuses a caller who can only read the document, before touching bytes", async () => {
    mocks.docAccess.mockResolvedValue({
      ok: true,
      isCreator: false,
      orgRole: null,
      projectRole: "viewer",
    });
    const fake = scriptedDb([{ table: "documents", data: docRow }]);
    const result = await run(fake.db);
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toMatch(/permission to edit/);
    expect(mocks.docAccess).toHaveBeenCalledWith(
      docRow,
      "actor",
      "actor@example.com",
      fake.db,
    );
    expect(mocks.downloadFile).not.toHaveBeenCalled();
    expect(mocks.uploadFile).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
    fake.done();
  });

  it("treats a document the caller cannot reach as missing", async () => {
    mocks.docAccess.mockResolvedValue({ ok: false });
    const fake = scriptedDb([{ table: "documents", data: docRow }]);
    expect(await run(fake.db)).toEqual({
      ok: false,
      error: "Document not found.",
    });
    expect(mocks.downloadFile).not.toHaveBeenCalled();
    fake.done();
  });

  it("re-checks on a reused same-turn version too", async () => {
    mocks.docAccess.mockResolvedValue({
      ok: true,
      isCreator: true,
      orgRole: null,
      projectRole: "viewer",
    });
    const fake = scriptedDb([{ table: "documents", data: docRow }]);
    const result = await run(fake.db, {
      versionId: "reused",
      versionNumber: 7,
      storagePath: "same-turn",
    });
    expect(result).toMatchObject({ ok: false });
    expect(mocks.uploadFile).not.toHaveBeenCalled();
    fake.done();
  });
});

describe("assistant document-edit lifecycle", () => {
  it.each([
    { id: "older", storagePath: "current" },
    { id: "active", storagePath: "replaced-path" },
  ])("refuses a review of stale bytes before editing or uploading (%j)", async (expectedVersion) => {
    const fake = scriptedDb([{ table: "documents", data: { id: "doc" } }]);
    const result = await applyTrackedEditsToDocument({
      db: fake.db, documentId: "doc", userId: "actor", edits: [], expectedVersion,
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/document changed/i) });
    expect(mocks.downloadFile).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
    expect(mocks.uploadFile).not.toHaveBeenCalled();
    fake.done();
  });

  it("writes nothing when the turn stops while the source downloads", async () => {
    const fake = scriptedDb(initial());
    const controller = new AbortController();
    mocks.downloadFile.mockImplementationOnce(async () => {
      controller.abort();
      return new ArrayBuffer(4);
    });
    const rpc = vi.fn();
    const result = await runEditDocument({
      db: { ...fake.db, rpc } as unknown as Db,
      documentId: "doc",
      userId: "actor",
      userEmail: "actor@example.com",
      edits: [],
      signal: controller.signal,
    });
    expect(result).toMatchObject({ ok: false });
    expect(mocks.uploadFile).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    fake.done();
  });

  it("reports a failed storage read and returns the existing edit failure without writing", async () => {
    const fake = scriptedDb([{ table: "documents", data: { id: "doc", user_id: "u", project_id: null } }]);
    const cause = new Error("private storage details");
    mocks.downloadFile.mockRejectedValueOnce(cause);
    await expect(run(fake.db)).resolves.toEqual({ ok: false, error: "Could not load document bytes." });
    expect(mocks.reportError).toHaveBeenCalledWith(cause, { tags: { component: "documents", operation: "documents.edit" } });
    expect(mocks.apply).not.toHaveBeenCalled();
    expect(mocks.uploadFile).not.toHaveBeenCalled();
    fake.done();
  });

  it("saves edit rows before activation and returns annotations with the allocated version and inherited filename", async () => {
    const fake = newVersionDb();
    const result = await run(fake.db);
    expect(result).toMatchObject({
      ok: true,
      version_id: "version",
      version_number: 9,
      errors: [],
      annotations: [
        {
          kind: "edit",
          edit_id: "edit",
          document_id: "doc",
          version_id: "version",
          version_number: 9,
          deleted_text: "old",
          inserted_text: "new",
          reason: "clarify",
          status: "pending",
        },
      ],
    });
    if (result.ok) expect(result.download_url).toContain("Renamed.docx");
    expect(fake.rpc.mock.calls[0][1].p_version).not.toHaveProperty(
      "version_number",
    );
    expect(
      fake.calls.find((call) => call.table === "document_edits")?.payload,
    ).toEqual([
      expect.objectContaining({
        document_id: "doc",
        version_id: "version",
        change_id: "change",
        del_w_id: "del",
        ins_w_id: "ins",
      }),
    ]);
    fake.done();
  });
  it("keeps a substitution's annotation in its stored shape, plus the ids it carries", async () => {
    const fake = newVersionDb();
    const result = await run(fake.db);
    if (!result.ok) throw new Error(result.error);
    expect(result.annotations[0]).not.toHaveProperty("op");
    expect(result.annotations[0]).toMatchObject({ w_ids: ["del", "ins"] });
    // The fallback rewriter logs no steps, so there is nothing to replay.
    expect(result.replay).toBeNull();
    fake.done();
  });
  it("describes a paragraph or font change on its annotation and returns the replay steps", async () => {
    mocks.apply.mockResolvedValue({
      bytes: Buffer.from("edited"),
      changes: [{
        ...change, op: "format", delId: undefined, insId: "fmt", wIds: ["fmt"],
        deletedText: "", insertedText: "", targetText: "Governing law", font: { bold: true, size: 14 },
      }],
      errors: [],
      replay: {
        author: "Author",
        textDigest: "digest",
        steps: [{ op: "format", para: 5, start: 0, end: 13, whole: false, font: { bold: true, size: 14 } }],
      },
    });
    const fake = scriptedDb([
      ...initial(),
      { table: "document_versions", data: { filename: "Renamed.docx" } },
      { table: "document_edits", op: "insert", data: [{ ...editRow, deleted_text: "", inserted_text: "" }] },
    ]);
    const rpc = vi.fn(async (name: string) =>
      name === "create_document_version"
        ? { data: { id: "version", version_number: 9 }, error: null }
        : { data: true, error: null });
    const result = await run({ ...fake.db, rpc } as unknown as Db);
    if (!result.ok) throw new Error(result.error);
    expect(result.annotations[0]).toMatchObject({
      op: "format", ins_w_id: "fmt", w_ids: ["fmt"],
      target_text: "Governing law", font: { bold: true, size: 14 },
      deleted_text: "", inserted_text: "",
    });
    // One id column still names the revision, so the card resolves it.
    expect(fake.calls.find((call) => call.table === "document_edits")?.payload).toEqual([
      expect.objectContaining({ ins_w_id: "fmt", del_w_id: null }),
    ]);
    expect(result.replay).toEqual({
      base_sha256: "hash", result_sha256: "hash", author: "Author", text_digest: "digest",
      steps: [{ op: "format", para: 5, start: 0, end: 13, whole: false, font: { bold: true, size: 14 } }],
    });
    fake.done();
  });
  it("does not activate a new version if saving its edits fails", async () => {
    const fake = newVersionDb({ editsFail: true });
    expect(await run(fake.db)).toEqual({
      ok: false,
      error: "Failed to record edits.",
    });
    expect(fake.rpc.mock.calls.map((call) => call[0])).toEqual([
      "create_document_version",
    ]);
    fake.done();
  });
  it("reports insertion failure without persisting edits or activating", async () => {
    const fake = newVersionDb({ createFail: true });
    expect(await run(fake.db)).toEqual({
      ok: false,
      error: "Failed to record document version.",
    });
    expect(fake.rpc).toHaveBeenCalledOnce();
    fake.done();
  });
  it("does not report success if the target was deleted before activation", async () => {
    const fake = newVersionDb({ activation: false });
    expect(await run(fake.db)).toEqual({
      ok: false,
      error: "Failed to activate document version.",
    });
    fake.done();
  });
  it("reuses the same turn's version with immutable bytes and appends edits without allocating another version", async () => {
    mocks.active.mockResolvedValue({ id: "reused", filename: "Renamed.docx", storage_path: "same-turn" });
    const fake = scriptedDb([
      ...initial(),
      { table: "document_edits", op: "insert", data: [editRow] },
    ]);
    const rpc = vi.fn(async (name: string) =>
      name === "update_document_version_file"
        ? { data: { id: "reused" }, error: null }
        : { data: true, error: null });
    mocks.uploadFile.mockImplementation(async (path) => {
      expect(path).not.toBe("same-turn");
      expect(rpc).not.toHaveBeenCalled();
    });
    const result = await run({ ...fake.db, rpc } as unknown as Db, {
      versionId: "reused",
      versionNumber: 7,
      storagePath: "same-turn",
    });
    expect(result).toMatchObject({
      ok: true,
      version_id: "reused",
      version_number: 7,
      storage_path: expect.stringMatching(/^documents\/actor\/doc\/edits\/.*\.docx$/),
      annotations: [{ version_id: "reused", version_number: 7 }],
    });
    expect(rpc.mock.calls.map(([name]) => name)).toEqual([
      "update_document_version_file",
      "activate_document_version",
    ]);
    expect(rpc).toHaveBeenCalledWith("activate_document_version", {
      p_document_id: "doc",
      p_version_id: "reused",
    });
    const replace = rpc.mock.calls[0] as unknown as [string, { p_expected_storage_path: string; p_patch: unknown }];
    expect(replace[1].p_expected_storage_path).toBe("same-turn");
    expect(replace[1].p_patch).toMatchObject({
      storage_path: mocks.uploadFile.mock.calls[0][0],
      content_sha256: "hash",
      pdf_storage_path: null,
    });
    fake.done();
  });
  it("does not overwrite a superseded same-turn version", async () => {
    const fake = scriptedDb(initial());
    expect(
      await run(fake.db, {
        versionId: "gone",
        versionNumber: 7,
        storagePath: "same-turn",
      }),
    ).toEqual({ ok: false, error: "This document changed. Read the latest version and try again." });
    expect(mocks.uploadFile).not.toHaveBeenCalled();
    fake.done();
  });
  it("retires only the new object when a concurrent edit wins publication", async () => {
    mocks.active.mockResolvedValue({ id: "reused", filename: "Renamed.docx", storage_path: "same-turn" });
    const fake = scriptedDb([...initial(), { rpc: "update_document_version_file", data: null }]);
    expect(await run(fake.db, { versionId: "reused", versionNumber: 7, storagePath: "same-turn" })).toMatchObject({ ok: false });
    const uploadedPath = mocks.uploadFile.mock.calls[0][0];
    expect(uploadedPath).not.toBe("same-turn");
    expect(mocks.deleteFileBestEffort).toHaveBeenCalledWith(uploadedPath, "assistant-edit-conflict");
    fake.done();
  });

  it("preserves the uploaded object when an update error leaves commit success unknown", async () => {
    mocks.active.mockResolvedValue({ id: "reused", filename: "Renamed.docx", storage_path: "same-turn" });
    const fake = scriptedDb([...initial(), { rpc: "update_document_version_file", data: null, error: { message: "connection lost after commit" } }]);
    expect(await run(fake.db, { versionId: "reused", versionNumber: 7, storagePath: "same-turn" })).toMatchObject({ ok: false });
    expect(mocks.uploadFile).toHaveBeenCalledOnce();
    expect(mocks.deleteFileBestEffort).not.toHaveBeenCalled();
    fake.done();
  });

});
