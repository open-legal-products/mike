import { afterEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";

// The desktop app: deciding on a proposed change also writes the person's
// file. These tests fix the order of that against the database, and what is
// answered when a step cannot be done. The file handling itself is tested in
// documents.localFile.test.ts.

const storage = vi.hoisted(() => ({
  downloadFile: vi.fn(),
  uploadFile: vi.fn(),
  deleteFileBestEffort: vi.fn(),
  versionStorageKey: (_user: string, _doc: string, slug: string) => `new/${slug}.docx`,
}));
const docx = vi.hoisted(() => ({ resolveDocxRevisions: vi.fn() }));
const lifecycle = vi.hoisted(() => ({ updateDocumentVersion: vi.fn() }));
const order = vi.hoisted(() => [] as string[]);
const unrecorded = vi.hoisted(() => new Set<string>());
const local = vi.hoisted(() => ({
  FILE_CHANGED_ON_DISK: "file_changed_on_disk",
  FILE_IN_USE: "file_in_use",
  carryAcceptedChangeIntoFile: vi.fn(),
  closeProposalIfDecided: vi.fn(),
  isHeldFileError: (error: unknown) => (error as { code?: string } | null)?.code === "EBUSY",
  isLocalFileVersion: vi.fn(),
  localFileInUse: vi.fn(),
  saveProposalAsCopy: vi.fn(),
  takeUnrecordedAcceptOutOfFile: vi.fn(),
  unrecordedAccept: {
    note: (id: string) => void unrecorded.add(id),
    recorded: (id: string) => void unrecorded.delete(id),
    awaits: (id: string) => unrecorded.has(id),
  },
  withLocalDocumentLock: vi.fn(async (_id: string, work: () => Promise<unknown>) => work()),
}));

vi.mock("../../../lib/storage", () => ({
  ...storage,
  createDownloadUrl: async (key: string) => `https://example.test/${key}`,
}));
vi.mock("../../../lib/docxEditEngine", () => docx);
vi.mock("../../../lib/access", () => ({ ensureDocAccess: async () => ({ ok: true, projectRole: "owner" }) }));
vi.mock("../../../lib/permissions", () => ({ can: () => true }));
vi.mock("../../../lib/documentVersions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadActiveVersion: vi.fn(async () => ({
    id: "proposal",
    storage_path: "edits/proposal.docx",
    filename: "Lease.docx",
    version_number: 2,
    source: "assistant_edit",
  })),
}));
vi.mock("../documents.lifecycle", () => lifecycle);
vi.mock("../documents.localFile", () => local);

import { loadActiveVersion } from "../../../lib/documentVersions";
import { resolveEdit, saveEditsAsCopy } from "../documents.edits";

const EDIT = { id: "edit-1", document_id: "doc-1", change_id: "c1", del_w_id: "d1", ins_w_id: "i1", status: "pending" };
const DOC = { id: "doc-1", current_version_id: "proposal", user_id: "user-1", project_id: null, org_id: null, skill_id: null };
const FILE = { versionId: "file-version", storagePath: "documents/user-1/doc-1/source.docx", filename: "Lease.docx", versionNumber: 1 };
const FAILED = { message: "connection lost" };

const PROPOSAL = {
  id: "proposal",
  storage_path: "edits/proposal.docx",
  filename: "Lease.docx",
  version_number: 2,
  source: "assistant_edit",
};

function arrange(found = true) {
  order.length = 0;
  vi.mocked(loadActiveVersion).mockResolvedValue(PROPOSAL as never);
  storage.downloadFile.mockResolvedValue(new TextEncoder().encode("proposal").buffer);
  storage.uploadFile.mockImplementation(async () => void order.push("proposal object written"));
  docx.resolveDocxRevisions.mockResolvedValue({ bytes: Buffer.from("proposal, one accepted"), found });
  lifecycle.updateDocumentVersion.mockImplementation(async () => {
    order.push("proposal version swapped");
    return { data: { id: "proposal" }, error: null };
  });
  unrecorded.clear();
  local.localFileInUse.mockResolvedValue(false);
  local.takeUnrecordedAcceptOutOfFile.mockResolvedValue("not_a_file");
  local.isLocalFileVersion.mockResolvedValue(false);
  local.carryAcceptedChangeIntoFile.mockImplementation(async () => {
    order.push("file written");
    return "written";
  });
  local.closeProposalIfDecided.mockImplementation(async () => {
    order.push("proposal closed");
    return FILE;
  });
}

afterEach(() => vi.clearAllMocks());

const accept = (db: Parameters<typeof resolveEdit>[5]) =>
  resolveEdit("accept", "doc-1", "edit-1", "user-1", "u@example.test", db);
const reject = (db: Parameters<typeof resolveEdit>[5]) =>
  resolveEdit("reject", "doc-1", "edit-1", "user-1", "u@example.test", db);

describe("accepting a change to a document that is a file", () => {
  it("writes the file before anything records the change as decided", async () => {
    arrange();
    const fake = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
      { table: "document_edits", op: "update" },
      { table: "document_edits", data: [] },
    ]);

    const result = await accept(fake.db);

    expect(order).toEqual(["file written", "proposal object written", "proposal version swapped", "proposal closed"]);
    expect(local.carryAcceptedChangeIntoFile).toHaveBeenCalledWith(fake.db, {
      documentId: "doc-1",
      proposal: { id: "proposal", bytes: Buffer.from("proposal, one accepted") },
      decidedEditId: "edit-1",
    });
    expect(result).toMatchObject({ ok: true, body: { version_id: "file-version" } });
    // One at a time for the document.
    expect(local.withLocalDocumentLock).toHaveBeenCalledWith("doc-1", expect.any(Function));
    fake.done();
  });

  it.each([
    ["changed", "file_changed_on_disk"],
    ["in_use", "file_in_use"],
  ] as const)("decides nothing when the file turns out to be %s at the moment of writing", async (outcome, code) => {
    arrange();
    local.carryAcceptedChangeIntoFile.mockResolvedValue(outcome);
    const fake = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
    ]);

    expect(await accept(fake.db)).toMatchObject({ ok: false, status: 409, code });

    // The proposal still holds the change as undecided: it can be rejected,
    // or kept as a copy.
    expect(storage.uploadFile).not.toHaveBeenCalled();
    expect(lifecycle.updateDocumentVersion).not.toHaveBeenCalled();
    expect(local.closeProposalIfDecided).not.toHaveBeenCalled();
    fake.done();
  });

  // The change was decided in the editor, whose save already holds it, or an
  // earlier try applied it to the proposal and then could not finish. The
  // stored proposal no longer has the revision; the file still needs it.
  it("writes the file and closes the proposal when the proposal already holds the change", async () => {
    arrange(false);
    const fake = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
      { table: "document_edits", op: "update" },
    ]);

    const result = await accept(fake.db);

    expect(local.carryAcceptedChangeIntoFile).toHaveBeenCalledWith(fake.db, {
      documentId: "doc-1",
      proposal: { id: "proposal", bytes: Buffer.from("proposal") },
      decidedEditId: "edit-1",
    });
    expect(order).toEqual(["file written", "proposal closed"]);
    expect(fake.calls[2].payload).toMatchObject({ status: "accepted" });
    expect(result).toMatchObject({
      ok: true,
      body: { version_id: "file-version", download_url: `https://example.test/${FILE.storagePath}` },
    });
    fake.done();
  });

  it("does not record such a change as accepted when the file could not take it", async () => {
    arrange(false);
    local.carryAcceptedChangeIntoFile.mockResolvedValue("changed");
    const fake = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
    ]);

    expect(await accept(fake.db)).toMatchObject({ ok: false, status: 409, code: "file_changed_on_disk" });
    expect(local.closeProposalIfDecided).not.toHaveBeenCalled();
    fake.done();
  });

  // The decision was recorded and the close was not (it failed, or the app
  // stopped). Asking again finishes it rather than answering from the record.
  it("finishes closing the proposal when asked again about a decided change", async () => {
    arrange();
    const fake = scriptedDb([
      { table: "document_edits", data: { ...EDIT, status: "accepted" } },
      { table: "documents", data: DOC },
    ]);

    const result = await accept(fake.db);

    expect(local.closeProposalIfDecided).toHaveBeenCalledWith(fake.db, { documentId: "doc-1", userId: "user-1" });
    expect(local.carryAcceptedChangeIntoFile).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, body: { already_resolved: true, version_id: "file-version" } });
    fake.done();
  });

  // Unknown is not zero: the proposal is not closed on a count that failed.
  it("does not close the proposal when the undecided changes cannot be counted", async () => {
    arrange();
    const fake = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
      { table: "document_edits", op: "update" },
      { table: "document_edits", error: FAILED },
    ]);

    expect(await accept(fake.db)).toMatchObject({ ok: false, error: FAILED });
    expect(local.closeProposalIfDecided).not.toHaveBeenCalled();
    fake.done();
  });

  it("does not answer as decided when the file was written and the decision could not be recorded", async () => {
    arrange();
    const fake = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
      { table: "document_edits", op: "update", error: FAILED },
    ]);

    expect(await accept(fake.db)).toMatchObject({ ok: false, error: FAILED });
    expect(local.closeProposalIfDecided).not.toHaveBeenCalled();
    fake.done();
  });
});

describe("an accept that reached the file and was not finished", () => {
  // The proposal could not be stored after the file was written. The change
  // is still undecided, and the person now rejects it: the file must not be
  // left holding a change its own record says was refused.
  it("is taken out of the file when the change is then rejected, before the rejection is recorded", async () => {
    arrange();
    storage.uploadFile.mockRejectedValueOnce(new Error("no space left on device"));
    const first = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
    ]);
    await expect(accept(first.db)).rejects.toThrow("no space left");
    expect(order).toEqual(["file written"]);

    order.length = 0;
    docx.resolveDocxRevisions.mockResolvedValue({ bytes: Buffer.from("proposal, one rejected"), found: true });
    local.takeUnrecordedAcceptOutOfFile.mockImplementation(async () => {
      order.push("change taken out of the file");
      return "written";
    });
    const fake = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
      { table: "document_edits", op: "update" },
      { table: "document_edits", data: [] },
    ]);

    expect((await reject(fake.db)).ok).toBe(true);

    expect(local.takeUnrecordedAcceptOutOfFile).toHaveBeenCalledWith(fake.db, {
      documentId: "doc-1",
      proposal: { id: "proposal", bytes: Buffer.from("proposal") },
      rejected: Buffer.from("proposal, one rejected"),
      edit: EDIT,
    });
    expect(order).toEqual([
      "change taken out of the file",
      "proposal object written",
      "proposal version swapped",
      "proposal closed",
    ]);
    expect(fake.calls[2].payload).toMatchObject({ status: "rejected" });
    expect(local.carryAcceptedChangeIntoFile).toHaveBeenCalledTimes(1);
    fake.done();
  });

  it("is not recorded as rejected while the file is held and still has the change", async () => {
    arrange();
    local.takeUnrecordedAcceptOutOfFile.mockResolvedValue("in_use");
    const fake = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
    ]);

    expect(await reject(fake.db)).toMatchObject({ ok: false, status: 409, code: "file_in_use" });

    expect(storage.uploadFile).not.toHaveBeenCalled();
    expect(lifecycle.updateDocumentVersion).not.toHaveBeenCalled();
    fake.done();
  });

  it("does not answer a rejection as done when the file was rewritten and the decision could not be recorded", async () => {
    arrange();
    local.takeUnrecordedAcceptOutOfFile.mockResolvedValue("written");
    const fake = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
      { table: "document_edits", op: "update", error: FAILED },
    ]);

    expect(await reject(fake.db)).toMatchObject({ ok: false, error: FAILED });
    expect(local.closeProposalIfDecided).not.toHaveBeenCalled();
    fake.done();
  });

  // Whether the file was changed by someone else is decided where it is
  // written, which can tell its own earlier write from another program's. A
  // check up front could not, and refused the retry of an accept that had
  // written the file and failed to record it.
  it("is not refused up front when asked again: the write decides", async () => {
    arrange();
    const fake = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
      { table: "document_edits", op: "update" },
      { table: "document_edits", data: [] },
    ]);

    expect((await accept(fake.db)).ok).toBe(true);
    expect(local.carryAcceptedChangeIntoFile).toHaveBeenCalledTimes(1);
    expect(fake.calls.map((call) => call.table)).toEqual(["document_edits", "documents", "document_edits", "document_edits"]);
    fake.done();
  });

  // The stored proposal no longer holds the change, the file was written from
  // it, and the decision then could not be recorded.
  it("says so when the proposal already held the change and the decision could not be recorded", async () => {
    arrange(false);
    const fake = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
      { table: "document_edits", op: "update", error: FAILED },
    ]);

    expect(await accept(fake.db)).toMatchObject({ ok: false, error: FAILED });
    expect(local.closeProposalIfDecided).not.toHaveBeenCalled();
    fake.done();
  });

  // The file was written, and storing the proposal was answered with an
  // error. Whether it was stored all the same is read back: if it was, the
  // proposal no longer shows the change, and a rejection could not tell what
  // to take out of the file.
  it.each([
    ["was stored all the same", { ...PROPOSAL, storage_path: "stored" }, true],
    ["cannot be read back", null, true],
    ["was not stored", PROPOSAL, false],
  ] as const)("waits for the accept when the proposal %s", async (_name, readBack, waits) => {
    arrange();
    let nextPath = "";
    lifecycle.updateDocumentVersion.mockImplementation(async (_db, _doc, _version, patch: { storage_path: string }) => {
      nextPath = patch.storage_path;
      return { data: null, error: FAILED };
    });
    vi.mocked(loadActiveVersion)
      .mockResolvedValueOnce(PROPOSAL as never)
      .mockImplementationOnce(async () =>
        (readBack && readBack.storage_path === "stored" ? { ...readBack, storage_path: nextPath } : readBack) as never,
      );
    const failing = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
    ]);
    expect(await accept(failing.db)).toMatchObject({ ok: false, error: FAILED });
    failing.done();

    expect(unrecorded.has("edit-1")).toBe(waits);
    const asked = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
    ]);
    if (waits) {
      expect(await reject(asked.db)).toMatchObject({ ok: false, status: 409 });
      asked.done();
    }
  });

  // The file and the proposal both hold the change now; only the record is
  // missing. Nothing can take it back out, so it is not recorded as rejected.
  it.each([
    ["the proposal was stored", true],
    ["the proposal already held it", false],
  ] as const)("cannot be rejected until it is on record, when %s", async (_name, found) => {
    arrange(found);
    const failing = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
      { table: "document_edits", op: "update", error: FAILED },
    ]);
    expect(await accept(failing.db)).toMatchObject({ ok: false, error: FAILED });

    const refused = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
    ]);
    expect(await reject(refused.db)).toMatchObject({ ok: false, status: 409 });
    expect(local.takeUnrecordedAcceptOutOfFile).not.toHaveBeenCalled();
    refused.done();

    // Accepting again records it, and that is the end of it.
    arrange(false);
    unrecorded.add("edit-1");
    const finished = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
      { table: "document_edits", op: "update" },
    ]);
    expect((await accept(finished.db)).ok).toBe(true);
    expect(unrecorded.has("edit-1")).toBe(false);
    finished.done();
  });

  it("leaves the file alone for an ordinary rejection", async () => {
    arrange();
    const fake = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: DOC },
      { table: "document_edits", op: "update" },
      { table: "document_edits", data: [] },
    ]);

    expect((await reject(fake.db)).ok).toBe(true);
    expect(local.carryAcceptedChangeIntoFile).not.toHaveBeenCalled();
    expect(order).toEqual(["proposal object written", "proposal version swapped", "proposal closed"]);
    fake.done();
  });
});

describe("a document put in its folder with changes still to decide", () => {
  const KEY = "documents/user-1/doc-1/source.docx";
  function arrangeInPlace() {
    arrange();
    vi.mocked(loadActiveVersion).mockResolvedValue({
      id: "file-version", storage_path: KEY, filename: "Lease.docx", version_number: 1, source: "assistant_edit",
    } as never);
    local.carryAcceptedChangeIntoFile.mockResolvedValue("not_a_file");
    local.closeProposalIfDecided.mockResolvedValue(null);
    local.isLocalFileVersion.mockResolvedValue(true);
  }

  // Moving the version to a new object would leave the file saying the old
  // thing, and no version would be the file any more.
  it("writes the decision into the file itself, under the key it has", async () => {
    arrangeInPlace();
    const fake = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: { ...DOC, current_version_id: "file-version" } },
      { table: "document_edits", op: "update" },
      { table: "document_edits", data: [] },
    ]);

    expect((await accept(fake.db)).ok).toBe(true);

    expect(storage.uploadFile.mock.calls.map(([key]) => key)).toEqual([KEY]);
    expect(lifecycle.updateDocumentVersion.mock.calls[0].slice(2)).toEqual([
      "file-version",
      expect.objectContaining({ storage_path: KEY }),
      { expectedStoragePath: KEY },
    ]);
    fake.done();
  });

  it("does not write over the file when it was saved elsewhere since it was read", async () => {
    arrangeInPlace();
    const fake = scriptedDb(
      Array.from({ length: 5 }, () => [
        { table: "document_edits", data: EDIT },
        { table: "documents", data: { ...DOC, current_version_id: "file-version" } },
      ]).flat(),
    );
    // Every try reads one thing and finds another at the write.
    let reads = 0;
    storage.downloadFile.mockImplementation(async () =>
      new TextEncoder().encode(reads++ % 2 === 0 ? "as first read" : "saved in Word").buffer);

    expect(await accept(fake.db)).toMatchObject({ ok: false, status: 409 });
    expect(storage.uploadFile).not.toHaveBeenCalled();
    fake.done();
  });

  // What the swap lost to must never be cleaned up here: it is the person's file.
  it("never deletes the file when recording the decision loses to another writer", async () => {
    arrangeInPlace();
    lifecycle.updateDocumentVersion.mockResolvedValue({ data: null, error: null });
    const fake = scriptedDb(
      Array.from({ length: 5 }, () => [
        { table: "document_edits", data: EDIT },
        { table: "documents", data: { ...DOC, current_version_id: "file-version" } },
      ]).flat(),
    );

    expect(await accept(fake.db)).toMatchObject({ ok: false, status: 409 });
    expect(storage.deleteFileBestEffort).not.toHaveBeenCalled();
  });

  it("says the file is in use when another program will not let it be replaced", async () => {
    arrangeInPlace();
    storage.uploadFile.mockRejectedValue(Object.assign(new Error("busy"), { code: "EBUSY" }));
    const fake = scriptedDb([
      { table: "document_edits", data: EDIT },
      { table: "documents", data: { ...DOC, current_version_id: "file-version" } },
    ]);

    expect(await accept(fake.db)).toMatchObject({ ok: false, status: 409, code: "file_in_use" });
    fake.done();
  });
});

describe("keeping the proposal as a copy", () => {
  const save = (db: Parameters<typeof saveEditsAsCopy>[3]) => saveEditsAsCopy("doc-1", "user-1", "u@example.test", db);

  // The cards to mark decided are the ones whose changes are in the copy,
  // not every card on the screen: one proposed meanwhile is still open.
  it("answers with the changes the copy holds", async () => {
    arrange();
    local.saveProposalAsCopy.mockResolvedValue({ ok: true, filename: "Lease (Mike's edits).docx", acceptedEditIds: ["edit-1"] });
    const fake = scriptedDb([{ table: "documents", data: DOC }]);

    // With everything decided the proposal is gone: the file is what is shown.
    vi.mocked(loadActiveVersion)
      .mockResolvedValueOnce(PROPOSAL as never)
      .mockResolvedValueOnce({
        id: "file-version", storage_path: FILE.storagePath, filename: "Lease.docx", version_number: 1, source: "upload",
      } as never);

    expect(await save(fake.db)).toEqual({
      ok: true,
      body: {
        ok: true,
        filename: "Lease (Mike's edits).docx",
        accepted_edit_ids: ["edit-1"],
        // What a card that named the proposal is to name instead.
        version_id: "file-version",
        download_url: `https://example.test/${FILE.storagePath}`,
      },
    });
    expect(local.saveProposalAsCopy).toHaveBeenCalledWith(fake.db, {
      documentId: "doc-1",
      userId: "user-1",
      proposal: { id: "proposal", storagePath: "edits/proposal.docx", bytes: Buffer.from("proposal") },
    });
    expect(local.withLocalDocumentLock).toHaveBeenCalledWith("doc-1", expect.any(Function));
  });

  it("answers 409 when the proposal changed while the copy was written", async () => {
    arrange();
    local.saveProposalAsCopy.mockResolvedValue({ ok: false, kind: "changed" });
    const fake = scriptedDb([{ table: "documents", data: DOC }]);

    expect(await save(fake.db)).toMatchObject({ ok: false, status: 409 });
  });
});
