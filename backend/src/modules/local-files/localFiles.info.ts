/**
 * What the app and the desktop shell ask about the folders: where they are,
 * where one document's file is, how far a project's reading has got, and
 * whether a folder can become a project.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { type Db } from "../../lib/supabase";
import { ok, failure, type ServiceResult } from "../../lib/serviceResult";
import {
  exportsRoot,
  folderOverlap,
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
  | {
      ok: true;
      folder: string;
      name: string;
      documents: number;
      folders: number;
      otherFiles: number;
      /**
       * Folders in it that were not looked in: no permission, a disk that
       * answered with an error, or nested deeper than Mike reads. The counts
       * say nothing of what those hold.
       */
      unread: number;
    }
  | { ok: false; folder: string; refusal: FolderRefusal | { reason: "not_found" } };

/**
 * A folder's path with every link in it followed, or the path as given when
 * the disk will not say (the folder is not there, or cannot be reached).
 */
async function onDisk(folder: string): Promise<string> {
  return fs.realpath(folder).catch(() => path.resolve(folder));
}

/**
 * Whether a folder is free, and giving it to a project, are two steps: the
 * person's projects are read, and some time later one of them is written.
 * Run through here, one person's requests take those steps one after the
 * other, so of two that ask for the same folder the second reads what the
 * first wrote, and is refused. (Only the desktop app's backend gives folders
 * to projects, and it is one process.)
 */
const attaching = new Map<string, Promise<void>>();
export function oneFolderAtATime<T>(userId: string, work: () => Promise<T>): Promise<T> {
  const run = (attaching.get(userId) ?? Promise.resolve()).then(work, work);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  attaching.set(userId, settled);
  void settled.then(() => {
    if (attaching.get(userId) === settled) attaching.delete(userId);
  });
  return run;
}

/** What making a project from `folder` would take in, or why it cannot be one. */
export async function summarizeFolder(
  db: Db,
  args: { userId: string; folder: string; exceptProjectId?: string },
): Promise<FolderSummary> {
  const folder = path.resolve(args.folder);
  if (!path.isAbsolute(args.folder) || !(await isDirectory(folder))) {
    return { ok: false, folder, refusal: { reason: "not_found" } };
  }
  const { data, error } = await db
    .from("projects")
    .select("id, name, local_folder")
    .eq("user_id", args.userId);
  // Not knowing the other projects is not the same as there being none: a
  // folder is not passed as free of them on a list that could not be read.
  if (error) throw new Error("local files: list projects failed", { cause: error });
  const projects = ((data ?? []) as { id: string; name: string; local_folder: string | null }[])
    .filter((project) => project.local_folder && project.id !== args.exceptProjectId)
    .map((project) => ({ id: project.id, name: project.name, folder: project.local_folder! }));
  const context = { home: homeFolder(), mikeFolder: mikeFolder(), projects };
  const refusal =
    folderRefusal(folder, context) ??
    // And once more by the names the disk itself gives: a link to a
    // project's folder, or to the Mike folder, is that folder.
    folderOverlap(await onDisk(folder), {
      home: await onDisk(context.home),
      mikeFolder: context.mikeFolder ? await onDisk(context.mikeFolder) : null,
      projects: await Promise.all(
        projects.map(async (project) => ({ ...project, folder: await onDisk(project.folder) })),
      ),
    });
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
    unread: scan.unread.length,
  };
}
