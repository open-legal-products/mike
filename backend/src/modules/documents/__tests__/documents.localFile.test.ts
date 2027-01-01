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

const DOCUMENT = (baseSha: string | null, shown = "proposal") => ({
  table: "documents",
  data: {
    local_storage_key: KEY,
    local_path: file,
    local_edit_base_sha256: baseSha,
    current_version_id: shown,
  },
});
const FILE_VERSION = {
  table: "document_versions",
  data: [{ id: "file-version", filename: "Lease.docx", version_number: 1 }],
};
const FAILED = { message: "connection lost" };
const PENDING = (...rows: { id: string; del_w_id: string | null; ins_w_id: string | null }[]) => ({
  table: "document_edits",
  data: rows,
});
/** What closing a fully decided proposal asks of the database, in order. */
const CLOSING = (proposals: { id: string; version_number?: number }[], shown = "proposal") => [
  DOCUMENT(sha("original"), shown),
  FILE_VERSION,
  { table: "document_versions", data: proposals },
  PENDING(),
  ...proposals.map((proposal) => ({ rpc: "delete_document_version", data: { deleted_version_id: proposal.id } })),
  { table: "documents", op: "update" },
];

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

    await local.noteProposalBase(db, "doc-1", { storagePath: KEY, sha256: sha("original") });

    expect(calls[1].payload).toEqual({ local_edit_base_sha256: sha("original") });
  });

  it("keeps the earlier record when it was made on top of another proposal", async () => {
    const local = await load();
    const { db, calls } = scriptedDb([DOCUMENT(sha("original"))]);

    await local.noteProposalBase(db, "doc-1", {
      storagePath: "documents/user-1/doc-1/edits/a.docx",
      sha256: sha("first proposal"),
    });

    expect(calls).toHaveLength(1);
  });

  it("asks nothing of the database outside the desktop app", async () => {
    const local = await load();
    delete process.env.MIKE_LOCAL_FILES;
    const { db, calls } = scriptedDb([]);

    await local.noteProposalBase(db, "doc-1", { storagePath: KEY, sha256: sha("original") });
    expect(
      await local.noteProposalBaseAhead(db, "doc-1", { versionId: "file-version", storagePath: KEY, sha256: sha("original") }),
    ).toBeNull();
    expect(
      await local.takeUnrecordedAcceptOutOfFile(db, {
        documentId: "doc-1",
        proposal: { id: "proposal", bytes: Buffer.from("x") },
        rejected: Buffer.from("y"),
        edit: { id: "e1", del_w_id: "d1", ins_w_id: null },
      }),
    ).toBe("not_a_file");
    expect(await local.closeProposalIfDecided(db, { documentId: "doc-1", userId: "user-1" })).toBeNull();
    expect(
      await local.carryAcceptedChangeIntoFile(db, {
        documentId: "doc-1",
        proposal: { id: "proposal", bytes: Buffer.from("x") },
        decidedEditId: "e1",
      }),
    ).toBe("not_a_file");

    expect(calls).toEqual([]);
  });

  // Without the record, accepting could not tell a file changed in another
  // program from one that was not: the proposal is not made.
  it("is not made when what the file said cannot be recorded", async () => {
    const local = await load();
    const { db } = scriptedDb([DOCUMENT(null), { table: "documents", op: "update", error: FAILED }]);

    await expect(
      local.noteProposalBase(db, "doc-1", { storagePath: KEY, sha256: sha("original") }),
    ).rejects.toThrow("recording what the file said");
  });
});

describe("a proposal about to be published", () => {
  const SOURCE = () => ({ versionId: "file-version", storagePath: KEY, sha256: sha("as the review read it") });

  // Recorded first: a proposal is then never published without the record.
  it("records what the file said before it is published, and can put the earlier record back", async () => {
    const local = await load();
    const { db, calls, done } = scriptedDb([
      DOCUMENT(sha("original"), "file-version"),
      { table: "documents", op: "update" },
      { table: "documents", op: "update" },
    ]);

    const putBack = await local.noteProposalBaseAhead(db, "doc-1", SOURCE());
    expect(calls[1].payload).toEqual({ local_edit_base_sha256: sha("as the review read it") });

    await putBack!();
    expect(calls[2].payload).toEqual({ local_edit_base_sha256: sha("original") });
    done();
  });

  it("is refused when the record cannot be written", async () => {
    const local = await load();
    const { db } = scriptedDb([DOCUMENT(null, "file-version"), { table: "documents", op: "update", error: FAILED }]);

    await expect(local.noteProposalBaseAhead(db, "doc-1", SOURCE())).rejects.toThrow("recording what the file said");
  });

  it("says so when the earlier record cannot be put back", async () => {
    const local = await load();
    const { db } = scriptedDb([
      DOCUMENT(null, "file-version"),
      { table: "documents", op: "update" },
      { table: "documents", op: "update", error: FAILED },
    ]);

    const putBack = await local.noteProposalBaseAhead(db, "doc-1", SOURCE());
    await expect(putBack!()).rejects.toThrow("putting back what the file said");
  });

  it("records nothing for a proposal made on top of another", async () => {
    const local = await load();
    const { db, calls } = scriptedDb([DOCUMENT(sha("original"))]);

    expect(
      await local.noteProposalBaseAhead(db, "doc-1", {
        versionId: "proposal", storagePath: "edits/a.docx", sha256: sha("first proposal"),
      }),
    ).toBeNull();
    expect(calls).toHaveLength(1);
  });

  // Another review published its proposal first. This one read the file
  // later, and is about to be refused: its reading must not replace the
  // record the shown proposal is checked against.
  it("records nothing once another proposal is what the document shows", async () => {
    const local = await load();
    const { db, calls } = scriptedDb([DOCUMENT(sha("as the winner read it"), "proposal")]);

    expect(await local.noteProposalBaseAhead(db, "doc-1", SOURCE())).toBeNull();
    expect(calls).toHaveLength(1);
  });
});

describe("a write the disk refused", () => {
  it("is known for a held file whether or not storage wrapped what the disk said", async () => {
    const local = await load();
    const busy = Object.assign(new Error("resource busy or locked"), { code: "EBUSY" });

    expect(local.isHeldFileError(busy)).toBe(true);
    expect(local.isHeldFileError(new Error("Object storage copy failed", { cause: busy }))).toBe(true);
    expect(local.isHeldFileError(new Error("outer", { cause: new Error("inner", { cause: busy }) }))).toBe(true);
    expect(local.isHeldFileError(new Error("Object storage copy failed", { cause: new Error("no such bucket") }))).toBe(false);
    expect(local.isHeldFileError(Object.assign(new Error("no space"), { code: "ENOSPC" }))).toBe(false);
    expect(local.isHeldFileError(null)).toBe(false);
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
  const accept = (local: Awaited<ReturnType<typeof load>>, db: Parameters<typeof local.localFileInUse>[0], text: string) =>
    local.carryAcceptedChangeIntoFile(db, {
      documentId: "doc-1",
      proposal: { id: "proposal", bytes: Buffer.from(text) },
      decidedEditId: "e1",
    });

  it("writes the accepted change into the file and leaves undecided ones out", async () => {
    const local = await load();
    const { db, calls, done } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      // The change being accepted is still undecided in the database; it is
      // not one of those taken back out.
      PENDING({ id: "e1", del_w_id: "d1", ins_w_id: null }, { id: "e2", del_w_id: "d2", ins_w_id: "i2" }),
      { table: "documents", op: "update" },
    ]);

    expect(await accept(local, db, "proposal with one accepted")).toBe("written");

    const written = "proposal with one accepted [reject d2,i2]";
    expect(await fs.readFile(file, "utf8")).toBe(written);
    // The same file, and nothing beside it.
    expect(await fs.readdir(path.dirname(file))).toEqual(["Lease.docx"]);
    expect(lifecycle.updateDocumentVersion).toHaveBeenCalledWith(db, "doc-1", "file-version", {
      content_sha256: sha(written),
      size_bytes: Buffer.byteLength(written),
    });
    expect(calls[3].payload).toMatchObject({ local_edit_base_sha256: sha(written) });
    done();
  });

  // The check made when the request arrived is not the one that counts: the
  // file is read again immediately before it is replaced.
  it("does not write over a file that was saved in another program after the first check", async () => {
    const local = await load();
    const { db, done } = scriptedDb([DOCUMENT(sha("original")), FILE_VERSION, PENDING()]);
    await fs.writeFile(file, "saved in Word a moment ago");

    expect(await accept(local, db, "everything accepted")).toBe("changed");

    expect(await fs.readFile(file, "utf8")).toBe("saved in Word a moment ago");
    expect(lifecycle.updateDocumentVersion).not.toHaveBeenCalled();
    done();
  });

  it("does not write a file whose undecided changes cannot be read", async () => {
    const local = await load();
    const { db } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      { table: "document_edits", error: FAILED },
    ]);

    await expect(accept(local, db, "everything accepted")).rejects.toThrow("reading the undecided changes");

    // Read as "none undecided", every proposed change would have been written.
    expect(await fs.readFile(file, "utf8")).toBe("original");
  });

  // The write happened and recording it failed. Asked again, the file already
  // says it: only the record is made, and it is not called changed.
  it("finishes recording a file it already wrote", async () => {
    const local = await load();
    await fs.writeFile(file, "everything accepted");
    const { db, calls, done } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      PENDING(),
      { table: "documents", op: "update" },
    ]);

    expect(await accept(local, db, "everything accepted")).toBe("written");

    expect(calls[3].payload).toMatchObject({ local_edit_base_sha256: sha("everything accepted") });
    done();
  });

  // The same, when the first try did not get as far as recording anything
  // about the file it wrote: the record still says what the proposal was
  // made from, and the file is still not called changed by someone else.
  it("finishes an accept whose write was never recorded, after a restart too", async () => {
    let local = await load();
    const first = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      PENDING({ id: "e1", del_w_id: "d1", ins_w_id: null }),
      { table: "documents", op: "update", error: FAILED },
    ]);
    await expect(accept(local, first.db, "one accepted")).rejects.toThrow("recording what the file now says");
    expect(await fs.readFile(file, "utf8")).toBe("one accepted");

    // A new process: nothing is remembered but what the database and the file say.
    local = await load();
    const again = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      PENDING({ id: "e1", del_w_id: "d1", ins_w_id: null }),
      { table: "documents", op: "update" },
    ]);
    expect(await accept(local, again.db, "one accepted")).toBe("written");
    expect(again.calls[3].payload).toMatchObject({ local_edit_base_sha256: sha("one accepted") });
    again.done();
  });

  // The write was not recorded, and the person goes on to accept another
  // change. The file says what Mike itself wrote last: nobody else changed it.
  it("does not take its own unrecorded write for a change made in another program", async () => {
    const local = await load();
    const first = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      PENDING({ id: "e1", del_w_id: "d1", ins_w_id: null }, { id: "e2", del_w_id: "d2", ins_w_id: null }),
      { table: "documents", op: "update", error: FAILED },
    ]);
    await expect(accept(local, first.db, "one accepted")).rejects.toThrow("recording what the file now says");

    const other = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      PENDING({ id: "e1", del_w_id: "d1", ins_w_id: null }, { id: "e2", del_w_id: "d2", ins_w_id: null }),
      { table: "documents", op: "update" },
    ]);
    expect(
      await local.carryAcceptedChangeIntoFile(other.db, {
        documentId: "doc-1",
        proposal: { id: "proposal", bytes: Buffer.from("two accepted") },
        decidedEditId: "e2",
      }),
    ).toBe("written");
    expect(await fs.readFile(file, "utf8")).toBe("two accepted [reject d1]");
    other.done();
  });

  it("does not write a file that is gone", async () => {
    const local = await load();
    await fs.rm(file);
    const { db, done } = scriptedDb([DOCUMENT(sha("original")), FILE_VERSION, PENDING()]);

    expect(await accept(local, db, "everything accepted")).toBe("changed");
    done();
  });

  // A proposal is shown, and nothing says what the file said when it was
  // made: the file cannot be shown to be unchanged, so it is not written.
  it("does not write a file nothing was recorded about", async () => {
    const local = await load();
    const { db, done } = scriptedDb([DOCUMENT(null), FILE_VERSION, PENDING()]);

    expect(await accept(local, db, "everything accepted")).toBe("changed");
    expect(await fs.readFile(file, "utf8")).toBe("original");
    done();
  });

  it("is not guessed at when the document cannot be read", async () => {
    const local = await load();
    const { db } = scriptedDb([{ table: "documents", error: FAILED }]);
    await expect(accept(local, db, "everything accepted")).rejects.toThrow("reading the document");
  });

  it("says when what the file now says could not be recorded", async () => {
    const local = await load();
    const { db } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      PENDING(),
      { table: "documents", op: "update", error: FAILED },
    ]);

    await expect(accept(local, db, "everything accepted")).rejects.toThrow("recording what the file now says");
  });

  // Two accepts sent together: each reads the proposal, and the one that
  // read it first holds the other's change only as undecided. Were they to
  // run side by side, the first's file could land last and drop the other's.
  it("writes one at a time for a document, in the order asked", async () => {
    const local = await load();
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));

    const first = local.withLocalDocumentLock("doc-1", async () => {
      order.push("first starts");
      await held;
      order.push("first ends");
    });
    const second = local.withLocalDocumentLock("doc-1", async () => {
      order.push("second starts");
    });
    const other = local.withLocalDocumentLock("doc-2", async () => {
      order.push("another document");
    });
    await other;
    release();
    await Promise.all([first, second]);

    expect(order).toEqual(["first starts", "another document", "first ends", "second starts"]);
  });

  it("lets the next one run after one fails", async () => {
    const local = await load();
    await expect(
      local.withLocalDocumentLock("doc-1", async () => {
        throw new Error("no");
      }),
    ).rejects.toThrow("no");
    expect(await local.withLocalDocumentLock("doc-1", async () => "ran")).toBe("ran");
  });

  it("does nothing for a document that is not a file in a folder", async () => {
    const local = await load();
    const { db, calls } = scriptedDb([
      {
        table: "documents",
        data: { local_storage_key: null, local_path: null, local_edit_base_sha256: null, current_version_id: "v" },
      },
    ]);

    expect(await accept(local, db, "x")).toBe("not_a_file");
    expect(calls).toHaveLength(1);
  });
});

describe("rejecting", () => {
  const E1 = { id: "e1", del_w_id: "d1", ins_w_id: null };
  const E2 = { id: "e2", del_w_id: "d2", ins_w_id: "i2" };
  const reject = (local: Awaited<ReturnType<typeof load>>, db: Parameters<typeof local.localFileInUse>[0]) =>
    local.takeUnrecordedAcceptOutOfFile(db, {
      documentId: "doc-1",
      proposal: { id: "proposal", bytes: Buffer.from("proposal") },
      rejected: Buffer.from("proposal [reject d1]"),
      edit: E1,
    });
  // What an accept of e1 writes while e2 is undecided.
  const ACCEPTED = "proposal [accept d1] [reject d2,i2]";

  it("leaves the file alone, as it never held the change", async () => {
    const local = await load();
    const { db, done } = scriptedDb([DOCUMENT(sha("original")), FILE_VERSION, PENDING(E1, E2)]);

    expect(await reject(local, db)).toBe("not_a_file");

    expect(await fs.readFile(file, "utf8")).toBe("original");
    expect(lifecycle.updateDocumentVersion).not.toHaveBeenCalled();
    done();
  });

  // An accept of this change wrote the file and then failed (the proposal
  // could not be stored, say), so the change is still undecided. Rejecting it
  // must not leave it in the file.
  it("takes the change back out of a file an unfinished accept wrote it into", async () => {
    const local = await load();
    await fs.writeFile(file, ACCEPTED);
    const { db, calls, done } = scriptedDb([
      DOCUMENT(sha(ACCEPTED)),
      FILE_VERSION,
      PENDING(E1, E2),
      { table: "documents", op: "update" },
    ]);

    expect(await reject(local, db)).toBe("written");

    const without = "proposal [reject d1] [reject d2,i2]";
    expect(await fs.readFile(file, "utf8")).toBe(without);
    expect(calls[3].payload).toMatchObject({ local_edit_base_sha256: sha(without) });
    expect(lifecycle.updateDocumentVersion).toHaveBeenCalledWith(db, "doc-1", "file-version", {
      content_sha256: sha(without),
      size_bytes: Buffer.byteLength(without),
    });
    done();
  });

  // The accept did not even get to record what it wrote: the file is known
  // by what it says, not by the record.
  it("does so when nothing was recorded about the accept's write", async () => {
    const local = await load();
    await fs.writeFile(file, ACCEPTED);
    const { db, done } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      PENDING(E1, E2),
      { table: "documents", op: "update" },
    ]);

    expect(await reject(local, db)).toBe("written");
    expect(await fs.readFile(file, "utf8")).toBe("proposal [reject d1] [reject d2,i2]");
    done();
  });

  it("does not touch a file that says anything else", async () => {
    const local = await load();
    await fs.writeFile(file, "saved in Word");
    const { db, done } = scriptedDb([DOCUMENT(sha("original")), FILE_VERSION, PENDING(E1, E2)]);

    expect(await reject(local, db)).toBe("not_a_file");
    expect(await fs.readFile(file, "utf8")).toBe("saved in Word");
    done();
  });

  it("says when the file is held and the change could not be taken out", async () => {
    const local = await load();
    await fs.writeFile(file, ACCEPTED);
    const storage = await import("../../../lib/storage.js");
    const upload = vi
      .spyOn(storage, "uploadFile")
      .mockRejectedValue(Object.assign(new Error("resource busy or locked"), { code: "EBUSY" }));
    const { db, done } = scriptedDb([DOCUMENT(sha(ACCEPTED)), FILE_VERSION, PENDING(E1, E2)]);

    expect(await reject(local, db)).toBe("in_use");
    expect(await fs.readFile(file, "utf8")).toBe(ACCEPTED);
    upload.mockRestore();
    done();
  });

  it("does nothing when the proposal is the file itself", async () => {
    const local = await load();
    const { db, done } = scriptedDb([DOCUMENT(null, "file-version"), FILE_VERSION]);

    expect(
      await local.takeUnrecordedAcceptOutOfFile(db, {
        documentId: "doc-1",
        proposal: { id: "file-version", bytes: Buffer.from("the file") },
        rejected: Buffer.from("the file [reject d1]"),
        edit: E1,
      }),
    ).toBe("not_a_file");
    done();
  });
});

describe("closing a proposal", () => {
  const close = (local: Awaited<ReturnType<typeof load>>, db: Parameters<typeof local.localFileInUse>[0]) =>
    local.closeProposalIfDecided(db, { documentId: "doc-1", userId: "user-1" });

  it("makes the file the document again once nothing is left to decide, with no version left", async () => {
    const local = await load();
    const { db, calls, done } = scriptedDb(
      CLOSING([
        { id: "proposal", version_number: 3 },
        { id: "earlier-proposal", version_number: 2 },
      ]),
    );

    const shown = await close(local, db);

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
    // The file is not written by closing.
    expect(await fs.readFile(file, "utf8")).toBe("original");
    done();
  });

  it("leaves everything as it is while a change is undecided", async () => {
    const local = await load();
    const { db, done } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      { table: "document_versions", data: [{ id: "proposal", version_number: 2 }] },
      PENDING({ id: "e2", del_w_id: "d2", ins_w_id: null }),
    ]);

    expect(await close(local, db)).toBeNull();
    expect(lifecycle.activateDocumentVersion).not.toHaveBeenCalled();
    done();
  });

  // An unreadable list is not an empty one.
  it("does not close when the undecided changes cannot be read", async () => {
    const local = await load();
    const { db } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      { table: "document_versions", data: [{ id: "proposal", version_number: 2 }] },
      { table: "document_edits", error: FAILED },
    ]);

    await expect(close(local, db)).rejects.toThrow("reading the undecided changes");
    expect(lifecycle.activateDocumentVersion).not.toHaveBeenCalled();
  });

  // Showing the file again did not happen (its version went away): the
  // proposals are all there is to show, and they stay.
  it("keeps the proposals when the file could not be shown again", async () => {
    const local = await load();
    lifecycle.activateDocumentVersion.mockResolvedValueOnce({ activated: false, error: null });
    const { db, calls } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      { table: "document_versions", data: [{ id: "proposal", version_number: 2 }] },
      PENDING(),
    ]);

    await expect(close(local, db)).rejects.toThrow("showing the file again");
    expect(calls.some((call) => call.op === "rpc")).toBe(false);
  });

  // The proposals to remove are listed before the undecided changes are
  // counted. One published after that is in neither reading, and is kept.
  it("removes only the proposals it listed before finding nothing undecided", async () => {
    const local = await load();
    const { db, calls, done } = scriptedDb(CLOSING([{ id: "proposal", version_number: 2 }]));

    await close(local, db);

    const listed = calls.findIndex((call) => call.table === "document_versions" && call.filters.some(([, column]) => column === "source"));
    const counted = calls.findIndex((call) => call.table === "document_edits");
    expect(listed).toBeGreaterThan(-1);
    expect(listed).toBeLessThan(counted);
    expect(calls.filter((call) => call.op === "rpc")).toHaveLength(1);
    done();
  });

  // An assistant's version from before the document was put in its folder is
  // the document's history, not a proposal on this file.
  it("keeps an assistant's version made before the file was the document", async () => {
    const local = await load();
    const { db, calls, done } = scriptedDb([
      DOCUMENT(sha("original")),
      { table: "document_versions", data: [{ id: "file-version", filename: "Lease.docx", version_number: 4 }] },
      {
        table: "document_versions",
        data: [
          { id: "old-assistant-version", version_number: 2 },
          { id: "proposal", version_number: 5 },
        ],
      },
      PENDING(),
      { rpc: "delete_document_version", data: { deleted_version_id: "proposal" } },
      { table: "documents", op: "update" },
    ]);

    await close(local, db);

    expect(calls.filter((call) => call.op === "rpc").map((call) => (call.args as { p_version_id: string }).p_version_id)).toEqual(["proposal"]);
    done();
  });

  // A close that stopped after showing the file is finished by asking again.
  it("finishes a close that was cut short", async () => {
    const local = await load();
    const { db, done } = scriptedDb(CLOSING([{ id: "proposal", version_number: 2 }], "file-version"));

    expect(await close(local, db)).toMatchObject({ versionId: "file-version" });
    expect(lifecycle.activateDocumentVersion).not.toHaveBeenCalled();
    done();
  });

  it("does not replace a version the person put there themselves", async () => {
    const local = await load();
    const { db, done } = scriptedDb([
      DOCUMENT(sha("original"), "uploaded-by-hand"),
      FILE_VERSION,
      { table: "document_versions", data: [] },
      PENDING(),
    ]);

    expect(await close(local, db)).toBeNull();
    expect(lifecycle.activateDocumentVersion).not.toHaveBeenCalled();
    done();
  });
});

describe("saving the proposal as a copy", () => {
  const COPY = "Lease (Mike's edits).docx";
  const steps = () => [
    DOCUMENT(sha("original")),
    FILE_VERSION,
    PENDING({ id: "e1", del_w_id: "d1", ins_w_id: null }),
    { table: "document_versions", data: { storage_path: "edits/proposal.docx" } },
    { table: "document_edits", op: "update" },
    ...CLOSING([{ id: "proposal", version_number: 2 }]),
  ];
  const save = (local: Awaited<ReturnType<typeof load>>, db: Parameters<typeof local.localFileInUse>[0]) =>
    local.saveProposalAsCopy(db, {
      documentId: "doc-1",
      userId: "user-1",
      proposal: { id: "proposal", storagePath: "edits/proposal.docx", bytes: Buffer.from("proposal") },
    });
  const folder = () => fs.readdir(path.dirname(file));

  it("writes a new file beside the original and leaves the original as it is", async () => {
    const local = await load();
    await fs.writeFile(file, "edited in Word since");
    const { db, calls, done } = scriptedDb(steps());

    const result = await save(local, db);

    expect(result).toEqual({ ok: true, filename: COPY, acceptedEditIds: ["e1"] });
    expect(await fs.readFile(file, "utf8")).toBe("edited in Word since");
    expect(await fs.readFile(path.join(path.dirname(file), COPY), "utf8")).toBe("proposal [accept d1]");
    // Only the changes that are in the copy are recorded as decided.
    expect(calls[4].payload).toMatchObject({ status: "accepted" });
    expect(calls[4].filters).toEqual(
      expect.arrayContaining([
        ["in", "id", ["e1"]],
        ["eq", "status", "pending"],
      ]),
    );
    expect(lifecycle.activateDocumentVersion).toHaveBeenCalledWith(db, "doc-1", "file-version");
    done();
  });

  it("numbers the copy when one is already there", async () => {
    const local = await load();
    await fs.writeFile(path.join(path.dirname(file), COPY), "an earlier copy");
    const { db } = scriptedDb(steps());

    const result = await save(local, db);

    expect(result).toMatchObject({ ok: true, filename: "Lease (Mike's edits) (2).docx" });
    expect(await fs.readFile(path.join(path.dirname(file), COPY), "utf8")).toBe("an earlier copy");
  });

  // A change proposed while the copy was being written is not in the copy.
  // It stays undecided, so the proposal stays open and it can still be seen.
  it("leaves a change proposed meanwhile undecided, and the proposal open", async () => {
    const local = await load();
    const { db, calls, done } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      PENDING({ id: "e1", del_w_id: "d1", ins_w_id: null }),
      { table: "document_versions", data: { storage_path: "edits/proposal.docx" } },
      { table: "document_edits", op: "update" },
      DOCUMENT(sha("original")),
      FILE_VERSION,
      { table: "document_versions", data: [{ id: "proposal", version_number: 2 }] },
      PENDING({ id: "e2", del_w_id: "d9", ins_w_id: null }),
    ]);

    const result = await save(local, db);

    expect(result).toMatchObject({ ok: true, acceptedEditIds: ["e1"] });
    expect(calls.some((call) => call.op === "rpc")).toBe(false);
    expect(lifecycle.activateDocumentVersion).not.toHaveBeenCalled();
    done();
  });

  // The proposal was replaced while the copy was written: the copy is not of
  // what is proposed now. It is taken back and nothing is recorded.
  it("takes the copy back when the proposal is no longer the one copied", async () => {
    const local = await load();
    const { db, calls, done } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      PENDING({ id: "e1", del_w_id: "d1", ins_w_id: null }),
      { table: "document_versions", data: { storage_path: "edits/a-newer-proposal.docx" } },
    ]);

    expect(await save(local, db)).toEqual({ ok: false, kind: "changed" });

    expect(await folder()).toEqual(["Lease.docx"]);
    expect(calls.some((call) => call.op === "update")).toBe(false);
    done();
  });

  it("takes the copy back when its changes were not recorded", async () => {
    const local = await load();
    const { db, calls, done } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      PENDING({ id: "e1", del_w_id: "d1", ins_w_id: null }),
      { table: "document_versions", data: { storage_path: "edits/proposal.docx" } },
      { table: "document_edits", op: "update", error: FAILED },
      // Read back: none of them is accepted.
      { table: "document_edits", data: [] },
    ]);

    await expect(save(local, db)).rejects.toThrow("recording the copy's changes");
    expect(await folder()).toEqual(["Lease.docx"]);
    expect(calls[5].filters).toEqual(
      expect.arrayContaining([
        ["in", "id", ["e1"]],
        ["eq", "status", "accepted"],
      ]),
    );
    done();
  });

  // The answer to the update was lost after it was made. The changes are on
  // record as accepted, so the copy that holds them stays.
  it("keeps the copy when the update failed to answer but was made", async () => {
    const local = await load();
    const { db, done } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      PENDING({ id: "e1", del_w_id: "d1", ins_w_id: null }),
      { table: "document_versions", data: { storage_path: "edits/proposal.docx" } },
      { table: "document_edits", op: "update", error: FAILED },
      { table: "document_edits", data: [{ id: "e1", del_w_id: "d1", ins_w_id: null }] },
      ...CLOSING([{ id: "proposal", version_number: 2 }]),
    ]);

    expect(await save(local, db)).toEqual({ ok: true, filename: COPY, acceptedEditIds: ["e1"] });
    expect(await fs.readFile(path.join(path.dirname(file), COPY), "utf8")).toBe("proposal [accept d1]");
    done();
  });

  // Unknown twice over. A copy too many can be deleted by hand; a decision
  // on record with no file behind it cannot be put right.
  it("keeps the copy when it cannot be read whether its changes were recorded", async () => {
    const local = await load();
    const { db, done } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      PENDING({ id: "e1", del_w_id: "d1", ins_w_id: null }),
      { table: "document_versions", data: { storage_path: "edits/proposal.docx" } },
      { table: "document_edits", op: "update", error: FAILED },
      { table: "document_edits", error: FAILED },
    ]);

    await expect(save(local, db)).rejects.toThrow("recording the copy's changes");
    expect(await folder()).toEqual([COPY, "Lease.docx"].sort());
    done();
  });

  // Another program put its own file under the copy's name after the copy
  // was made. Taking the copy back goes by the file, not the name.
  it("does not remove a file that replaced its copy", async () => {
    const local = await load();
    const copy = path.join(path.dirname(file), COPY);
    const { db, done } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      PENDING({ id: "e1", del_w_id: "d1", ins_w_id: null }),
      { table: "document_versions", data: { storage_path: "edits/a-newer-proposal.docx" } },
    ]);
    const realOpen = fs.open.bind(fs);
    const open = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      if (args[1] === "wx") {
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          // Saved over by replacing the name with a new file, as editors do.
          await fs.writeFile(`${copy}.tmp`, "someone else's file");
          await fs.rename(`${copy}.tmp`, copy);
        };
      }
      return handle;
    });

    expect(await save(local, db)).toEqual({ ok: false, kind: "changed" });
    open.mockRestore();

    expect(await fs.readFile(copy, "utf8")).toBe("someone else's file");
    done();
  });

  // The disk filled, or the folder went away, part of the way through.
  it("leaves no half-written copy behind when the write fails", async () => {
    const local = await load();
    const { db } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      PENDING({ id: "e1", del_w_id: "d1", ins_w_id: null }),
    ]);
    const realOpen = fs.open.bind(fs);
    const open = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await realOpen(...args);
      if (args[1] === "wx") {
        handle.writeFile = async () => {
          await fs.writeFile(String(args[0]), "half a docu");
          throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        };
      }
      return handle;
    });

    await expect(save(local, db)).rejects.toThrow("no space left");
    open.mockRestore();

    expect(await folder()).toEqual(["Lease.docx"]);
  });

  // "wx" failing means the file was someone else's: it is not removed.
  it("does not remove a file it did not create", async () => {
    const local = await load();
    const { db } = scriptedDb([
      DOCUMENT(sha("original")),
      FILE_VERSION,
      PENDING({ id: "e1", del_w_id: "d1", ins_w_id: null }),
    ]);
    const realOpen = fs.open.bind(fs);
    const open = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      // Another program makes the same name between the listing and the open.
      if (args[1] === "wx") await fs.writeFile(String(args[0]), "someone else's file");
      return realOpen(...args);
    });

    await expect(save(local, db)).rejects.toMatchObject({ code: "EEXIST" });
    open.mockRestore();

    expect(await fs.readFile(path.join(path.dirname(file), COPY), "utf8")).toBe("someone else's file");
  });

  it("says so when nothing is proposed", async () => {
    const local = await load();
    const { db } = scriptedDb([DOCUMENT(null), FILE_VERSION]);

    const result = await local.saveProposalAsCopy(db, {
      documentId: "doc-1",
      userId: "user-1",
      proposal: { id: "file-version", storagePath: KEY, bytes: Buffer.from("the file itself") },
    });

    expect(result).toEqual({ ok: false, kind: "nothing_proposed" });
  });
});
