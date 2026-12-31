import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";

// The desktop app: a document is a file in the person's folder, and an edit
// the assistant proposes reaches that file only when it is accepted.

const lifecycle = vi.hoisted(() => ({
  updateDocumentVersion: vi.fn(async () => ({ data: { id: "file-version" }, error: null })),
  activateDocumentVersion: vi.fn(async () => ({ activated: true, error: null })),
}));
const cleanup = vi.hoisted(() => ({
  captureInlineDocumentCleanup: vi.fn(async () => []),
  completeInlineDocumentCleanup: vi.fn(async () => {}),
}));
// Stands in for the Word engine: deciding revisions is recorded in the bytes,
// so a test can read off the file exactly what was done to it.
const engine = vi.hoisted(() => ({
  resolveDocxRevisions: vi.fn(async (bytes: Buffer, ids: string[], mode: string) => ({
    bytes: Buffer.from(`${bytes.toString()} [${mode} ${ids.join(",")}]`),
    found: true,
  })),
}));

vi.mock("../documents.lifecycle", () => lifecycle);
vi.mock("../documents.cleanupJobs", () => cleanup);
vi.mock("../../../lib/docxEditEngine", () => engine);

const KEY = "documents/user-1/doc-1/source.docx";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

let base: string;
let file: string;

async function load() {
  vi.resetModules();
  process.env.STORAGE_DRIVER = "fs";
  process.env.STORAGE_FS_ROOT = path.join(base, "store");
  process.env.MIKE_LOCAL_FILES = "1";
  process.env.DOWNLOAD_SIGNING_SECRET = "test-signing-secret";
  delete process.env.R2_ENDPOINT_URL;
  const storage = await import("../../../lib/storage.js");
  await storage.linkLocalFile(KEY, file);
  return import("../documents.localFile.js");
}

const DOCUMENT = (baseSha: string | null) => ({
  table: "documents",
  data: { local_storage_key: KEY, local_path: file, local_edit_base_sha256: baseSha },
});
const FILE_VERSION = {
  table: "document_versions",
  data: [{ id: "file-version", filename: "Lease.docx", version_number: 1 }],
};

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "mike-local-edit-"));
  await fs.mkdir(path.join(base, "Mike", "Library"), { recursive: true });
  file = path.join(base, "Mike", "Library", "Lease.docx");
  await fs.writeFile(file, "original");
  vi.clearAllMocks();
});

afterEach(async () => {
  delete process.env.STORAGE_DRIVER;
  delete process.env.STORAGE_FS_ROOT;
  delete process.env.MIKE_LOCAL_FILES;
  await fs.rm(base, { recursive: true, force: true });
});

describe("a proposal", () => {
  it("remembers what the file said when it was made from the file", async () => {
    const local = await load();
    const { db, calls } = scriptedDb([DOCUMENT(null), { table: "documents", op: "update" }]);

    await local.noteProposalBase(db, "doc-1", { storagePath: KEY, bytes: Buffer.from("original") });

    expect(calls[1].payload).toEqual({ local_edit_base_sha256: sha("original") });
  });

  it("keeps the earlier record when it was made on top of another proposal", async () => {
    const local = await load();
    const { db, calls } = scriptedDb([DOCUMENT(sha("original"))]);

    await local.noteProposalBase(db, "doc-1", {
      storagePath: "documents/user-1/doc-1/edits/a.docx",
      bytes: Buffer.from("first proposal"),
    });

    expect(calls).toHaveLength(1);
  });

  it("asks nothing of the database outside the desktop app", async () => {
    const local = await load();
    delete process.env.MIKE_LOCAL_FILES;
    const { db, calls } = scriptedDb([]);

    await local.noteProposalBase(db, "doc-1", { storagePath: KEY, bytes: Buffer.from("original") });
    expect(await local.localFileChangedSinceProposal(db, "doc-1")).toBe(false);

    expect(calls).toEqual([]);
  });
});

describe("a file changed outside Mike", () => {
  it("is not reported when the file still says what the proposal was made from", async () => {
    const local = await load();
    const { db } = scriptedDb([DOCUMENT(sha("original"))]);
    expect(await local.localFileChangedSinceProposal(db, "doc-1")).toBe(false);
  });

  it("is reported once the file has been edited", async () => {
    const local = await load();
    await fs.writeFile(file, "edited in Word");
    const { db } = scriptedDb([DOCUMENT(sha("original"))]);
    expect(await local.localFileChangedSinceProposal(db, "doc-1")).toBe(true);
  });

  it("is reported when the file is gone", async () => {
    const local = await load();
    await fs.rm(file);
    const { db } = scriptedDb([DOCUMENT(sha("original"))]);
    expect(await local.localFileChangedSinceProposal(db, "doc-1")).toBe(true);
  });
});

describe("a file that cannot be written just now", () => {
  it("is not reported for an ordinary file", async () => {
    const local = await load();
    const { db } = scriptedDb([DOCUMENT(sha("original"))]);
    expect(await local.localFileInUse(db, "doc-1")).toBe(false);
  });

  // Root may write a read-only file, so there is nothing to see as root.
  it.skipIf(process.getuid?.() === 0)("is reported for a read-only file", async () => {
    const local = await load();
    await fs.chmod(file, 0o444);
    const { db } = scriptedDb([DOCUMENT(sha("original"))]);
    expect(await local.localFileInUse(db, "doc-1")).toBe(true);
    await fs.chmod(file, 0o644);
  });
});

describe("accepting", () => {
  it("writes the accepted change into the file and leaves undecided ones out", async () => {
    const local = await load();
    const { db, calls } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      { table: "document_edits", data: [{ del_w_id: "d2", ins_w_id: "i2" }] },
      { table: "documents", op: "update" },
    ]);

    const shown = await local.settleLocalFileAfterResolution(db, {
      documentId: "doc-1",
      userId: "user-1",
      mode: "accept",
      resolved: Buffer.from("proposal with one accepted"),
      proposalVersionId: "proposal",
      remainingPending: 1,
    });

    const written = "proposal with one accepted [reject d2,i2]";
    expect(await fs.readFile(file, "utf8")).toBe(written);
    // The same file, and nothing beside it.
    expect(await fs.readdir(path.dirname(file))).toEqual(["Lease.docx"]);
    expect(lifecycle.updateDocumentVersion).toHaveBeenCalledWith(db, "doc-1", "file-version", {
      content_sha256: sha(written),
      size_bytes: Buffer.byteLength(written),
    });
    expect(calls[3].payload).toMatchObject({ local_edit_base_sha256: sha(written) });
    // The proposal is still what the app shows: one change is undecided.
    expect(shown).toBeNull();
    expect(lifecycle.activateDocumentVersion).not.toHaveBeenCalled();
  });

  it("makes the file the document again once nothing is left to decide, with no version left", async () => {
    const local = await load();
    const { db, calls } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      { table: "documents", op: "update" },
      { table: "document_versions", data: [{ id: "proposal" }, { id: "earlier-proposal" }] },
      { rpc: "delete_document_version", data: { deleted_version_id: "proposal" } },
      { rpc: "delete_document_version", data: { deleted_version_id: "earlier-proposal" } },
      { table: "documents", op: "update" },
    ]);

    const shown = await local.settleLocalFileAfterResolution(db, {
      documentId: "doc-1",
      userId: "user-1",
      mode: "accept",
      resolved: Buffer.from("everything accepted"),
      proposalVersionId: "proposal",
      remainingPending: 0,
    });

    expect(await fs.readFile(file, "utf8")).toBe("everything accepted");
    expect(engine.resolveDocxRevisions).not.toHaveBeenCalled();
    expect(lifecycle.activateDocumentVersion).toHaveBeenCalledWith(db, "doc-1", "file-version");
    expect(calls.filter((call) => call.op === "rpc").map((call) => call.args)).toEqual([
      { p_document_id: "doc-1", p_version_id: "proposal", p_actor_id: "user-1" },
      { p_document_id: "doc-1", p_version_id: "earlier-proposal", p_actor_id: "user-1" },
    ]);
    expect(calls.at(-1)?.payload).toMatchObject({ local_edit_base_sha256: null });
    expect(shown).toEqual({
      versionId: "file-version",
      storagePath: KEY,
      filename: "Lease.docx",
      versionNumber: 1,
    });
  });

  it("does not touch the file when the last change is rejected", async () => {
    const local = await load();
    const before = await fs.stat(file);
    const { db } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      { table: "document_versions", data: [{ id: "proposal" }] },
      { rpc: "delete_document_version", data: { deleted_version_id: "proposal" } },
      { table: "documents", op: "update" },
    ]);

    const shown = await local.settleLocalFileAfterResolution(db, {
      documentId: "doc-1",
      userId: "user-1",
      mode: "reject",
      resolved: Buffer.from("everything rejected"),
      proposalVersionId: "proposal",
      remainingPending: 0,
    });

    expect(await fs.readFile(file, "utf8")).toBe("original");
    expect((await fs.stat(file)).mtimeMs).toBe(before.mtimeMs);
    expect(lifecycle.updateDocumentVersion).not.toHaveBeenCalled();
    expect(shown?.versionId).toBe("file-version");
  });

  it("does nothing for a document that is not a file in a folder", async () => {
    const local = await load();
    const { db, calls } = scriptedDb([
      { table: "documents", data: { local_storage_key: null, local_path: null, local_edit_base_sha256: null } },
    ]);

    const shown = await local.settleLocalFileAfterResolution(db, {
      documentId: "doc-1",
      userId: "user-1",
      mode: "accept",
      resolved: Buffer.from("x"),
      proposalVersionId: "proposal",
      remainingPending: 0,
    });

    expect(shown).toBeNull();
    expect(calls).toHaveLength(1);
  });
});

describe("saving the proposal as a copy", () => {
  const steps = () => [
    DOCUMENT(sha("original")),
    FILE_VERSION,
    { table: "document_edits", data: [{ del_w_id: "d1", ins_w_id: null }] },
    { table: "document_edits", op: "update" },
    { table: "document_versions", data: [{ id: "proposal" }] },
    { rpc: "delete_document_version", data: { deleted_version_id: "proposal" } },
    { table: "documents", op: "update" },
  ];

  it("writes a new file beside the original and leaves the original as it is", async () => {
    const local = await load();
    await fs.writeFile(file, "edited in Word since");
    const { db, calls } = scriptedDb(steps());

    const result = await local.saveProposalAsCopy(db, {
      documentId: "doc-1",
      userId: "user-1",
      proposal: { id: "proposal", bytes: Buffer.from("proposal") },
    });

    expect(result).toEqual({ ok: true, filename: "Lease (Mike's edits).docx" });
    expect(await fs.readFile(file, "utf8")).toBe("edited in Word since");
    expect(await fs.readFile(path.join(path.dirname(file), "Lease (Mike's edits).docx"), "utf8")).toBe(
      "proposal [accept d1]",
    );
    expect(calls[3].payload).toMatchObject({ status: "accepted" });
    expect(lifecycle.activateDocumentVersion).toHaveBeenCalledWith(db, "doc-1", "file-version");
  });

  it("numbers the copy when one is already there", async () => {
    const local = await load();
    await fs.writeFile(path.join(path.dirname(file), "Lease (Mike's edits).docx"), "an earlier copy");
    const { db } = scriptedDb(steps());

    const result = await local.saveProposalAsCopy(db, {
      documentId: "doc-1",
      userId: "user-1",
      proposal: { id: "proposal", bytes: Buffer.from("proposal") },
    });

    expect(result).toEqual({ ok: true, filename: "Lease (Mike's edits) (2).docx" });
    expect(await fs.readFile(path.join(path.dirname(file), "Lease (Mike's edits).docx"), "utf8")).toBe(
      "an earlier copy",
    );
  });

  it("says so when nothing is proposed", async () => {
    const local = await load();
    const { db } = scriptedDb([DOCUMENT(null), FILE_VERSION]);

    const result = await local.saveProposalAsCopy(db, {
      documentId: "doc-1",
      userId: "user-1",
      proposal: { id: "file-version", bytes: Buffer.from("the file itself") },
    });

    expect(result).toEqual({ ok: false, kind: "nothing_proposed" });
  });
});
