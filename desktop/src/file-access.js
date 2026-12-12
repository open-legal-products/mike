// The set-up screen's folder question: where Mike saves the files a person
// downloads from it. It proposes a "Mike" folder in the home folder, which
// macOS does not guard, and the person can choose another one through the
// system folder picker, which grants Mike access to what was picked.
//
// The answer lives in settings.json as saveFolder: { path, decidedAt }. A
// later save that cannot write there goes through the save dialog instead,
// and the problem is kept as saveFolderProblem for the screen to show.

const fs = require("fs");
const path = require("path");
const { recordedLoginChoice } = require("./login-item");

/**
 * The folder the screen proposes. MIKE_DOWNLOAD_DIR (e2e) replaces it, and
 * under any packaged suite (MIKE_USER_DATA_DIR set) it lies inside that test
 * profile, so no test run creates a real ~/Mike.
 */
function defaultSaveFolder({ home, env = process.env }) {
  if (env.MIKE_DOWNLOAD_DIR) return env.MIKE_DOWNLOAD_DIR;
  if (env.MIKE_USER_DATA_DIR) return path.join(env.MIKE_USER_DATA_DIR, "home", "Mike");
  return path.join(home, "Mike");
}

/** The recorded folder, or null when the person has not chosen one yet. */
function recordedSaveFolder(settings) {
  const folder = settings?.saveFolder?.path;
  return typeof folder === "string" && path.isAbsolute(folder) ? folder : null;
}

/**
 * The settings patch that records a folder. It also drops the answer the
 * earlier version of the screen stored about the Downloads folder, and any
 * problem seen with the previous folder.
 */
function saveFolderPatch(folder, now = new Date()) {
  if (typeof folder !== "string" || !path.isAbsolute(folder)) throw new Error(`The folder must be an absolute path, got ${folder}`);
  return { saveFolder: { path: folder, decidedAt: now.toISOString() }, saveFolderProblem: undefined, downloadsAccess: undefined };
}

/** The problem last seen saving to the recorded folder, if it is still that folder. */
function saveFolderProblem(settings) {
  const problem = settings?.saveFolderProblem;
  const folder = recordedSaveFolder(settings);
  return folder && problem?.path === folder && typeof problem.code === "string" ? problem.code : null;
}

/** Keep (or with no code, clear) the problem seen saving to `folder`. */
const problemPatch = (folder, code, now = new Date()) =>
  ({ saveFolderProblem: code ? { path: folder, code, at: now.toISOString() } : undefined });

/**
 * Until the person has chosen a folder and answered "Open Mike
 * when you log in". An answer from the earlier Downloads question does not
 * count, so those installations are asked once more.
 */
function fileAccessScreenDue(settings, platform) {
  return (platform === "darwin" || platform === "win32") && (recordedSaveFolder(settings) === null || recordedLoginChoice(settings) === null);
}

const errorCode = (error) => (typeof error?.code === "string" ? error.code : "EUNKNOWN");
const checkFile = (folder) => path.join(folder, `.mike-write-check-${process.pid}`);

/**
 * Whether Mike can save into the folder: create it if missing, then write and
 * remove a small file. Returns null, or the error code that stopped it
 * (EPERM or EACCES when macOS or the file system refuses, ENOENT or EROFS
 * when the volume is gone or read-only).
 */
function folderWriteProblem(folder, fsImpl = fs) {
  try {
    fsImpl.mkdirSync(folder, { recursive: true });
    fsImpl.writeFileSync(checkFile(folder), "");
    fsImpl.rmSync(checkFile(folder), { force: true });
    return null;
  } catch (error) {
    return errorCode(error);
  }
}

/** The same check without blocking the main process, for the screen. */
async function folderWriteProblemAsync(folder, fsp = fs.promises) {
  try {
    await fsp.mkdir(folder, { recursive: true });
    await fsp.writeFile(checkFile(folder), "");
    await fsp.rm(checkFile(folder), { force: true });
    return null;
  } catch (error) {
    return errorCode(error);
  }
}

/**
 * Where a download goes. Without a chosen folder (a self-hosted workspace,
 * or a platform without the screen) it is saved to `fallback`,
 * the Downloads folder, as Mike always has. With one it is saved there when
 * Mike can write to it; otherwise the save dialog asks, opening in
 * `fallback`, and `problem` is the error code to keep for the screen.
 */
function decideDownload({ folder, fallback, writeProblem }) {
  if (!folder) return { saveTo: "folder", dir: fallback };
  const problem = writeProblem(folder);
  if (problem) return { saveTo: "dialog", dir: fallback, problem };
  return { saveTo: "folder", dir: folder };
}

/**
 * The folder picker's answer. MIKE_E2E_PICK_FOLDER stands in for the panel
 * under test: a path is the folder picked, an empty value is Cancel.
 * Returns the folder, or null when cancelled.
 */
async function pickFolder({ current, env = process.env, showOpenDialog }) {
  if (env.MIKE_E2E_PICK_FOLDER !== undefined) return env.MIKE_E2E_PICK_FOLDER || null;
  const result = await showOpenDialog({
    title: "Choose where Mike saves files",
    buttonLabel: "Choose",
    defaultPath: current,
    properties: ["openDirectory", "createDirectory"],
  });
  return result.canceled || !result.filePaths?.length ? null : result.filePaths[0];
}

module.exports = {
  decideDownload,
  defaultSaveFolder,
  fileAccessScreenDue,
  folderWriteProblem,
  folderWriteProblemAsync,
  pickFolder,
  problemPatch,
  recordedSaveFolder,
  saveFolderPatch,
  saveFolderProblem,
};
