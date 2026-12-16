import { processDocumentTextInline } from "./documents.indexing";
import { safeError } from "../../lib/safeError";
import { logError } from "../../lib/log";
import {
  captureInlineVersionUpdateCleanup,
  completeInlineDocumentCleanup,
} from "./documents.cleanupJobs";
import { type Db } from "../../lib/supabase";

export type NewDocumentVersion = {
  id?: string;
  document_id: string;
  storage_path: string;
  pdf_storage_path?: string | null;
  source: string;
  version_number?: number | null;
  filename: string;
  file_type?: string | null;
  size_bytes?: number | null;
  page_count?: number | null;
  textless_page_count?: number | null;
  content_sha256?: string | null;
};

export type DocumentVersionRecord = NewDocumentVersion & {
  id: string;
  version_number: number;
  created_at: string;
  deleted_at: string | null;
};

/**
 * Trusted persistence operation. The caller must authorize the destination
 * (and independently authorize any copy source). Upload workers use their
 * validated session destination; chat tools use their authorized document
 * store. Number allocation, insertion and activation share one transaction.
 * A stable id makes retries idempotent without overwriting newer work.
 */
export async function createDocumentVersion(
  db: Db,
  version: NewDocumentVersion,
  options: { activate?: boolean } = {},
) {
  const { document_id, ...metadata } = version;
  const { data, error } = await db.rpc("create_document_version", {
    p_document_id: document_id,
    p_version: metadata,
    p_activate: options.activate !== false,
  });
  if (!error && data?.id) await processDocumentTextInline(db, [data.id]).catch((err) => logError("document-text", safeError(err)));
  return { data: data as DocumentVersionRecord | null, error };
}

/** All versions and active pointers commit together, or none do. */
export async function createDocumentVersions(
  db: Db,
  versions: NewDocumentVersion[],
) {
  const { data, error } = await db.rpc("create_document_versions", {
    p_versions: versions,
  });
  if (!error && data?.length) await processDocumentTextInline(db, data.map((row: DocumentVersionRecord) => row.id)).catch((err) => logError("document-text", safeError(err)));
  return { data: data as DocumentVersionRecord[] | null, error };
}

/** Call after dependent edit rows are persisted. Reject stale/deleted targets. */
export async function activateDocumentVersion(
  db: Db,
  documentId: string,
  versionId: string,
) {
  const { data, error } = await db.rpc("activate_document_version", {
    p_document_id: documentId,
    p_version_id: versionId,
  });
  return { activated: data === true, error };
}

export type DocumentVersionPatch = Partial<
  Omit<NewDocumentVersion, "id" | "document_id" | "source" | "version_number">
> & {
  content_sha256?: string | null;
  created_at?: string;
};

/**
 * Only live versions within the authorized document can be replaced. The
 * database function checks that a user may edit the document and that any
 * storage key is the caller's own for it; the fences are optimistic checks
 * that the version still holds the expected file and hash.
 */
export async function updateDocumentVersion(
  db: Db,
  documentId: string,
  versionId: string,
  patch: DocumentVersionPatch,
  options: { expectedStoragePath?: string; expectedContentSha256?: string | null } = {},
) {
  const keys = await captureInlineVersionUpdateCleanup(
    db,
    documentId,
    versionId,
    patch,
  );
  const { data, error } = await db.rpc("update_document_version_file", {
    p_document_id: documentId,
    p_version_id: versionId,
    p_patch: patch,
    p_expected_storage_path: options.expectedStoragePath ?? null,
    p_check_content_sha256: options.expectedContentSha256 !== undefined,
    p_expected_content_sha256: options.expectedContentSha256 ?? null,
  });
  const result = {
    data: (error ? null : (data ?? null)) as {
      id: string;
      version_number: number | null;
      source: string | null;
      created_at: string;
      filename: string | null;
      file_type: string | null;
      size_bytes: number | null;
      page_count: number | null;
      textless_page_count: number | null;
    } | null,
    error,
  };
  if (!result.error && result.data)
    await completeInlineDocumentCleanup(db, keys);
  if (!result.error && result.data && ("storage_path" in patch || "content_sha256" in patch || "file_type" in patch)) await processDocumentTextInline(db, [versionId]).catch((err) => logError("document-text", safeError(err)));
  return result;
}
