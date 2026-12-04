// The first-run explanation of what Mike keeps on this Mac, and the answer to
// its one question: may Mike save downloads straight to the Downloads folder?
//
// The app is not sandboxed, so macOS only gates its protected folders
// (Downloads among them) through its own privacy prompt, shown the first time
// the app reads one. Asking upfront means reading the folder when the person
// chooses to, and remembering what came of it in settings.json.

const fs = require("fs");
const { recordedLoginChoice } = require("./login-item");

const OUTCOMES = new Set(["granted", "denied", "skipped"]);
const SETTINGS_KEY = "downloadsAccess";

/** The recorded answer, or null when the person has not been asked yet. */
function recordedOutcome(settings) {
  const outcome = settings?.[SETTINGS_KEY]?.outcome;
  return OUTCOMES.has(outcome) ? outcome : null;
}

/** The settings patch that records an answer. */
function outcomePatch(outcome, now = new Date()) {
  if (!OUTCOMES.has(outcome)) throw new Error(`Unknown Downloads access outcome: ${outcome}`);
  return { [SETTINGS_KEY]: { outcome, decidedAt: now.toISOString() } };
}

/**
 * macOS only, until the person has answered both questions on the set-up
 * screen: Downloads access and opening at login.
 */
function fileAccessScreenDue(settings, platform) {
  return platform === "darwin" && (recordedOutcome(settings) === null || recordedLoginChoice(settings) === null);
}

const isPermissionError = (error) => error?.code === "EPERM" || error?.code === "EACCES";

// Packaged e2e runs answer for macOS, so no real privacy prompt can appear on
// the test machine: "granted" or "denied" replaces every read of the folder.
function accessOverride(env = process.env) {
  const value = env.MIKE_E2E_DOWNLOADS_ACCESS;
  return value === "granted" || value === "denied" ? value : null;
}

/**
 * Read one entry of the folder: the read macOS gates. A missing folder is no
 * permission problem; saving a download creates it.
 */
async function probeFolder(dir, { fsp = fs.promises, env = process.env } = {}) {
  const override = accessOverride(env);
  if (override) return override;
  let handle;
  try {
    handle = await fsp.opendir(dir);
    await handle.read();
    return "granted";
  } catch (error) {
    return isPermissionError(error) ? "denied" : "granted";
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** The same read, synchronously, for the download handler. */
function folderReadable(dir, { fsImpl = fs, env = process.env } = {}) {
  const override = accessOverride(env);
  if (override) return override === "granted";
  let handle;
  try {
    handle = fsImpl.opendirSync(dir);
    handle.readSync();
    return true;
  } catch (error) {
    return !isPermissionError(error);
  } finally {
    try { handle?.closeSync(); } catch { /* already closed */ }
  }
}

/**
 * Where a download goes: "folder" saves it to the Downloads folder without a
 * dialog, as Mike always has; "dialog" lets the person choose, which macOS
 * accepts without access to Downloads. `record` is an outcome to store, set
 * when access granted earlier has since been turned off in System Settings.
 * Someone never asked (a cloud or self-hosted workspace) keeps the old
 * behaviour.
 */
function decideDownload({ platform, outcome, readable }) {
  if (platform !== "darwin") return { saveTo: "folder" };
  if (outcome === "denied" || outcome === "skipped") return { saveTo: "dialog" };
  if (outcome === "granted" && !readable()) return { saveTo: "dialog", record: "denied" };
  return { saveTo: "folder" };
}

module.exports = {
  accessOverride,
  decideDownload,
  fileAccessScreenDue,
  folderReadable,
  isPermissionError,
  outcomePatch,
  probeFolder,
  recordedOutcome,
};
