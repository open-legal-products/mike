/**
 * Keeps every folder Mike reads in step with the app while the backend runs:
 * the library, and each project's folder.
 *
 * A folder is looked at again when
 *   - something in it changed on disk (a watcher on the folder),
 *   - something was done in the app (a request that changed data finished,
 *     or a document added through an upload has no file yet),
 *   - a file that went missing is waiting to be confirmed gone, or
 *   - a minute has passed, which is what finds changes on a network share
 *     that sent no notice, and anything a watcher missed.
 *
 * One pass runs at a time. This is the main thread's work only: the upload
 * and extraction workers are told nothing and need nothing.
 */

import { watch, type FSWatcher } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { reportError } from "../../lib/observability/sentry";
import { linkLocalFile } from "../../lib/storage";
import { type Db } from "../../lib/supabase";
import {
  exportsRoot,
  freeName,
  freeNameAmong,
  isInside,
  libraryRoot,
  localFilesEnabled,
  mikeFolder,
  nameKey,
  projectsRoot,
  safeName,
  setMikeFolder,
} from "./localFiles.paths";
import { listenForChosenFolders, stopListeningForChosenFolders } from "./localFiles.chosen";
import { reconcileFolder, type ReconcileResult } from "./localFiles.reconcile";
import { isDirectory } from "./localFiles.scan";
import { createFolderStore, type FolderScope } from "./localFiles.store";

/** How long a file must stay missing before its document is removed. */
const GONE_AFTER_MS = 2_000;
/** How often to look for documents added through the app. */
const TICK_MS = 1_500;
/** Every folder is read again at least this often. */
const RESCAN_MS = 60_000;
/** Several changes in a burst (a save, an unzip) are one pass. */
const SETTLE_MS = 300;

type Root = {
  id: string;
  dir: string;
  scope: FolderScope;
  watcher: FSWatcher | null;
  dirty: boolean;
  again: boolean;
  lastPass: number;
  missing: Map<string, number>;
  rootMissing: boolean;
};

type State = {
  db: Db;
  roots: Map<string, Root>;
  timer: NodeJS.Timeout | null;
  settle: NodeJS.Timeout | null;
  running: Promise<void> | null;
  queued: boolean;
  /** The Mike folder is being moved: no pass starts until it is done. */
  moving: boolean;
  appChanged: boolean;
  userId: string | null;
  /** Documents that could not be put on disk, and when to try them again. */
  unplaced: Map<string, number>;
};

let state: State | null = null;

// Counts of passes that changed something, by root. They outlive a stop and
// start, and carry when this process began so a restart never repeats one.
const STARTED = Date.now().toString(36);
const revisions = new Map<string, number>();
const LIBRARY_ROOT = "library";

/** The one person this computer's Mike belongs to, once setup has made them. */
async function localUserId(db: Db): Promise<string | null> {
  const { data } = await db
    .from("user_profiles")
    .select("user_id")
    .order("created_at", { ascending: true })
    .limit(1);
  const row = (data as { user_id?: string }[] | null)?.[0];
  return row?.user_id ?? null;
}

/**
 * Make the parts of the Mike folder that are not there. The Library is made
 * only while nothing is recorded in it: one that is gone with documents
 * recorded in it was renamed or moved in Finder, or its disk is away, and an
 * empty one made in its place would read as every document deleted. Left
 * missing, its documents are kept until it is back.
 */
export async function ensureMikeFolder(db: Db, userId: string): Promise<void> {
  for (const dir of [projectsRoot(), exportsRoot()]) {
    await fs.mkdir(dir, { recursive: true });
  }
  const library = libraryRoot();
  if (await isDirectory(library)) return;
  const { data, error } = await db
    .from("documents")
    .select("id")
    .eq("user_id", userId)
    .is("project_id", null)
    .not("local_path", "is", null)
    .limit(1);
  if (error) throw new Error("local files: read library documents failed", { cause: error });
  if ((data ?? []).length === 0) await fs.mkdir(library, { recursive: true });
}

type ProjectRow = {
  id: string;
  name: string;
  local_folder: string | null;
  local_folder_kind: string | null;
};

async function listProjects(db: Db, userId: string): Promise<ProjectRow[]> {
  const { data, error } = await db
    .from("projects")
    .select("id, name, local_folder, local_folder_kind")
    .eq("user_id", userId);
  if (error) throw new Error("local files: list projects failed", { cause: error });
  return (data ?? []) as ProjectRow[];
}

/**
 * Projects whose folder was renamed when neither the project could be told
 * nor the old name put back, with where the folder is now.
 */
const unrecorded = new Map<string, string>();

/**
 * Give a project made without a folder one of its own in ~/Mike/Projects, and
 * keep that folder's name in step with the project's. A folder the person
 * chose themselves is never renamed.
 */
export async function settleProjectFolders(db: Db, projects: ProjectRow[]): Promise<void> {
  const base = projectsRoot();
  for (const project of projects) {
    const renamedTo = unrecorded.get(project.id);
    if (renamedTo && project.local_folder) {
      // Its folder has a new name that the project could not be told, and
      // the old name could not be put back. Tell it now.
      if ((await isDirectory(project.local_folder)) || !(await isDirectory(renamedTo))) {
        unrecorded.delete(project.id); // Put right by hand, or gone altogether.
      } else if (await follow(db, project, renamedTo)) {
        unrecorded.delete(project.id);
        continue;
      } else continue;
    }
    if (!project.local_folder) {
      await fs.mkdir(base, { recursive: true });
      const taken = new Set((await fs.readdir(base)).map(nameKey));
      const name = freeName(safeName(project.name, "Untitled project"), (candidate) =>
        taken.has(nameKey(candidate)),
      );
      const dir = path.join(base, name);
      await fs.mkdir(dir);
      const { error } = await db
        .from("projects")
        .update({ local_folder: dir, local_folder_kind: "new" })
        .eq("id", project.id);
      if (error) throw new Error("local files: place project failed", { cause: error });
      project.local_folder = dir;
      project.local_folder_kind = "new";
      continue;
    }
    if (project.local_folder_kind !== "new") continue;
    if (!isInside(project.local_folder, base)) {
      // A folder Mike made that is not in the Mike folder: the Mike folder
      // was moved and this project's record did not follow (the database
      // was away). Its folder went with the rest, under the same name.
      const there = path.join(base, path.basename(project.local_folder));
      const claimed = projects.some(
        (other) => other !== project && other.local_folder && nameKey(other.local_folder) === nameKey(there),
      );
      if (!claimed && !(await isDirectory(project.local_folder)) && (await isDirectory(there))) {
        await follow(db, project, there);
      }
      continue;
    }
    const wanted = safeName(project.name, "Untitled project");
    if (nameKey(safeName(path.basename(project.local_folder))) === nameKey(wanted)) continue;
    if (!(await isDirectory(project.local_folder))) continue;
    // Its own name is not in its way. Without this the second of two
    // projects called "Lease", whose folder is "Lease (2)", would be renamed
    // on every pass, to "Lease (3)" and back.
    const name = freeNameAmong(wanted, await fs.readdir(base), path.basename(project.local_folder));
    const target = path.join(base, name);
    if (nameKey(target) === nameKey(project.local_folder)) continue;
    const from = project.local_folder;
    try {
      await fs.rename(from, target);
    } catch {
      continue; // In use; the next pass tries again.
    }
    // The project is told where its folder is before anything else, and by
    // itself. If that cannot be recorded, nothing says the folder has a new
    // name, so it gets its old one back and the next pass tries again.
    if (await follow(db, project, target)) continue;
    // Not recorded. Until the old name is back the project's folder reads
    // as missing, which keeps its documents. A name that cannot be put back
    // is said, and remembered for this run: each later pass tries to tell
    // the project where its folder is.
    await fs.rename(target, from).catch((cause) => {
      unrecorded.set(project.id, target);
      reportError(new Error("local files: restore project folder name failed", { cause }), {
        tags: { operation: "local_files.rename_restore" },
        level: "error",
      });
    });
  }
}

/**
 * A project's folder is now at `target`: say so to the project, then to the
 * records of what is in it. False when the project could not be told.
 */
async function follow(db: Db, project: ProjectRow, target: string): Promise<boolean> {
  const from = project.local_folder!;
  const { error } = await db.from("projects").update({ local_folder: target }).eq("id", project.id);
  if (error) {
    reportError(new Error("local files: rename project folder failed", { cause: error }), {
      tags: { operation: "local_files.rename_project" },
      level: "error",
    });
    return false;
  }
  project.local_folder = target;
  // From here the project reads the folder at its new place. Records that
  // do not follow are found again there by the pass, by their contents.
  try {
    await rebase(db, { kind: "project", projectId: project.id }, from, target);
  } catch (cause) {
    reportError(cause, { tags: { operation: "local_files.rename_records" }, level: "error" });
  }
  return true;
}

/**
 * Everything recorded under `from` is now under `to`: a project folder that
 * was renamed, or the whole Mike folder moved. The files have been moved
 * already; this follows them.
 */
async function rebase(
  db: Db,
  what: { kind: "project"; projectId: string } | { kind: "everything"; userId: string },
  from: string,
  to: string,
): Promise<void> {
  const moved = (previous: string) => path.join(to, path.relative(from, previous));
  const under = (value: string | null): value is string => Boolean(value) && isInside(value!, from);
  // Every answer is checked: a row that was not read or not written stops
  // this with what went wrong, and the caller says so. What was written
  // stays written, and running this again writes the rest.
  const checked = <T extends { error: unknown }>(step: string, result: T): T => {
    if (result.error) throw new Error(`local files: ${step} failed`, { cause: result.error });
    return result;
  };

  const projects = db.from("projects").select("id, local_folder");
  const { data: projectRows } = checked(
    "read project folders",
    await (what.kind === "project" ? projects.eq("id", what.projectId) : projects.eq("user_id", what.userId)),
  );
  for (const row of (projectRows ?? []) as { id: string; local_folder: string | null }[]) {
    if (under(row.local_folder)) {
      checked(
        "move project folder",
        await db.from("projects").update({ local_folder: moved(row.local_folder) }).eq("id", row.id),
      );
    }
  }

  for (const table of ["project_subfolders", "library_folders"] as const) {
    if (what.kind === "project" && table === "library_folders") continue;
    const query = db.from(table).select("id, local_path");
    const { data } = checked(
      "read folders",
      await (what.kind === "project" ? query.eq("project_id", what.projectId) : query.eq("user_id", what.userId)),
    );
    for (const row of (data ?? []) as { id: string; local_path: string | null }[]) {
      if (under(row.local_path)) {
        checked("move folder", await db.from(table).update({ local_path: moved(row.local_path) }).eq("id", row.id));
      }
    }
  }

  const documents = db.from("documents").select("id, local_path, local_storage_key");
  const { data: documentRows } = checked(
    "read documents",
    await (what.kind === "project" ? documents.eq("project_id", what.projectId) : documents.eq("user_id", what.userId)),
  );
  for (const row of (documentRows ?? []) as {
    id: string;
    local_path: string | null;
    local_storage_key: string | null;
  }[]) {
    if (!under(row.local_path)) continue;
    const next = moved(row.local_path);
    if (row.local_storage_key) await linkLocalFile(row.local_storage_key, next);
    checked("move document", await db.from("documents").update({ local_path: next }).eq("id", row.id));
  }
}

function watchRoot(root: Root): void {
  if (root.watcher) return;
  try {
    root.watcher = watch(root.dir, { recursive: true, persistent: false }, () => {
      root.dirty = true;
      settleSoon();
    });
    root.watcher.on("error", () => {
      // The folder went away, or the disk did. The minute's rescan finds it
      // again; a watcher is put back on the next pass that sees the folder.
      root.watcher?.close();
      root.watcher = null;
    });
  } catch {
    root.watcher = null;
  }
}

function settleSoon(): void {
  if (!state || state.settle) return;
  state.settle = setTimeout(() => {
    if (!state) return;
    state.settle = null;
    void syncLocalFiles();
  }, SETTLE_MS);
  state.settle.unref();
}

async function refreshRoots(current: State, userId: string): Promise<void> {
  const projects = await listProjects(current.db, userId);
  await settleProjectFolders(current.db, projects);
  const wanted = new Map<string, { dir: string; scope: FolderScope }>();
  wanted.set(LIBRARY_ROOT, { dir: libraryRoot(), scope: { kind: "library", userId } });
  for (const project of projects) {
    if (!project.local_folder) continue;
    wanted.set(project.id, {
      dir: project.local_folder,
      scope: { kind: "project", userId, projectId: project.id },
    });
  }
  for (const [id, root] of current.roots) {
    const next = wanted.get(id);
    if (next && next.dir === root.dir) continue;
    root.watcher?.close();
    current.roots.delete(id);
  }
  for (const [id, next] of wanted) {
    if (current.roots.has(id)) continue;
    current.roots.set(id, {
      id,
      dir: next.dir,
      scope: next.scope,
      watcher: null,
      dirty: true,
      again: false,
      lastPass: 0,
      missing: new Map(),
      rootMissing: false,
    });
  }
}

/** Documents in the app with no file yet, by the folder they belong to. */
async function rootsWithUnplaced(current: State, userId: string, now: number): Promise<Set<string>> {
  const { data } = await current.db
    .from("documents")
    .select("id, project_id, current_version_id")
    .eq("user_id", userId)
    .is("local_path", null)
    .is("org_id", null)
    .or("library_kind.eq.file,library_kind.is.null")
    .limit(500);
  const waiting = new Set<string>();
  const seen = new Set<string>();
  for (const row of (data ?? []) as { id: string; project_id: string | null; current_version_id: string | null }[]) {
    seen.add(row.id);
    if (!row.current_version_id) continue;
    if ((current.unplaced.get(row.id) ?? 0) > now) continue;
    waiting.add(row.project_id ?? LIBRARY_ROOT);
  }
  for (const id of [...current.unplaced.keys()]) if (!seen.has(id)) current.unplaced.delete(id);
  return waiting;
}

async function pass(current: State, options: { everything: boolean }): Promise<void> {
  const userId = current.userId ?? (current.userId = await localUserId(current.db));
  if (!userId) return; // Setup has not made the account yet.
  await ensureMikeFolder(current.db, userId);
  await refreshRoots(current, userId);
  const now = Date.now();
  const appChanged = current.appChanged;
  current.appChanged = false;
  const unplaced = await rootsWithUnplaced(current, userId, now);

  for (const root of current.roots.values()) {
    const due =
      options.everything ||
      appChanged ||
      root.dirty ||
      root.again ||
      unplaced.has(root.id) ||
      // A folder that was not there has no watcher to say it is back
      // (moved back, or its drive connected again): it is looked for on
      // every tick, which costs one look at the disk.
      (root.rootMissing && (await isDirectory(root.dir))) ||
      now - root.lastPass >= RESCAN_MS;
    if (!due) continue;
    root.dirty = false;
    // Watched before it is read, so that a file put there while it is being
    // read is noticed now, not at the next minute's rescan. (Does nothing
    // for a folder that is already watched, or that is not there.)
    watchRoot(root);
    let result: ReconcileResult;
    try {
      result = await reconcileFolder(root.dir, createFolderStore(current.db, root.scope), {
        missing: root.missing,
        graceMs: GONE_AFTER_MS,
        now: Date.now(),
      });
    } catch (error) {
      // One folder that cannot be read must not stop the others, and the
      // same failure every pass is one report, not one a second.
      root.lastPass = Date.now();
      reportError(error, { tags: { operation: "local_files.reconcile" }, level: "warning" });
      continue;
    }
    root.lastPass = Date.now();
    root.again = result.again;
    if (
      result.rootMissing !== root.rootMissing ||
      result.added + result.changed + result.moved + result.removed + result.placed + result.folders > 0
    ) {
      revisions.set(root.id, (revisions.get(root.id) ?? 0) + 1);
    }
    root.rootMissing = result.rootMissing;
    if (result.rootMissing) {
      root.watcher?.close();
      root.watcher = null;
    } else {
      watchRoot(root);
    }
    if (unplaced.has(root.id)) {
      // Whatever is still without a file could not be placed: not yet
      // uploaded, or not a kind of document that is kept in the folder.
      const { data } = await current.db
        .from("documents")
        .select("id")
        .eq("user_id", userId)
        .is("local_path", null)
        .limit(500);
      for (const row of (data ?? []) as { id: string }[]) {
        if (!current.unplaced.has(row.id)) current.unplaced.set(row.id, Date.now() + 10_000);
      }
    }
  }
  if ([...current.roots.values()].some((root) => root.again)) settleLater();
}

function settleLater(): void {
  if (!state) return;
  const timer = setTimeout(() => void syncLocalFiles(), GONE_AFTER_MS + 100);
  timer.unref();
}

/**
 * Look at every folder that is due, now. Resolves when that pass, and any
 * asked for while it ran, has finished.
 */
export async function syncLocalFiles(options: { everything?: boolean } = {}): Promise<void> {
  const current = state;
  if (!current) return;
  // The Mike folder is on its way somewhere else. A look now would find
  // half of it at each place; the move ends with a look at everything.
  if (current.moving) {
    if (options.everything) current.appChanged = true;
    return;
  }
  if (current.running) {
    const running = current.running;
    current.queued = true;
    if (options.everything) current.appChanged = true;
    await running;
    if (state !== current) return;
    // The pass asked for here is the one after the one that was running.
    // Another caller may have started it already: wait for that one too.
    if (current.running && current.running !== running) {
      await current.running;
      return;
    }
    if (current.queued) return syncLocalFiles(options);
    return;
  }
  current.queued = false;
  current.running = pass(current, { everything: options.everything === true })
    .catch((error) => {
      reportError(error, { tags: { operation: "local_files.sync" }, level: "warning" });
    })
    .finally(() => {
      current.running = null;
    });
  await current.running;
  if (state === current && current.queued) return syncLocalFiles();
}

/** Something was changed through the app: look again shortly. */
export function noteAppChange(): void {
  if (!state) return;
  state.appChanged = true;
  settleSoon();
}

/**
 * `connect` is called only where there are folders to keep in step (the
 * desktop app): every other install starts without asking for a database
 * here, whatever state its configuration is in.
 */
export function startLocalFiles(connect: () => Db): void {
  if (!localFilesEnabled() || state) return;
  state = {
    db: connect(),
    roots: new Map(),
    timer: null,
    settle: null,
    running: null,
    queued: false,
    moving: false,
    appChanged: false,
    userId: null,
    unplaced: new Map(),
  };
  state.timer = setInterval(() => void syncLocalFiles(), TICK_MS);
  state.timer.unref();
  listenForChosenFolders();
  void syncLocalFiles({ everything: true });
}

export async function stopLocalFiles(): Promise<void> {
  const current = state;
  if (!current) return;
  state = null;
  stopListeningForChosenFolders();
  if (current.timer) clearInterval(current.timer);
  if (current.settle) clearTimeout(current.settle);
  for (const root of current.roots.values()) root.watcher?.close();
  await current.running?.catch(() => {});
}

/**
 * A number per folder that goes up each time a pass changed what the app
 * holds for it. A page compares the number with the one it last saw to know
 * that its list is out of date; it says nothing of what changed.
 */
export function localFilesRevisions(): { library: string; projects: Record<string, string> } {
  const projects: Record<string, string> = {};
  for (const [id, count] of revisions) {
    if (id !== LIBRARY_ROOT) projects[id] = `${STARTED}.${count}`;
  }
  return { library: `${STARTED}.${revisions.get(LIBRARY_ROOT) ?? 0}`, projects };
}

/** Whether a project's folder could not be found on the last look. */
export function projectFolderMissing(projectId: string): boolean {
  return state?.roots.get(projectId)?.rootMissing === true;
}

export type MoveResult =
  | { ok: true; folder: string }
  | { ok: false; reason: "not_running" | "same" | "inside" | "not_empty" | "failed" };

/**
 * Move the Mike folder, documents and all, to `parent/Mike`. Nothing is
 * watched while it moves, so the move is not mistaken for every document
 * being deleted. `parent` is a folder the person chose (see
 * localFiles.chosen.ts), never a path out of a request.
 */
export async function moveMikeFolder(parent: string): Promise<MoveResult> {
  const current = state;
  const from = mikeFolder();
  if (!current || !from) return { ok: false, reason: "not_running" };
  const to = path.join(path.resolve(parent), path.basename(from));
  if (nameKey(to) === nameKey(from)) return { ok: false, reason: "same" };
  if (isInside(to, from)) return { ok: false, reason: "inside" };
  // Something is there already: only an empty folder gives way to the move.
  const there = await fs.lstat(to).catch(() => null);
  if (there && !there.isDirectory()) return { ok: false, reason: "not_empty" };
  if (there) {
    const entries = await fs.readdir(to).catch(() => ["?"]);
    if (entries.length > 0) return { ok: false, reason: "not_empty" };
  }

  if (current.moving) return { ok: false, reason: "failed" };
  // No pass starts from here until the move is over, and any that is
  // running, or was started by one that was, is waited for first.
  current.moving = true;
  while (current.running) await current.running.catch(() => {});
  if (state !== current) return { ok: false, reason: "not_running" };
  const timer = current.timer;
  if (timer) clearInterval(timer);
  current.timer = null;
  for (const root of current.roots.values()) root.watcher?.close();
  current.roots.clear();
  const moved = (async () => {
    try {
      await fs.mkdir(path.dirname(to), { recursive: true });
      // Remove the empty folder, and nothing else: one filled since the
      // check above stops the move.
      await fs.rmdir(to).catch((error: NodeJS.ErrnoException) => {
        if (error?.code !== "ENOENT") throw error;
      });
      try {
        await fs.rename(from, to);
      } catch (error) {
        // Another disk: copy everything, then remove the original.
        if ((error as NodeJS.ErrnoException)?.code !== "EXDEV") throw error;
        await copyAcross(from, to);
        // Everything is at the new place now. Whatever cannot be removed from
        // the old one is a copy left behind, not a reason to call the move
        // failed and go on reading a folder that is half gone.
        await fs.rm(from, { recursive: true, force: true }).catch((error) => {
          reportError(error, { tags: { operation: "local_files.move_cleanup" }, level: "warning" });
        });
      }
    } catch (error) {
      reportError(error, { tags: { operation: "local_files.move" }, level: "error" });
      return { ok: false as const, reason: "failed" as const };
    }
    // From here the folder is at the new place, whatever else happens, and
    // the answer says so: the app must read it there from now on. A record
    // that could not be made to follow is put right by the next pass, which
    // knows a document by its contents when its file is not where it was.
    setMikeFolder(to);
    try {
      const userId = current.userId ?? (await localUserId(current.db));
      if (userId) await rebase(current.db, { kind: "everything", userId }, from, to);
    } catch (error) {
      reportError(error, { tags: { operation: "local_files.move_records" }, level: "error" });
    }
    return { ok: true as const, folder: to };
  })();
  current.running = moved.then(() => undefined);
  const result = await moved;
  current.running = null;
  current.moving = false;
  if (state !== current) return result;
  current.timer = setInterval(() => void syncLocalFiles(), TICK_MS);
  current.timer.unref();
  void syncLocalFiles({ everything: true });
  return result;
}

/**
 * Copy the Mike folder to another disk. The destination is made here, and
 * only if nothing is there, so that nothing of anyone else's is written over,
 * and so that what a failed copy leaves behind is this copy's own to remove.
 */
export async function copyAcross(from: string, to: string): Promise<void> {
  await fs.mkdir(to);
  try {
    const before = await stamps(from);
    // Piece by piece into the folder just made: a copy of the whole refuses
    // a destination that is there at all, even this empty one.
    for (const name of await fs.readdir(from)) {
      await fs.cp(path.join(from, name), path.join(to, name), {
        recursive: true,
        preserveTimestamps: true,
        force: false,
        errorOnExist: true,
      });
    }
    // Something saved, added or removed in the original while it was copied
    // may not be in the copy, and the original is removed next. The move is
    // given up instead, with the original as it is: it can be asked for
    // again. (A save in the instant after this look is still not seen.)
    const after = await stamps(from);
    const same = before.size === after.size && [...before].every(([file, stamp]) => after.get(file) === stamp);
    if (!same) throw new Error("local files: the Mike folder changed while it was copied");
  } catch (failure) {
    // Half a copy is of no use, and would be in the way of trying again.
    await fs.rm(to, { recursive: true, force: true }).catch(() => {});
    throw failure;
  }
}

/** Every file under `dir`, with its size and the time it was last written. */
async function stamps(dir: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const info = await fs.stat(file).catch(() => null);
    found.set(file, info ? `${info.size}:${info.mtimeMs}` : "gone");
  }
  return found;
}

/**
 * A project's folder was moved or renamed outside Mike and the person has
 * said where it is now. The documents keep their place in it.
 */
export async function relocateProjectFolder(
  db: Db,
  args: { userId: string; projectId: string; folder: string },
): Promise<boolean> {
  const { data } = await db
    .from("projects")
    .select("id, local_folder")
    .eq("id", args.projectId)
    .eq("user_id", args.userId)
    .maybeSingle();
  const from = (data as { local_folder: string | null } | null)?.local_folder;
  if (!from) return false;
  const to = path.resolve(args.folder);
  await state?.running?.catch(() => {});
  await rebase(db, { kind: "project", projectId: args.projectId }, from, to);
  // An existing-folder project from now on, wherever it was made.
  await db
    .from("projects")
    .update({ local_folder: to, local_folder_kind: "existing" })
    .eq("id", args.projectId);
  unrecorded.delete(args.projectId); // The person has said where it is.
  const root = state?.roots.get(args.projectId);
  if (root) {
    root.watcher?.close();
    state!.roots.delete(args.projectId);
  }
  noteAppChange();
  return true;
}

/** The home folder, for the rules about which folders a project can be made from. */
export function homeFolder(): string {
  return os.homedir();
}
