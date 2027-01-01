/**
 * What the app and the desktop shell ask about the folders: where they are,
 * where one document's file is, how far a project's reading has got, and
 * whether a folder can become a project.
 */

import path from "node:path";
import { type Db } from "../../lib/supabase";
import { ok, failure, type ServiceResult } from "../../lib/serviceResult";
import {
  exportsRoot,
  folderRefusal,
  libraryRoot,
  mikeFolder,
  projectsRoot,
  type FolderRefusal,
} from "./localFiles.paths";
import { isDirectory, scanFolder } from "./localFiles.scan";
import { homeFolder, projectFolderMissing } from "./localFiles.sync";

export type LocalFolders = { folder: string; library: string; projects: string; exports: string };

export function getLocalFolders(): LocalFolders | null {
  const folder = mikeFolder();
  if (!folder) return null;
  return { folder, library: libraryRoot(), projects: projectsRoot(), exports: exportsRoot() };
}

/**
 * Where a document's file is on this computer, if it is a file in a folder,
 * and whether that file is the document as it now stands. It is not when the
 * document's current version was made in Mike and is not the file: the file
 * then holds what the document was before.
 */
export async function getDocumentPath(
  db: Db,
  args: { userId: string; documentId: string },
): Promise<ServiceResult<{ path: string | null; current: boolean }>> {
  const { data } = await db
    .from("documents")
    .select("id, local_path, local_storage_key, current_version_id")
    .eq("id", args.documentId)
    .eq("user_id", args.userId)
    .maybeSingle();
  if (!data) return failure("not_found", "Document not found");
  const document = data as {
    local_path?: string | null;
    local_storage_key?: string | null;
    current_version_id?: string | null;
  };
  // A document Mike keeps itself, a template for instance, has no file here.
  const file = document.local_path ?? null;
  if (!file || !document.current_version_id) return ok({ path: file, current: false });
  const { data: version } = await db
    .from("document_versions")
    .select("id, storage_path")
    .eq("id", document.current_version_id)
    .eq("document_id", args.documentId)
    .maybeSingle();
  const key = (version as { storage_path?: string | null } | null)?.storage_path ?? null;
  return ok({ path: file, current: !!key && key === document.local_storage_key });
}

/** Where a folder of the Library, or of a project, is on this computer. */
export async function getFolderPath(
  db: Db,
  args: { userId: string; scope: "library" | "project"; folderId: string },
): Promise<ServiceResult<{ path: string | null }>> {
  if (args.scope === "library") {
    const { data } = await db
      .from("library_folders")
      .select("id, local_path")
      .eq("id", args.folderId)
      .eq("user_id", args.userId)
      .maybeSingle();
    if (!data) return failure("not_found", "Folder not found");
    return ok({ path: (data as { local_path?: string | null }).local_path ?? null });
  }
  const { data } = await db
    .from("project_subfolders")
    .select("id, project_id, local_path")
    .eq("id", args.folderId)
    .maybeSingle();
  const folder = data as { project_id: string; local_path?: string | null } | null;
  if (!folder) return failure("not_found", "Folder not found");
  const { data: project } = await db
    .from("projects")
    .select("id")
    .eq("id", folder.project_id)
    .eq("user_id", args.userId)
    .maybeSingle();
  if (!project) return failure("not_found", "Folder not found");
  return ok({ path: folder.local_path ?? null });
}

export type ProjectFolder = {
  folder: string | null;
  kind: "new" | "existing" | null;
  /** The folder was not there on the last look. */
  missing: boolean;
  /** Documents in the project, and how many have been read so far. */
  documents: number;
  read: number;
  /** Of those read, how many turned out to have no text Mike could take. */
  unreadable: number;
};

export async function getProjectFolder(
  db: Db,
  args: { userId: string; projectId: string },
): Promise<ServiceResult<ProjectFolder>> {
  const { data: project } = await db
    .from("projects")
    .select("id, local_folder, local_folder_kind")
    .eq("id", args.projectId)
    .eq("user_id", args.userId)
    .maybeSingle();
  if (!project) return failure("not_found", "Project not found");
  const row = project as { local_folder: string | null; local_folder_kind: "new" | "existing" | null };

  const { data: documents } = await db
    .from("documents")
    .select("id, current_version_id")
    .eq("project_id", args.projectId);
  const versionIds = ((documents ?? []) as { current_version_id: string | null }[])
    .map((document) => document.current_version_id)
    .filter((id): id is string => Boolean(id));
  let read = 0;
  let unreadable = 0;
  for (let at = 0; at < versionIds.length; at += 200) {
    const { data: texts } = await db
      .from("document_version_texts")
      .select("version_id, status")
      .in("version_id", versionIds.slice(at, at + 200));
    // Read, or tried and found unreadable: either way no longer waiting.
    for (const text of (texts ?? []) as { status: string }[]) {
      if (text.status === "ready" || text.status === "failed") read += 1;
      if (text.status === "failed") unreadable += 1;
    }
  }
  return ok({
    folder: row.local_folder,
    kind: row.local_folder_kind,
    missing:
      Boolean(row.local_folder) &&
      (projectFolderMissing(args.projectId) || !(await isDirectory(row.local_folder!))),
    documents: versionIds.length,
    read,
    unreadable,
  });
}

export type FolderSummary =
  | { ok: true; folder: string; name: string; documents: number; folders: number; otherFiles: number }
  | { ok: false; folder: string; refusal: FolderRefusal | { reason: "not_found" } };

/** What making a project from `folder` would take in, or why it cannot be one. */
export async function summarizeFolder(
  db: Db,
  args: { userId: string; folder: string; exceptProjectId?: string },
): Promise<FolderSummary> {
  const folder = path.resolve(args.folder);
  if (!path.isAbsolute(args.folder) || !(await isDirectory(folder))) {
    return { ok: false, folder, refusal: { reason: "not_found" } };
  }
  const { data } = await db
    .from("projects")
    .select("id, name, local_folder")
    .eq("user_id", args.userId);
  const projects = ((data ?? []) as { id: string; name: string; local_folder: string | null }[])
    .filter((project) => project.local_folder && project.id !== args.exceptProjectId)
    .map((project) => ({ id: project.id, name: project.name, folder: project.local_folder! }));
  const refusal = folderRefusal(folder, { home: homeFolder(), mikeFolder: mikeFolder(), projects });
  if (refusal) return { ok: false, folder, refusal };
  const scan = await scanFolder(folder);
  // "In 18 folders" counts the folders that hold a document, the chosen one included.
  const holding = new Set(scan.files.map((file) => file.dir));
  return {
    ok: true,
    folder,
    name: path.basename(folder),
    documents: scan.files.length,
    folders: holding.size,
    otherFiles: scan.otherFiles,
  };
}
