// How children that read untrusted documents (the parser, LibreOffice) get a
// user of their own, so they cannot read the backend's environment (its
// secrets) from /proc/<pid>/environ, trace it or signal it.
import { spawn, spawnSync } from "node:child_process";
import { chmod, chown, rm, rmdir, unlink } from "node:fs/promises";
import { extractionUserId } from "./limits";
import { logError } from "../log";

/** How long a killed child may take to exit before its job stops waiting for it. */
export const KILL_CONFIRM_MS = 5_000;

/**
 * The parser user (EXTRACTION_USER_ID) when children should run as it, and
 * how: a root backend has spawn() set the ids; any other backend goes through
 * the backend image's setuid helper (MIKE_PARSER_HELPER,
 * backend/office/as-parser.c). Null when no parser user is set, on Windows,
 * and when this process already is the parser user.
 */
export function parserUser(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  backendUserId: number | null = process.getuid?.() ?? null,
): { uid: number; helper: string | null } | null {
  if (platform === "win32") return null;
  const uid = extractionUserId(env);
  if (uid === null || uid === backendUserId) return null;
  const helper = backendUserId !== 0 ? env.MIKE_PARSER_HELPER?.trim() || null : null;
  return { uid, helper };
}

/**
 * Hand a directory the backend created to the parser user's group. The
 * backend keeps ownership, so it can still remove what it made, and a
 * parser cannot rename the directory away. A backend that is not root needs
 * to be a member of that group (the image's mike-backend is).
 */
export async function shareWithParser(target: string, gid: number, mode: number): Promise<void> {
  await chown(target, -1, gid);
  await chmod(target, mode);
}

/**
 * Kill a parser user's process group. A backend that is not root cannot
 * signal it itself. A kill the helper could not make (at the process limit,
 * say) is logged; callers stop waiting for the child after KILL_CONFIRM_MS.
 */
export function killAsParser(helper: string, pid: number): void {
  let reported = false;
  const report = (reason: string) => {
    if (reported) return;
    reported = true;
    logError("parser-user", "The parser user's process group could not be killed", { pid, reason });
  };
  try {
    const child = spawn(helper, ["kill", String(pid)], { env: {}, stdio: "ignore" });
    child.once("error", (error: NodeJS.ErrnoException) => report(error.code ?? error.message));
    child.once("exit", (code, signal) => {
      if (code !== 0) report(`${helper} exited with ${code ?? signal}`);
    });
    child.unref();
  } catch (error) {
    report((error as NodeJS.ErrnoException).code ?? String(error));
  }
}

/**
 * Remove a workspace shared with the parser user. A parser can swap anything
 * inside it for a link, so this process never walks it. The parser user
 * removes what it may: the image's helper, or `rm` that a root backend starts
 * as that user. This process then removes only `own`, the entries it made
 * itself, deepest first, and the workspace. The caller lists only entries a
 * parser cannot rename (each in a sticky directory). Rejects when anything
 * remains.
 */
export async function removeSharedWorkspace(
  directory: string,
  user: { uid: number; helper: string | null } | null,
  own: string[] = [],
): Promise<void> {
  if (!user) {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    return;
  }
  // What the parser user could not remove shows up below as a directory
  // that is not empty.
  await new Promise<void>((resolve) => {
    try {
      const child = user.helper
        ? spawn(user.helper, ["remove", directory], { env: {}, stdio: "ignore" })
        : spawn("rm", ["-rf", "--", directory], {
            env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
            uid: user.uid,
            gid: user.uid,
            stdio: "ignore",
          });
      child.once("error", () => resolve());
      child.once("close", () => resolve());
    } catch {
      resolve();
    }
  });
  for (const entry of [...own, directory]) {
    try {
      await rmdir(entry);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOTDIR") await unlink(entry);
      else if (code !== "ENOENT") throw error;
    }
  }
}

/**
 * Have the parser user remove the sockets that killed conversions left in
 * the jail's /tmp. Neither it nor this process may list that directory; the
 * helper opens it as root first. Nothing waits for the result.
 */
export function sweepJailAsParser(helper: string): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      const child = spawn(helper, ["sweep"], { env: {}, stdio: "ignore" });
      child.once("error", () => resolve());
      child.once("close", () => resolve());
    } catch {
      resolve();
    }
  });
}

/**
 * Why the helper cannot start children as the parser user, or null when it
 * can. It runs the helper's own check, which makes the same switch and enters
 * LibreOffice's jail, so a runtime that blocks setuid (no-new-privileges, a
 * nosuid mount, dropped CAP_SETUID/CAP_SETGID) or chroot (CAP_SYS_CHROOT) is
 * caught at startup rather than on the first upload.
 */
export function parserHelperProblem(
  helper: string,
  uid: number,
  groups: number[] = process.getgroups?.() ?? [],
): string | null {
  const result = spawnSync(helper, ["check"], { env: {}, encoding: "utf8", timeout: 10_000 });
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code ?? result.error.message;
    return `${helper} could not be run (${code}).`;
  }
  if (result.status !== 0) {
    const said = result.stderr.trim().replace(/([^.])$/, "$1.");
    return said || `${helper} exited with ${result.status ?? result.signal}.`;
  }
  const target = Number(result.stdout.trim());
  if (target !== uid) {
    return `${helper} switches to user ${result.stdout.trim()}, not EXTRACTION_USER_ID ${uid}.`;
  }
  if (!groups.includes(uid)) {
    return `the backend is not a member of group ${uid}, so it cannot share conversion workspaces with that user. Run the image as user 10002 or mike-backend, without overriding its group (an explicit "10002:10002" drops the image's supplementary groups).`;
  }
  return null;
}
