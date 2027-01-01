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
 */

import fs from "node:fs/promises";
import path from "node:path";
import { resolveDocxRevisions } from "../../lib/docxEditEngine";
import { contentSha256 } from "../../lib/documentVersions";
import { freeName, nameKey } from "../../lib/localFileNames";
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
};

type FileVersion = { id: string; filename: string | null; version_number: number | null };

/** Only the desktop app keeps documents as files; everywhere else nothing here asks the database anything. */
const localFiles = () => process.env.MIKE_LOCAL_FILES === "1";

async function localDocument(db: Db, documentId: string): Promise<LocalDocument | null> {
  if (!localFiles()) return null;
  const { data } = await db
    .from("documents")
    .select("local_storage_key, local_path, local_edit_base_sha256")
    .eq("id", documentId)
    .maybeSingle();
  const row = data as LocalDocument | null;
  return row?.local_storage_key ? row : null;
}

/** The version that is the file on disk. */
async function fileVersionOf(db: Db, documentId: string, key: string): Promise<FileVersion | null> {
  const { data } = await db
    .from("document_versions")
    .select("id, filename, version_number")
    .eq("document_id", documentId)
    .eq("storage_path", key)
    .is("deleted_at", null)
    .limit(1);
  return ((data ?? []) as FileVersion[])[0] ?? null;
}

async function pendingRevisionIds(db: Db, documentId: string): Promise<string[]> {
  const { data } = await db
    .from("document_edits")
    .select("del_w_id, ins_w_id")
    .eq("document_id", documentId)
    .eq("status", "pending");
  const ids: string[] = [];
  for (const row of (data ?? []) as { del_w_id: string | null; ins_w_id: string | null }[]) {
    for (const id of [row.del_w_id, row.ins_w_id]) if (id) ids.push(id);
  }
  return ids;
}

/**
 * A proposal was just made from `source`. If that was the file itself,
 * remember what the file said, to compare against when a change is accepted.
 * A proposal made on top of an earlier one keeps the earlier one's record.
 */
export async function noteProposalBase(
  db: Db,
  documentId: string,
  source: { storagePath: string; bytes: Buffer },
): Promise<void> {
  const document = await localDocument(db, documentId);
  if (!document || document.local_storage_key !== source.storagePath) return;
  await db
    .from("documents")
    .update({ local_edit_base_sha256: contentSha256(source.bytes) })
    .eq("id", documentId);
}

/** Whether the document's file no longer says what the proposal was made from. */
export async function localFileChangedSinceProposal(db: Db, documentId: string): Promise<boolean> {
  const document = await localDocument(db, documentId);
  if (!document?.local_edit_base_sha256) return false;
  const bytes = await downloadFile(document.local_storage_key!);
  // Gone counts as changed: there is no file to apply the change to.
  if (!bytes) return true;
  return contentSha256(bytes) !== document.local_edit_base_sha256;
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
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EBUSY" || code === "EPERM" || code === "EACCES";
  }
}

/**
 * One proposed change has just been decided in the proposal (`resolved` is
 * the proposal's bytes after it). Carry an accepted change into the file,
 * and when nothing is left to decide, make the file the document again.
 *
 * Returns the version the document now shows when that changed.
 */
export async function settleLocalFileAfterResolution(
  db: Db,
  args: {
    documentId: string;
    userId: string;
    mode: "accept" | "reject";
    resolved: Buffer;
    proposalVersionId: string;
    remainingPending: number;
  },
): Promise<{ versionId: string; storagePath: string; filename: string | null; versionNumber: number | null } | null> {
  const document = await localDocument(db, args.documentId);
  if (!document) return null;
  const key = document.local_storage_key!;
  const fileVersion = await fileVersionOf(db, args.documentId, key);
  if (!fileVersion || fileVersion.id === args.proposalVersionId) return null;

  if (args.mode === "accept") {
    // The file gets what has been accepted and nothing that is still only
    // proposed: the undecided changes are taken back out of its copy.
    let bytes = args.resolved;
    if (args.remainingPending > 0) {
      const undecided = await pendingRevisionIds(db, args.documentId);
      if (undecided.length > 0) {
        bytes = Buffer.from((await resolveDocxRevisions(args.resolved, undecided, "reject")).bytes);
      }
    }
    const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    // Through the key, so the write lands in the person's file, whole or not at all.
    await uploadFile(key, body, DOCX);
    const sha256 = contentSha256(bytes);
    const { error } = await updateDocumentVersion(db, args.documentId, fileVersion.id, {
      content_sha256: sha256,
      size_bytes: bytes.byteLength,
    });
    if (error) throw new Error("local file: recording the accepted change failed", { cause: error });
    await db
      .from("documents")
      .update({ local_edit_base_sha256: sha256, updated_at: new Date().toISOString() })
      .eq("id", args.documentId);
  }

  if (args.remainingPending > 0) return null;
  return closeProposal(db, args.documentId, args.userId, fileVersion, key);
}

/** Nothing is proposed any more: the document is its file, and the proposals go. */
async function closeProposal(
  db: Db,
  documentId: string,
  userId: string,
  fileVersion: FileVersion,
  key: string,
) {
  const { error } = await activateDocumentVersion(db, documentId, fileVersion.id);
  if (error) throw new Error("local file: showing the file again failed", { cause: error });
  const { data } = await db
    .from("document_versions")
    .select("id")
    .eq("document_id", documentId)
    .eq("source", "assistant_edit")
    .is("deleted_at", null);
  for (const proposal of (data ?? []) as { id: string }[]) {
    if (proposal.id === fileVersion.id) continue;
    const keys = await captureInlineDocumentCleanup(db, { versionIds: [proposal.id] });
    const removed = await db.rpc("delete_document_version", {
      p_document_id: documentId,
      p_version_id: proposal.id,
      p_actor_id: userId,
    });
    if (!removed.error && removed.data?.deleted_version_id) await completeInlineDocumentCleanup(db, keys);
  }
  await db
    .from("documents")
    .update({ local_edit_base_sha256: null, updated_at: new Date().toISOString() })
    .eq("id", documentId);
  return {
    versionId: fileVersion.id,
    storagePath: key,
    filename: fileVersion.filename,
    versionNumber: fileVersion.version_number,
  };
}

export type SaveCopyResult =
  | { ok: true; filename: string }
  | { ok: false; kind: "not_found" | "nothing_proposed" };

/**
 * Keep the assistant's proposal as a new file beside the original, with every
 * change it proposed applied, and leave the original exactly as it is on
 * disk. The folder is then read as usual, so the copy shows as a document.
 */
export async function saveProposalAsCopy(
  db: Db,
  args: { documentId: string; userId: string; proposal: { id: string; bytes: Buffer } },
): Promise<SaveCopyResult> {
  const document = await localDocument(db, args.documentId);
  if (!document) return { ok: false, kind: "not_found" };
  const key = document.local_storage_key!;
  const fileVersion = await fileVersionOf(db, args.documentId, key);
  const original = localFilePath(key) ?? document.local_path;
  if (!fileVersion || !original) return { ok: false, kind: "not_found" };
  if (fileVersion.id === args.proposal.id) return { ok: false, kind: "nothing_proposed" };

  const undecided = await pendingRevisionIds(db, args.documentId);
  const bytes =
    undecided.length > 0
      ? Buffer.from((await resolveDocxRevisions(args.proposal.bytes, undecided, "accept")).bytes)
      : args.proposal.bytes;

  const dir = path.dirname(original);
  const extension = path.extname(original) || ".docx";
  const stem = path.basename(original, path.extname(original));
  const taken = new Set((await fs.readdir(dir)).map(nameKey));
  const filename = freeName(`${stem} (Mike's edits)${extension}`, (candidate) => taken.has(nameKey(candidate)));
  // "wx": never over a file that appeared between the listing and now.
  await fs.writeFile(path.join(dir, filename), bytes, { flag: "wx" });

  // The proposed changes are decided: they are in the copy.
  await db
    .from("document_edits")
    .update({ status: "accepted", resolved_at: new Date().toISOString() })
    .eq("document_id", args.documentId)
    .eq("status", "pending");
  await closeProposal(db, args.documentId, args.userId, fileVersion, key);
  return { ok: true, filename };
}
