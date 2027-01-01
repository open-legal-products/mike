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

async function ensureMikeFolder(): Promise<void> {
  for (const dir of [libraryRoot(), projectsRoot(), exportsRoot()]) {
    await fs.mkdir(dir, { recursive: true });
  }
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
 * Give a project made without a folder one of its own in ~/Mike/Projects, and
 * keep that folder's name in step with the project's. A folder the person
 * chose themselves is never renamed.
 */
async function settleProjectFolders(db: Db, projects: ProjectRow[]): Promise<void> {
  const base = projectsRoot();
  for (const project of projects) {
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
    if (!isInside(project.local_folder, base)) continue;
    const wanted = safeName(project.name, "Untitled project");
    if (nameKey(safeName(path.basename(project.local_folder))) === nameKey(wanted)) continue;
    if (!(await isDirectory(project.local_folder))) continue;
    const taken = new Set((await fs.readdir(base)).map(nameKey));
    const name = freeName(wanted, (candidate) => taken.has(nameKey(candidate)));
    const target = path.join(base, name);
    try {
      await fs.rename(project.local_folder, target);
    } catch {
      continue; // In use; the next pass tries again.
    }
    await rebase(db, { kind: "project", projectId: project.id }, project.local_folder, target);
    project.local_folder = target;
  }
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

  const projects = db.from("projects").select("id, local_folder");
  const { data: projectRows } = await (what.kind === "project"
    ? projects.eq("id", what.projectId)
    : projects.eq("user_id", what.userId));
  for (const row of (projectRows ?? []) as { id: string; local_folder: string | null }[]) {
    if (under(row.local_folder)) {
      await db.from("projects").update({ local_folder: moved(row.local_folder) }).eq("id", row.id);
    }
  }

  for (const table of ["project_subfolders", "library_folders"] as const) {
    if (what.kind === "project" && table === "library_folders") continue;
    const query = db.from(table).select("id, local_path");
    const { data } = await (what.kind === "project"
      ? query.eq("project_id", what.projectId)
      : query.eq("user_id", what.userId));
    for (const row of (data ?? []) as { id: string; local_path: string | null }[]) {
      if (under(row.local_path)) {
        await db.from(table).update({ local_path: moved(row.local_path) }).eq("id", row.id);
      }
    }
  }

  const documents = db.from("documents").select("id, local_path, local_storage_key");
  const { data: documentRows } = await (what.kind === "project"
    ? documents.eq("project_id", what.projectId)
    : documents.eq("user_id", what.userId));
  for (const row of (documentRows ?? []) as {
    id: string;
    local_path: string | null;
    local_storage_key: string | null;
  }[]) {
    if (!under(row.local_path)) continue;
    const next = moved(row.local_path);
    if (row.local_storage_key) await linkLocalFile(row.local_storage_key, next);
    await db.from("documents").update({ local_path: next }).eq("id", row.id);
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
  await ensureMikeFolder();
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
      result.added + result.changed + result.moved + result.removed + result.placed > 0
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
  if (current.running) {
    current.queued = true;
    if (options.everything) current.appChanged = true;
    await current.running;
    if (state === current && current.queued && !current.running) return syncLocalFiles(options);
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

  await current.running?.catch(() => {});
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
        await fs.cp(from, to, { recursive: true, preserveTimestamps: true, errorOnExist: true });
        await fs.rm(from, { recursive: true, force: true });
      }
      setMikeFolder(to);
      const userId = current.userId ?? (await localUserId(current.db));
      if (userId) await rebase(current.db, { kind: "everything", userId }, from, to);
      return { ok: true as const, folder: to };
    } catch (error) {
      reportError(error, { tags: { operation: "local_files.move" }, level: "error" });
      return { ok: false as const, reason: "failed" as const };
    }
  })();
  current.running = moved.then(() => undefined);
  const result = await moved;
  current.running = null;
  current.timer = setInterval(() => void syncLocalFiles(), TICK_MS);
  current.timer.unref();
  void syncLocalFiles({ everything: true });
  return result;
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
