/**
 * Assistant edits to a document that is a file in the person's own folder
 * (the desktop app; see lib/storage/filesystem.ts for how a file stands
 * behind a storage key).
 *
 * The assistant's edit is a proposal: a tracked-changes copy the app shows.
 * The file is not touched until the person accepts a change, and then it is
 * the same file that changes. No version is made and no copy is left: once
 * every proposed change is decided, the proposal is removed and the document
 * is its file again.
 *
 * A file changed in another program after the proposal was made is never
 * overwritten. Accepting is refused, and the person can keep the proposal as
 * a copy beside the original instead.
 *
 * Everything here that decides on a proposal runs one at a time for a
 * document (`withLocalDocumentLock`): the desktop app is one backend process,
 * so two accepts cannot write the file out of order, and a proposal cannot be
 * made while another is being closed. A step the database fails is thrown,
 * never read as "nothing there": a missed read here would write a file from
 * half of what is known.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { resolveDocxRevisions } from "../../lib/docxEditEngine";
import { contentSha256 } from "../../lib/documentVersions";
import { freeName, nameKey } from "../../lib/localFileNames";
import { reportError } from "../../lib/observability/sentry";
import { downloadFile, localFilePath, uploadFile } from "../../lib/storage";
import { type Db } from "../../lib/supabase";
import { captureInlineDocumentCleanup, completeInlineDocumentCleanup } from "./documents.cleanupJobs";
import { activateDocumentVersion, updateDocumentVersion } from "./documents.lifecycle";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export const FILE_CHANGED_ON_DISK = "file_changed_on_disk";
export const FILE_IN_USE = "file_in_use";

type LocalDocument = {
  local_storage_key: string | null;
  local_path: string | null;
  local_edit_base_sha256: string | null;
  current_version_id: string | null;
};

type FileVersion = { id: string; filename: string | null; version_number: number | null };

type PendingEdit = { id: string; del_w_id: string | null; ins_w_id: string | null };

/** Only the desktop app keeps documents as files; everywhere else nothing here asks the database anything. */
const localFiles = () => process.env.MIKE_LOCAL_FILES === "1";

function failed(step: string, cause: unknown): Error {
  return new Error(`local file: ${step} failed`, { cause });
}

const queues = new Map<string, Promise<unknown>>();

/**
 * Run `work` when nothing else is deciding on, proposing for or saving this
 * document's file in this process. Outside the desktop app it runs at once.
 */
export async function withLocalDocumentLock<T>(documentId: string, work: () => Promise<T>): Promise<T> {
  if (!localFiles()) return work();
  const before = queues.get(documentId) ?? Promise.resolve();
  const mine = before.then(work, work);
  const tail = mine.catch(() => {});
  queues.set(documentId, tail);
  try {
    return await mine;
  } finally {
    if (queues.get(documentId) === tail) queues.delete(documentId);
  }
}

async function localDocument(db: Db, documentId: string): Promise<LocalDocument | null> {
  if (!localFiles()) return null;
  const { data, error } = await db
    .from("documents")
    .select("local_storage_key, local_path, local_edit_base_sha256, current_version_id")
    .eq("id", documentId)
    .maybeSingle();
  if (error) throw failed("reading the document", error);
  const row = data as LocalDocument | null;
  return row?.local_storage_key ? row : null;
}

/** The version that is the file on disk. */
async function fileVersionOf(db: Db, documentId: string, key: string): Promise<FileVersion | null> {
  const { data, error } = await db
    .from("document_versions")
    .select("id, filename, version_number")
    .eq("document_id", documentId)
    .eq("storage_path", key)
    .is("deleted_at", null)
    .limit(1);
  if (error) throw failed("reading the file's version", error);
  return ((data ?? []) as FileVersion[])[0] ?? null;
}

/** The proposed changes nobody has decided yet. Thrown when they cannot be read: unknown is not none. */
async function pendingEdits(db: Db, documentId: string): Promise<PendingEdit[]> {
  const { data, error } = await db
    .from("document_edits")
    .select("id, del_w_id, ins_w_id")
    .eq("document_id", documentId)
    .eq("status", "pending");
  if (error) throw failed("reading the undecided changes", error);
  return (data ?? []) as PendingEdit[];
}

function revisionIds(edits: readonly PendingEdit[]): string[] {
  const ids: string[] = [];
  for (const row of edits) {
    for (const id of [row.del_w_id, row.ins_w_id]) if (id) ids.push(id);
  }
  return ids;
}

/**
 * Whether the version at `storagePath` is the person's own file, for a save
 * that replaces a version's bytes (the editor): such a save goes into the
 * file, under the same key, rather than to a new place beside it.
 */
export async function isLocalFileVersion(db: Db, documentId: string, storagePath: string): Promise<boolean> {
  const document = await localDocument(db, documentId);
  return document?.local_storage_key === storagePath;
}

/**
 * A proposal is being made from `source`. If that is the file itself,
 * remember what the file said, to compare against when a change is accepted.
 * A proposal made on top of an earlier one keeps the earlier one's record.
 *
 * Thrown when the record cannot be written: a proposal without it could not
 * tell a file changed in another program from one that was not.
 */
export async function noteProposalBase(
  db: Db,
  documentId: string,
  source: { storagePath: string; sha256: string },
): Promise<void> {
  const document = await localDocument(db, documentId);
  if (!document || document.local_storage_key !== source.storagePath) return;
  const { error } = await db
    .from("documents")
    .update({ local_edit_base_sha256: source.sha256 })
    .eq("id", documentId);
  if (error) throw failed("recording what the file said", error);
}

/**
 * The same record, made before a proposal is published rather than after, so
 * that a proposal is never published without it: thrown when it cannot be
 * written, and the caller then does not publish.
 *
 * Returns how to put the earlier record back, for a publication that turns
 * out not to have happened; null when there was nothing to record. Call it,
 * and publish, inside `withLocalDocumentLock`: nothing else can then read the
 * record in between.
 *
 * Nothing is recorded when the document no longer shows the version the
 * proposal was made from: another proposal was published first, this one
 * will not be, and the record is that other proposal's.
 */
export async function noteProposalBaseAhead(
  db: Db,
  documentId: string,
  source: { versionId: string; storagePath: string; sha256: string },
): Promise<(() => Promise<void>) | null> {
  const document = await localDocument(db, documentId);
  if (!document || document.local_storage_key !== source.storagePath) return null;
  if (document.current_version_id !== source.versionId) return null;
  const earlier = document.local_edit_base_sha256;
  const { error } = await db
    .from("documents")
    .update({ local_edit_base_sha256: source.sha256 })
    .eq("id", documentId);
  if (error) throw failed("recording what the file said", error);
  return async () => {
    const back = await db.from("documents").update({ local_edit_base_sha256: earlier }).eq("id", documentId);
    if (back.error) throw failed("putting back what the file said", back.error);
  };
}

const HELD = new Set(["EBUSY", "EPERM", "EACCES"]);

/**
 * Whether a write failed because another program holds the file, or it is
 * read-only. Storage wraps what the disk said (`StorageOperationError`), so
 * the code is looked for on the error and on what caused it.
 */
export function isHeldFileError(error: unknown): boolean {
  let at: unknown = error;
  for (let depth = 0; depth < 4 && at && typeof at === "object"; depth++) {
    if (HELD.has((at as NodeJS.ErrnoException).code ?? "")) return true;
    at = (at as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Whether the document's file cannot be written just now. Word on Windows
 * holds a document it has open, and a file can be marked read-only; either
 * way the accepted change waits rather than being recorded and not written.
 */
export async function localFileInUse(db: Db, documentId: string): Promise<boolean> {
  const document = await localDocument(db, documentId);
  if (!document) return false;
  const file = localFilePath(document.local_storage_key!) ?? document.local_path;
  if (!file) return false;
  try {
    const handle = await fs.open(file, "r+");
    await handle.close();
    return false;
  } catch (error) {
    return isHeldFileError(error);
  }
}

/**
 * - `not_a_file`: the document is not a file in a folder, or the proposal is
 *   itself that file; there is nothing to carry.
 * - `written`: the file now holds every change accepted so far.
 * - `changed`: the file no longer says what the proposal was made from.
 * - `in_use`: another program holds the file.
 */
export type CarryOutcome = "not_a_file" | "written" | "changed" | "in_use";

/**
 * What this process last wrote into each document's file. A file that still
 * says it was not changed by anyone else, even when the record of the write
 * (`local_edit_base_sha256`) could not be made.
 */
const lastWritten = new Map<string, string>();

/** The proposal as a file: everything decided, and nothing that is still only proposed. */
async function withoutUndecided(proposal: Buffer, undecided: readonly PendingEdit[]): Promise<Buffer> {
  const ids = revisionIds(undecided);
  return ids.length > 0 ? Buffer.from((await resolveDocxRevisions(proposal, ids, "reject")).bytes) : proposal;
}

/** Write `bytes` into the person's file and record what it now says. */
async function writeIntoFile(
  db: Db,
  args: { documentId: string; key: string; fileVersionId: string; bytes: Buffer; alreadyThere: boolean },
): Promise<"written" | "in_use"> {
  const { bytes } = args;
  const sha256 = contentSha256(bytes);
  if (!args.alreadyThere) {
    const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    try {
      // Through the key, so the write lands in the person's file, whole or not at all.
      await uploadFile(args.key, body, DOCX);
    } catch (error) {
      if (isHeldFileError(error)) return "in_use";
      throw error;
    }
    lastWritten.set(args.documentId, sha256);
  }
  // First what the next accept compares the file with: were it missed, the
  // file just written would look changed by someone else.
  const noted = await db
    .from("documents")
    .update({ local_edit_base_sha256: sha256, updated_at: new Date().toISOString() })
    .eq("id", args.documentId);
  if (noted.error) throw failed("recording what the file now says", noted.error);
  const { error } = await updateDocumentVersion(db, args.documentId, args.fileVersionId, {
    content_sha256: sha256,
    size_bytes: bytes.byteLength,
  });
  if (error) throw failed("recording the accepted change", error);
  return "written";
}

/**
 * A change has been accepted in the proposal (`proposal.bytes` is the
 * proposal with it applied). Write the file: everything accepted so far, and
 * nothing that is still only proposed.
 *
 * Call this before the change is recorded as accepted. If the file cannot be
 * written, or a later step fails, the change stays undecided and asking
 * again finishes it: the same proposal always makes the same file, so a file
 * that already says what is about to be written is an earlier try's, and
 * only the record is left to make.
 *
 * The file is read once more here and compared with what the proposal was
 * made from, immediately before it is replaced. Another program can still
 * save between that read and the replacement (the two cannot be made one
 * step); what is left of that window is the time the write itself takes.
 */
export async function carryAcceptedChangeIntoFile(
  db: Db,
  args: { documentId: string; proposal: { id: string; bytes: Buffer }; decidedEditId: string },
): Promise<CarryOutcome> {
  const document = await localDocument(db, args.documentId);
  if (!document) return "not_a_file";
  const key = document.local_storage_key!;
  const fileVersion = await fileVersionOf(db, args.documentId, key);
  if (!fileVersion || fileVersion.id === args.proposal.id) return "not_a_file";

  // The undecided changes are taken back out of the file's copy.
  const bytes = await withoutUndecided(
    args.proposal.bytes,
    (await pendingEdits(db, args.documentId)).filter((edit) => edit.id !== args.decidedEditId),
  );
  const onDisk = await downloadFile(key);
  const says = onDisk ? contentSha256(onDisk) : null;
  const alreadyThere = says === contentSha256(bytes);
  // Anything but what the proposal was made from, or what Mike itself wrote
  // last, is someone else's and is not written over. So is a file nothing
  // was recorded about: it cannot be shown to be unchanged.
  if (
    !alreadyThere &&
    (!says || (says !== document.local_edit_base_sha256 && says !== lastWritten.get(args.documentId)))
  ) {
    return "changed";
  }
  return writeIntoFile(db, { documentId: args.documentId, key, fileVersionId: fileVersion.id, bytes, alreadyThere });
}

/**
 * A change is being rejected. Normally the file never held it and nothing
 * here touches the file. But an accept of this same change may have written
 * the file and then failed before it was recorded, which leaves the change
 * undecided and in the file; rejecting it then has to take it out again, or
 * the file would keep a change its own record says was refused.
 *
 * That state is recognised by the file itself: it says exactly what the
 * accept would have written (the proposal with this change applied and the
 * rest taken out). Then, and only then, the file is written again without
 * the change. Call this before the rejection is recorded.
 *
 * - `not_a_file`: nothing to do, which includes a file that holds no such
 *   unrecorded accept.
 * - `written`: the change was taken out of the file.
 * - `in_use`: another program holds the file, so it could not be.
 */
export async function takeUnrecordedAcceptOutOfFile(
  db: Db,
  args: {
    documentId: string;
    /** The stored proposal, which still holds the change as a proposal. */
    proposal: { id: string; bytes: Buffer };
    /** The proposal with the change rejected. */
    rejected: Buffer;
    edit: { id: string; del_w_id: string | null; ins_w_id: string | null };
  },
): Promise<Exclude<CarryOutcome, "changed">> {
  const document = await localDocument(db, args.documentId);
  if (!document) return "not_a_file";
  const key = document.local_storage_key!;
  const fileVersion = await fileVersionOf(db, args.documentId, key);
  if (!fileVersion || fileVersion.id === args.proposal.id) return "not_a_file";
  const onDisk = await downloadFile(key);
  if (!onDisk) return "not_a_file";

  const others = (await pendingEdits(db, args.documentId)).filter((edit) => edit.id !== args.edit.id);
  const accepted = await resolveDocxRevisions(args.proposal.bytes, revisionIds([args.edit]), "accept");
  if (!accepted.found) return "not_a_file";
  const held = await withoutUndecided(Buffer.from(accepted.bytes), others);
  if (contentSha256(onDisk) !== contentSha256(held)) return "not_a_file";

  return writeIntoFile(db, {
    documentId: args.documentId,
    key,
    fileVersionId: fileVersion.id,
    bytes: await withoutUndecided(args.rejected, others),
    alreadyThere: false,
  });
}

/**
 * Accepts that are in the person's file and in the proposal, and that the
 * database then refused to record. The change is still "undecided" on
 * record, and the stored proposal no longer shows it as a proposal, so a
 * rejection could neither be told from the file nor undo it: until the
 * accept is recorded, rejecting that change is refused. Kept by this process
 * only; see the note in documents.edits.ts on what a restart leaves.
 */
const unrecordedAccepts = new Set<string>();
export const unrecordedAccept = {
  note: (editId: string) => void unrecordedAccepts.add(editId),
  recorded: (editId: string) => void unrecordedAccepts.delete(editId),
  awaits: (editId: string) => unrecordedAccepts.has(editId),
};

export type ShownVersion = {
  versionId: string;
  storagePath: string;
  filename: string | null;
  versionNumber: number | null;
};

/**
 * When nothing is left to decide, make the file the document again and
 * remove the proposals. Returns the version the document now shows when that
 * changed, and null when something is still undecided or nothing was open.
 *
 * Safe to ask again: a close that was cut short is finished by the next call.
 */
export async function closeProposalIfDecided(
  db: Db,
  args: { documentId: string; userId: string },
): Promise<ShownVersion | null> {
  const document = await localDocument(db, args.documentId);
  if (!document) return null;
  const key = document.local_storage_key!;
  const fileVersion = await fileVersionOf(db, args.documentId, key);
  if (!fileVersion) return null;

  // The proposals there are now, read before the undecided changes: one
  // published after this is not in the list, and so is never removed here.
  const listed = await db
    .from("document_versions")
    .select("id, version_number")
    .eq("document_id", args.documentId)
    .eq("source", "assistant_edit")
    .is("deleted_at", null);
  if (listed.error) throw failed("listing the proposals", listed.error);
  const proposals = ((listed.data ?? []) as { id: string; version_number?: number | null }[])
    // A proposal is made of the file, so it is numbered after the file's
    // version. An assistant's version from before the document was a file is
    // the document's history, and stays.
    .filter(
      (row) =>
        row.id !== fileVersion.id &&
        (typeof row.version_number !== "number" ||
          typeof fileVersion.version_number !== "number" ||
          row.version_number > fileVersion.version_number),
    )
    .map((row) => row.id);
  if ((await pendingEdits(db, args.documentId)).length > 0) return null;

  const shown = document.current_version_id;
  if (shown !== fileVersion.id) {
    // Something else is shown that is not one of these proposals (a version
    // the person uploaded, say): it is not this code's to replace.
    if (!shown || !proposals.includes(shown)) return null;
    const { activated, error } = await activateDocumentVersion(db, args.documentId, fileVersion.id);
    if (error) throw failed("showing the file again", error);
    // The file's version went away meanwhile. The proposals stay: they are
    // all there is to show.
    if (!activated) throw failed("showing the file again", new Error("the file's version is not live"));
  } else if (proposals.length === 0 && !document.local_edit_base_sha256) {
    return null;
  }

  for (const proposal of proposals) {
    const keys = await captureInlineDocumentCleanup(db, { versionIds: [proposal] });
    const removed = await db.rpc("delete_document_version", {
      p_document_id: args.documentId,
      p_version_id: proposal,
      p_actor_id: args.userId,
    });
    if (!removed.error && removed.data?.deleted_version_id) await completeInlineDocumentCleanup(db, keys);
  }
  const cleared = await db
    .from("documents")
    .update({ local_edit_base_sha256: null, updated_at: new Date().toISOString() })
    .eq("id", args.documentId);
  if (cleared.error) throw failed("closing the proposal", cleared.error);
  lastWritten.delete(args.documentId);
  if (shown === fileVersion.id && proposals.length === 0) return null;
  return {
    versionId: fileVersion.id,
    storagePath: key,
    filename: fileVersion.filename,
    versionNumber: fileVersion.version_number,
  };
}

export type SaveCopyResult =
  | { ok: true; filename: string; acceptedEditIds: string[] }
  | { ok: false; kind: "not_found" | "nothing_proposed" | "changed" };

/**
 * Keep the assistant's proposal as a new file beside the original, with every
 * change it proposed applied, and leave the original exactly as it is on
 * disk. The folder is then read as usual, so the copy shows as a document.
 *
 * Only the changes that are in the copy are recorded as decided. If the
 * proposal is no longer the one the copy was made of, the copy is taken back
 * and nothing is recorded.
 */
export async function saveProposalAsCopy(
  db: Db,
  args: { documentId: string; userId: string; proposal: { id: string; storagePath: string; bytes: Buffer } },
): Promise<SaveCopyResult> {
  const document = await localDocument(db, args.documentId);
  if (!document) return { ok: false, kind: "not_found" };
  const key = document.local_storage_key!;
  const fileVersion = await fileVersionOf(db, args.documentId, key);
  const original = localFilePath(key) ?? document.local_path;
  if (!fileVersion || !original) return { ok: false, kind: "not_found" };
  if (fileVersion.id === args.proposal.id) return { ok: false, kind: "nothing_proposed" };

  const included = await pendingEdits(db, args.documentId);
  const undecided = revisionIds(included);
  const bytes =
    undecided.length > 0
      ? Buffer.from((await resolveDocxRevisions(args.proposal.bytes, undecided, "accept")).bytes)
      : args.proposal.bytes;

  const dir = path.dirname(original);
  const extension = path.extname(original) || ".docx";
  const stem = path.basename(original, path.extname(original));
  const taken = new Set((await fs.readdir(dir)).map(nameKey));
  const filename = freeName(`${stem} (Mike's edits)${extension}`, (candidate) => taken.has(nameKey(candidate)));
  const copy = path.join(dir, filename);
  // "wx": never over a file that appeared between the listing and now. From
  // here the file is this call's own, and is taken back if it cannot be
  // finished: half a document must not be left for the folder to list.
  const handle = await fs.open(copy, "wx");
  // Which file that is, from the handle that made it. Taking it back goes by
  // this and not by the name: a file another program has since put under the
  // name is not this call's to remove.
  let made: { dev: bigint; ino: bigint } | null = null;
  const takeBack = async () => {
    if (!made) return;
    try {
      const there = await fs.lstat(copy, { bigint: true });
      if (there.dev === made.dev && there.ino === made.ino) await fs.rm(copy, { force: true });
    } catch {
      // Gone already, or not to be looked at: either way not removed here.
    }
  };
  try {
    made = await handle.stat({ bigint: true });
    await handle.writeFile(bytes);
  } catch (error) {
    await handle.close().catch(() => {});
    await takeBack();
    throw error;
  }
  await handle.close();

  const ids = included.map((edit) => edit.id);
  let accepted = ids;
  try {
    // Is the proposal still the one the copy was made of?
    const still = await db
      .from("document_versions")
      .select("storage_path")
      .eq("id", args.proposal.id)
      .eq("document_id", args.documentId)
      .is("deleted_at", null)
      .maybeSingle();
    if (still.error) throw failed("reading the proposal again", still.error);
    if ((still.data as { storage_path: string | null } | null)?.storage_path !== args.proposal.storagePath) {
      await takeBack();
      return { ok: false, kind: "changed" };
    }
  } catch (error) {
    // Nothing has been recorded: without this a second try would leave two copies.
    await takeBack();
    throw error;
  }
  // The changes in the copy are decided; any proposed since are not.
  if (ids.length > 0) {
    const decided = await db
      .from("document_edits")
      .update({ status: "accepted", resolved_at: new Date().toISOString() })
      .in("id", ids)
      .eq("document_id", args.documentId)
      .eq("status", "pending");
    if (decided.error) {
      // An error does not say the update was not made: the answer can be
      // lost after the commit. The copy goes only when the record shows
      // that none of its changes was decided. If that cannot be read
      // either, the copy stays: a copy too many is put right by deleting
      // it, and a recorded decision with no file behind it is not.
      const recorded = await db
        .from("document_edits")
        .select("id, del_w_id, ins_w_id")
        .in("id", ids)
        .eq("document_id", args.documentId)
        .eq("status", "accepted");
      if (recorded.error) throw failed("recording the copy's changes", decided.error);
      accepted = ((recorded.data ?? []) as PendingEdit[]).map((edit) => edit.id);
      if (accepted.length === 0) {
        await takeBack();
        throw failed("recording the copy's changes", decided.error);
      }
    }
  }
  try {
    await closeProposalIfDecided(db, { documentId: args.documentId, userId: args.userId });
  } catch (error) {
    // The copy is saved and its changes are recorded. The proposal is closed
    // the next time anything asks about one of its changes.
    reportError(error, { tags: { component: "documents", operation: "documents.local_file_close" } });
  }
  return { ok: true, filename, acceptedEditIds: accepted };
}
