/**
 * What is known, while this backend runs, about projects that are being
 * given a folder by a request. The pass that keeps the folders in step
 * (localFiles.sync.ts) asks here before it makes a folder of Mike's own for
 * a project that has none. (Only the desktop app's backend gives folders to
 * projects, and it is one process.)
 */

/**
 * Whether a folder is free, and giving it to a project, are two steps: the
 * person's projects are read, and some time later one of them is written.
 * Run through here, one person's requests take those steps one after the
 * other, so of two that ask for the same folder the second reads what the
 * first wrote, and is refused.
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

/**
 * A request of this person's is giving a project a folder right now. A
 * project made from a folder of their own is, for a moment, a project with
 * no folder: it is not to be made one in the Mike folder in that moment.
 */
export function givingAFolder(userId: string): boolean {
  return attaching.has(userId);
}

/**
 * Projects Mike must not make a folder for: one that was to be made from a
 * folder of the person's own, could not be given it, and could not be taken
 * back either. It is taken back as soon as that works; until then it stays
 * as it is, without a folder it was never meant to have.
 */
const withheld = new Set<string>();
export function withholdProjectFolder(projectId: string): void {
  withheld.add(projectId);
}
export function releaseProjectFolder(projectId: string): void {
  withheld.delete(projectId);
}
export function projectFolderWithheld(projectId: string): boolean {
  return withheld.has(projectId);
}
