// Supplementary documents: copies a playbook owns so its rules can refer to
// them. Viewing follows the playbook's view access; adding and removing follow
// its edit access. Reviews list them and read one on request (see the review
// tool in playbooks.operations.ts).

import crypto from "node:crypto";
import { createServerSupabase, type Db } from "../../lib/supabase";
import { requestsActAsUser } from "../../lib/requestAccessMode";
import { downloadFile, headFile, storageBroker, uploadFile } from "../../lib/storage";
import { removePlaybookObjects } from "./playbooks.reporting";
import { ExtractionBusyError, ExtractionLimitError, ExtractionParseError, withExtractionRequest } from "../../lib/extraction/isolated";
import { getFileStreamSource } from "../documents/documents.service";
import { editablePlaybook, getPlaybook, PlaybookRequestError } from "./playbooks.operations";
import { type Playbook } from "./playbooks.types";
import {
  listPlaybookSourceRows,
  type PlaybookSourceFileType,
  type PlaybookSourceRow,
} from "./playbooks.sourceStore";
import { isStagedPlaybookSourceKey } from "./playbooks.staging";
import { dbRefusalKind } from "../../lib/dbRefusal";

export const MAX_PLAYBOOK_SOURCES = 20;
export const MAX_PLAYBOOK_SOURCE_FILE_BYTES = 25 * 1024 * 1024;
/** Enough for a long policy; anything beyond is not read by a review. */
const MAX_STORED_TEXT_CHARS = 2_000_000;

export const PLAYBOOK_SOURCE_CONTENT_TYPES: Record<
  PlaybookSourceFileType,
  string
> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
};

export type PublicPlaybookSource = {
  id: string;
  filename: string;
  fileType: PlaybookSourceFileType;
  sizeBytes: number;
  createdAt: string;
};

export function playbookSourceFileType(
  value: string | null | undefined,
): PlaybookSourceFileType | null {
  const raw = (value ?? "").trim().toLowerCase();
  const ext = raw.includes(".") ? raw.split(".").pop() : raw;
  return ext === "docx" || ext === "pdf" ? ext : null;
}

function publicSource(row: PlaybookSourceRow): PublicPlaybookSource {
  return {
    id: row.id,
    filename: row.filename,
    fileType: row.fileType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt,
  };
}

function sizeError(): PlaybookRequestError {
  return new PlaybookRequestError(
    `Supplementary documents must be ${Math.floor(
      MAX_PLAYBOOK_SOURCE_FILE_BYTES / (1024 * 1024),
    )} MB or smaller.`,
  );
}

export async function listPlaybookSources(
  userId: string,
  playbookId: string,
  db: Db = createServerSupabase(),
  email?: string | null,
): Promise<PublicPlaybookSource[]> {
  await getPlaybook(userId, playbookId, db, email);
  return (await listPlaybookSourceRows(db, playbookId)).map(publicSource);
}

export async function getPlaybookSourceFile(
  userId: string,
  playbookId: string,
  sourceId: string,
  db: Db = createServerSupabase(),
  email?: string | null,
): Promise<{ storageKey: string; filename: string; contentType: string } | null> {
  await getPlaybook(userId, playbookId, db, email);
  const row = (await listPlaybookSourceRows(db, playbookId)).find(
    (entry) => entry.id === sourceId,
  );
  if (!row) return null;
  return {
    storageKey: row.storageKey,
    filename: row.filename,
    contentType: PLAYBOOK_SOURCE_CONTENT_TYPES[row.fileType],
  };
}

/**
 * Load and parse one source. Admission comes first, so a request the parser
 * has no room for is refused before its file is in memory; the parse itself
 * runs in the bounded parser process.
 */
async function readSource(
  fileType: PlaybookSourceFileType,
  load: () => Promise<ArrayBuffer>,
): Promise<{ bytes: ArrayBuffer; text: string }> {
  try {
    return await withExtractionRequest(async (extract) => {
      const bytes = await load();
      const text = (await extract(fileType === "pdf" ? "pdfForModel" : "docxText", bytes))
        // Postgres text cannot hold NUL, which some PDFs carry.
        .replace(/\u0000/g, "")
        .slice(0, MAX_STORED_TEXT_CHARS);
      // The parser answers an unreadable PDF with no text rather than an error.
      if (!text.trim()) throw new ExtractionParseError("extraction.parse_failed", "no text could be read from the document");
      return { bytes, text };
    });
  } catch (cause) {
    if (cause instanceof ExtractionLimitError)
      throw new PlaybookRequestError("The document is too large to read.", 400, { cause });
    if (cause instanceof ExtractionBusyError)
      throw new PlaybookRequestError("Document processing is busy. Try again shortly.", 409, { cause });
    if (cause instanceof ExtractionParseError)
      throw new PlaybookRequestError(
        "The document could not be read. Check that it is a valid .docx or .pdf file.",
        400,
        { cause },
      );
    // Anything else is the parser or storage failing, not the file.
    throw cause;
  }
}

/**
 * Record a stored source. A user may not write a storage key, so in user
 * mode the database function derives the key itself (the same formula as
 * storeSource) and checks the caller may edit the playbook.
 */
async function insertSourceRow(
  db: Db,
  caller: { userId: string; email: string | undefined },
  row: {
    id: string;
    playbookId: string;
    filename: string;
    fileType: PlaybookSourceFileType;
    storageKey: string;
    sizeBytes: number;
    text: string;
    createdAt: string;
  },
): Promise<{ message?: string; code?: string } | null> {
  if (requestsActAsUser()) {
    const { data, error } = await db.rpc("add_playbook_source", {
      p_playbook_id: row.playbookId,
      p_user_id: caller.userId,
      p_user_email: caller.email ?? "",
      p_source_id: row.id,
      p_filename: row.filename,
      p_file_type: row.fileType,
      p_size_bytes: row.sizeBytes,
      p_extracted_text: row.text,
    });
    if (error) return error;
    if (data !== row.storageKey)
      return { message: "The stored source key does not match the database's." };
    return null;
  }
  const { error } = await db.from("playbook_sources").insert({
    id: row.id,
    playbook_id: row.playbookId,
    filename: row.filename,
    file_type: row.fileType,
    storage_key: row.storageKey,
    size_bytes: row.sizeBytes,
    extracted_text: row.text,
    text_length: row.text.length,
    created_by: caller.userId,
    created_at: row.createdAt,
  });
  return error;
}

async function storeSource(
  db: Db,
  playbook: Playbook,
  caller: { userId: string; email: string | undefined },
  file: { filename: string; fileType: PlaybookSourceFileType; load: () => Promise<ArrayBuffer> },
): Promise<PublicPlaybookSource> {
  const existing = await listPlaybookSourceRows(db, playbook.id);
  if (existing.length >= MAX_PLAYBOOK_SOURCES)
    throw new PlaybookRequestError(
      `A playbook can keep up to ${MAX_PLAYBOOK_SOURCES} supplementary documents.`,
      409,
    );
  const { bytes, text } = await readSource(file.fileType, file.load);
  const id = crypto.randomUUID();
  const storageKey = `playbooks/${playbook.userId}/${playbook.id}/sources/${id}.${file.fileType}`;
  await uploadFile(
    storageKey,
    bytes,
    PLAYBOOK_SOURCE_CONTENT_TYPES[file.fileType],
  );
  const createdAt = new Date().toISOString();
  const filename = file.filename.trim().slice(0, 255) || `document.${file.fileType}`;
  const error = await insertSourceRow(db, caller, {
    id,
    playbookId: playbook.id,
    filename,
    fileType: file.fileType,
    storageKey,
    sizeBytes: bytes.byteLength,
    text,
    createdAt,
  });
  if (error) {
    if (dbRefusalKind(error) === "validation") {
      await removePlaybookObjects([storageKey], { ids: { playbook_id: playbook.id } });
      throw new PlaybookRequestError(error.message ?? "The document could not be added.");
    }
    // The row was never written, so the upload is an orphan: removed, and
    // reported if that fails, without changing what the caller sees.
    await removePlaybookObjects([storageKey], { ids: { playbook_id: playbook.id } });
    throw error;
  }
  return {
    id,
    filename,
    fileType: file.fileType,
    sizeBytes: bytes.byteLength,
    createdAt,
  };
}

/**
 * Copy a file the editor staged with a presigned upload. The caller deletes
 * the staged object afterwards, whatever the outcome.
 */
export async function addPlaybookSourceFromUpload(
  userId: string,
  userEmail: string | undefined,
  playbookId: string,
  upload: { storageKey: string; filename: string },
  db: Db = createServerSupabase(),
): Promise<PublicPlaybookSource> {
  const playbook = await editablePlaybook(userId, playbookId, db, userEmail);
  // Only a key minted for this caller; see playbooks.staging.ts.
  if (!isStagedPlaybookSourceKey(userId, upload.storageKey))
    throw new PlaybookRequestError("Upload the document before adding it.");
  const fileType = playbookSourceFileType(upload.filename);
  if (!fileType) throw new PlaybookRequestError("Add a .docx or .pdf file.");
  const stat = await headFile(upload.storageKey);
  if (!stat)
    throw new PlaybookRequestError("The uploaded document is no longer available.");
  if (stat.size > MAX_PLAYBOOK_SOURCE_FILE_BYTES) throw sizeError();
  return storeSource(db, playbook, { userId, email: userEmail }, {
    filename: upload.filename,
    fileType,
    load: async () => {
      const bytes = await downloadFile(upload.storageKey);
      if (!bytes)
        throw new PlaybookRequestError("The uploaded document could not be read.");
      return bytes;
    },
  });
}

/** Copy a document the editor can open from their library or a project. */
export async function addPlaybookSourceFromDocument(
  userId: string,
  userEmail: string | undefined,
  playbookId: string,
  documentId: string,
  db: Db = createServerSupabase(),
): Promise<PublicPlaybookSource> {
  const playbook = await editablePlaybook(userId, playbookId, db, userEmail);
  const source = await getFileStreamSource(
    documentId,
    userId,
    userEmail,
    null,
    db,
  );
  if (!source.ok) throw new PlaybookRequestError("Document not found.", 404);
  const fileType =
    playbookSourceFileType(source.fileType) ??
    playbookSourceFileType(source.filename);
  if (!fileType) throw new PlaybookRequestError("Add a .docx or .pdf file.");
  if (source.size > MAX_PLAYBOOK_SOURCE_FILE_BYTES) throw sizeError();
  return storeSource(db, playbook, { userId, email: userEmail }, {
    filename: source.filename,
    fileType,
    load: async () => {
      const bytes = await downloadFile(source.storagePath);
      if (!bytes) throw new PlaybookRequestError("The document could not be read.");
      return bytes;
    },
  });
}

export async function deletePlaybookSource(
  userId: string,
  userEmail: string | undefined,
  playbookId: string,
  sourceId: string,
  db: Db = createServerSupabase(),
): Promise<void> {
  await editablePlaybook(userId, playbookId, db, userEmail);
  const { data, error } = await db
    .from("playbook_sources")
    .delete()
    .eq("playbook_id", playbookId)
    .eq("id", sourceId)
    .select("storage_key")
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new PlaybookRequestError("Source document not found.", 404);
  // The delete queued the file's durable cleanup (queue_playbook_storage_cleanup).
  // Through the storage broker the API may not delete objects itself.
  if (storageBroker()) return;
  await removePlaybookObjects([String(data.storage_key)], {
    ids: { playbook_id: playbookId },
  });
}
