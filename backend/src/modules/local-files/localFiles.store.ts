/**
 * The app's side of a folder, in the database: the library, or one project.
 * `reconcileFolder` reads and writes it through this.
 */

import { randomUUID } from "node:crypto";
import { type Db } from "../../lib/supabase";
import {
  headFile,
  linkLocalFile,
  localFilePath,
  moveToLocalFile,
  storageKey,
} from "../../lib/storage";
import {
  createDocumentVersion,
  deleteDocument,
  updateDocumentVersion,
} from "../documents/documents.service";
import type { DocumentRow, FilePlace, FolderRow, Store } from "./localFiles.reconcile";
import { documentTypeOf } from "./localFiles.paths";
import { fileStamp } from "./localFiles.scan";

export type FolderScope =
  | { kind: "library"; userId: string }
  | { kind: "project"; userId: string; projectId: string };

type VersionInfo = {
  id: string;
  document_id: string;
  storage_path: string | null;
  filename: string | null;
  content_sha256: string | null;
};

/** What the database holds for a document beyond what a pass needs to see. */
type Held = {
  currentVersionId: string;
  currentKey: string | null;
  /** The version whose bytes are the file on disk. */
  fileVersionId: string | null;
  fileKey: string | null;
  projectId: string | null;
};

const CHUNK = 200;

/** Thrown, so a pass stops rather than acting on half of what the app holds. */
class StoreError extends Error {
  constructor(step: string, cause: unknown) {
    super(`local files: ${step} failed`, { cause });
    this.name = "LocalFilesStoreError";
  }
}

/** The file in a folder that a stored document is kept in, if it is. */
function linkedFile(key: string): string | null {
  try {
    return localFilePath(key);
  } catch {
    return null;
  }
}

function check<T>(step: string, result: { data: T; error: unknown }): T {
  if (result.error) throw new StoreError(step, result.error);
  return result.data;
}

export function createFolderStore(db: Db, scope: FolderScope): Store {
  const folderTable = scope.kind === "library" ? "library_folders" : "project_subfolders";
  const folderColumn = scope.kind === "library" ? "library_folder_id" : "folder_id";
  const held = new Map<string, Held>();

  const scopedFolders = () => {
    const query = db.from(folderTable).select("id, name, parent_folder_id, local_path");
    return scope.kind === "library"
      ? query.eq("user_id", scope.userId).eq("library_kind", "file").is("org_id", null)
      : query.eq("project_id", scope.projectId);
  };

  const scopedDocuments = () => {
    const query = db
      .from("documents")
      .select(
        `id, project_id, ${folderColumn}, current_version_id, local_path, local_storage_key, local_size, local_mtime_ms`,
      );
    return scope.kind === "library"
      ? query
          .eq("user_id", scope.userId)
          .is("project_id", null)
          .is("org_id", null)
          .or("library_kind.eq.file,library_kind.is.null")
      : query.eq("project_id", scope.projectId);
  };

  async function rename(document: DocumentRow, filename: string): Promise<void> {
    const info = held.get(document.id);
    if (!info) return;
    for (const versionId of new Set([info.currentVersionId, info.fileVersionId])) {
      if (!versionId) continue;
      const { error } = await updateDocumentVersion(db, document.id, versionId, { filename });
      if (error) throw new StoreError("rename", error);
    }
  }

  return {
    async folders(): Promise<FolderRow[]> {
      const rows = check("list folders", await scopedFolders()) as {
        id: string;
        name: string;
        parent_folder_id: string | null;
        local_path: string | null;
      }[];
      return (rows ?? []).map((row) => ({
        id: row.id,
        name: row.name,
        parentId: row.parent_folder_id,
        localPath: row.local_path,
      }));
    },

    async documents(): Promise<DocumentRow[]> {
      const rows = (check("list documents", await scopedDocuments()) ?? []) as Record<string, any>[];
      const withVersion = rows.filter((row) => row.current_version_id);
      const versions: VersionInfo[] = [];
      for (let at = 0; at < withVersion.length; at += CHUNK) {
        const ids = withVersion.slice(at, at + CHUNK).map((row) => row.id);
        const batch = check(
          "list versions",
          await db
            .from("document_versions")
            .select("id, document_id, storage_path, filename, content_sha256")
            .in("document_id", ids)
            .is("deleted_at", null),
        ) as VersionInfo[];
        versions.push(...(batch ?? []));
      }
      const byDocument = new Map<string, VersionInfo[]>();
      for (const version of versions) {
        byDocument.set(version.document_id, [...(byDocument.get(version.document_id) ?? []), version]);
      }
      held.clear();
      const documents: DocumentRow[] = [];
      for (const row of withVersion) {
        const own = byDocument.get(row.id) ?? [];
        const current = own.find((version) => version.id === row.current_version_id);
        if (!current) continue;
        if (!row.local_path && current.storage_path) {
          // Putting it in the folder was cut short after its file was there
          // (the file is made and tied to the stored document before the
          // record is written). Finish the record now, ahead of the pass:
          // otherwise the file is listed as a second document, and this one
          // can never be placed, since its bytes are already in the folder.
          const target = linkedFile(current.storage_path);
          const stamp = target ? await fileStamp(target) : null;
          if (target && stamp) {
            check(
              "finish placing document",
              await db
                .from("documents")
                // No size or time: the file may have been edited since it
                // was put there, and without them the pass reads it and
                // records what it holds now.
                .update({ local_path: target, local_storage_key: current.storage_path })
                .eq("id", row.id),
            );
            row.local_path = target;
            row.local_storage_key = current.storage_path;
          }
        }
        const file = row.local_storage_key
          ? own.find((version) => version.storage_path === row.local_storage_key)
          : undefined;
        held.set(row.id, {
          currentVersionId: current.id,
          currentKey: current.storage_path,
          fileVersionId: file?.id ?? null,
          fileKey: row.local_storage_key ?? null,
          projectId: row.project_id ?? null,
        });
        documents.push({
          id: row.id,
          folderId: row[folderColumn] ?? null,
          filename: current.filename?.trim() || "Untitled document",
          localPath: row.local_path ?? null,
          size: row.local_size === null || row.local_size === undefined ? null : Number(row.local_size),
          mtimeMs:
            row.local_mtime_ms === null || row.local_mtime_ms === undefined
              ? null
              : Number(row.local_mtime_ms),
          sha256: (file ?? current).content_sha256,
        });
      }
      return documents;
    },

    async createFolder(folder) {
      const row =
        scope.kind === "library"
          ? {
              user_id: scope.userId,
              library_kind: "file",
              name: folder.name,
              parent_folder_id: folder.parentId,
              local_path: folder.localPath,
            }
          : {
              project_id: scope.projectId,
              user_id: scope.userId,
              name: folder.name,
              parent_folder_id: folder.parentId,
              local_path: folder.localPath,
            };
      const created = check(
        "create folder",
        await db.from(folderTable).insert(row).select("id").single(),
      ) as { id: string };
      return { id: created.id, name: folder.name, parentId: folder.parentId, localPath: folder.localPath };
    },

    async setFolderPath(id, localPath) {
      check("place folder", await db.from(folderTable).update({ local_path: localPath }).eq("id", id));
    },

    async deleteFolder(id) {
      check("remove folder", await db.from(folderTable).delete().eq("id", id));
    },

    async createDocument(file) {
      const documentId = randomUUID();
      const key = storageKey(scope.userId, documentId, file.filename);
      await linkLocalFile(key, file.localPath);
      check(
        "list document",
        await db.from("documents").insert({
          id: documentId,
          user_id: scope.userId,
          project_id: scope.kind === "project" ? scope.projectId : null,
          [folderColumn]: file.folderId,
          status: "ready",
          local_path: file.localPath,
          local_storage_key: key,
          local_size: file.size,
          local_mtime_ms: file.mtimeMs,
        }),
      );
      const { error } = await createDocumentVersion(db, {
        document_id: documentId,
        storage_path: key,
        // A PDF is its own rendition; Word, Excel and PowerPoint files are
        // drawn from their own bytes.
        pdf_storage_path: file.type === "pdf" ? key : null,
        source: "upload",
        version_number: 1,
        filename: file.filename,
        file_type: file.type,
        // The column is a 32-bit integer; a larger file is listed without one.
        size_bytes: file.size <= 2_147_483_647 ? file.size : null,
        page_count: null,
        content_sha256: file.sha256,
      });
      if (error) {
        // Without its version the row is not a document: take it back.
        await db.from("documents").delete().eq("id", documentId);
        throw new StoreError("list document version", error);
      }
    },

    async placeDocument(document, target, filename): Promise<FilePlace | null> {
      const info = held.get(document.id);
      if (!info?.currentKey) return null;
      // Still being written by an upload: the next pass places it.
      if (!(await headFile(info.currentKey))) return null;
      await moveToLocalFile(info.currentKey, target);
      const stamp = await fileStamp(target);
      if (!stamp) return null;
      check(
        "place document",
        await db
          .from("documents")
          .update({
            local_path: target,
            local_storage_key: info.currentKey,
            local_size: stamp.size,
            local_mtime_ms: stamp.mtimeMs,
          })
          .eq("id", document.id),
      );
      info.fileVersionId = info.currentVersionId;
      info.fileKey = info.currentKey;
      if (filename !== document.filename) await rename(document, filename);
      return { localPath: target, ...stamp };
    },

    async moveDocument(document, place) {
      const info = held.get(document.id);
      if (info?.fileKey) await linkLocalFile(info.fileKey, place.localPath);
      check(
        "move document",
        await db
          .from("documents")
          .update({
            local_path: place.localPath,
            local_size: place.size,
            local_mtime_ms: place.mtimeMs,
            [folderColumn]: place.folderId,
            updated_at: new Date().toISOString(),
          })
          .eq("id", document.id),
      );
      if (place.filename !== document.filename) await rename(document, place.filename);
    },

    async fileStayed(document) {
      const info = held.get(document.id);
      try {
        if (info?.fileKey && document.localPath) await linkLocalFile(info.fileKey, document.localPath);
      } finally {
        check(
          "put document back",
          await db
            .from("documents")
            .update({
              local_path: document.localPath,
              local_size: document.size,
              local_mtime_ms: document.mtimeMs,
            })
            .eq("id", document.id),
        );
      }
    },

    async contentsChanged(document, place) {
      const info = held.get(document.id);
      if (info?.fileVersionId) {
        // A PDF made of the file for showing it (kept for .doc and .ppt)
        // was made of what the file said before: without it the preview is
        // made again of what the file says now. A PDF is its own.
        const ownPdf = documentTypeOf(place.localPath) === "pdf";
        const { error } = await updateDocumentVersion(db, document.id, info.fileVersionId, {
          content_sha256: place.sha256,
          size_bytes: place.size <= 2_147_483_647 ? place.size : null,
          ...(ownPdf ? {} : { pdf_storage_path: null }),
        });
        if (error) throw new StoreError("record new contents", error);
      } else if (info?.fileKey && linkedFile(info.fileKey)) {
        // No version is the file any more (the one that was has been removed
        // or pointed elsewhere). The file is still the document: it becomes
        // a version again, and the one shown, with what it says now. What
        // was shown before stays in the document's history.
        const type = documentTypeOf(place.localPath);
        const { error } = await createDocumentVersion(db, {
          document_id: document.id,
          storage_path: info.fileKey,
          pdf_storage_path: type === "pdf" ? info.fileKey : null,
          source: "upload",
          filename: document.filename,
          file_type: type,
          size_bytes: place.size <= 2_147_483_647 ? place.size : null,
          page_count: null,
          content_sha256: place.sha256,
        });
        if (error) throw new StoreError("record the file as a version", error);
      }
      check(
        "record new contents",
        await db
          .from("documents")
          .update({
            local_size: place.size,
            local_mtime_ms: place.mtimeMs,
            updated_at: new Date().toISOString(),
          })
          .eq("id", document.id),
      );
    },

    async stampChanged(document, place) {
      check(
        "record file time",
        await db
          .from("documents")
          .update({ local_size: place.size, local_mtime_ms: place.mtimeMs })
          .eq("id", document.id),
      );
    },

    async deleteDocument(document) {
      const result = await deleteDocument(document.id, scope.userId, db);
      if (!result.ok) throw new StoreError("remove document", result.error ?? result.kind);
    },
  };
}
