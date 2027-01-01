// The app's settings: a plain JSON file in userData holding the window's
// size, the tabs to bring back, and where the Mike folder is.
//
// A save that cannot be written (a full disk, a file another program holds)
// is not lost. What it meant to save is kept for the rest of this run, is
// what `load` answers with, and is tried again shortly and with every later
// save until it is written. So the app never goes by one thing while its
// file says another for longer than the disk refuses it: the Mike folder is
// read where it was moved to even if that could not be written down at once.
//
// A file that is there but cannot be read is not taken for an empty one.
// Nothing is written over it until it has been read, in this run or now:
// otherwise the few settings of one save would replace all of them.
//
// The file is written beside itself and renamed into place, so a write that
// fails half way leaves the settings that were there, not half a file.

const fs = require("node:fs");
const path = require("node:path");

const RETRY_MS = 5_000;

function later(run, ms) {
  const timer = setTimeout(run, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

function createSettings(file, { files = fs, log = console.error, retry = later } = {}) {
  // All the settings as last read or written in this run; null until then.
  let known = null;
  // What has been asked to be saved and is not yet in the file.
  let pending = {};
  let cancelRetry = null;

  // All the settings in the file, or null when the file would not say. A
  // file that is not there, or that holds no settings, holds none.
  function read() {
    let text;
    try {
      text = files.readFileSync(file(), "utf8");
    } catch (err) {
      if (err?.code !== "ENOENT") return null;
      text = "{}";
    }
    try {
      const parsed = JSON.parse(text);
      known = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      known = {};
    }
    return known;
  }

  const load = () => ({ ...(read() ?? known ?? {}), ...pending });

  function write(next) {
    const target = file();
    const beside = `${target}.saving`;
    files.mkdirSync(path.dirname(target), { recursive: true });
    try {
      files.writeFileSync(beside, JSON.stringify(next, null, 2));
      files.renameSync(beside, target);
    } catch (err) {
      try {
        files.rmSync(beside, { force: true });
      } catch {
        // Nothing was left beside the file, or it cannot be removed either.
      }
      throw err;
    }
  }

  function save(patch = {}) {
    pending = { ...pending, ...patch };
    cancelRetry?.();
    cancelRetry = null;
    try {
      const base = read() ?? known;
      if (!base) throw new Error("the settings file cannot be read, so it is not written over");
      const next = { ...base, ...pending };
      write(next);
      known = next;
      pending = {};
    } catch (err) {
      log("[mike-desktop] failed to save settings", err);
      cancelRetry = retry(() => {
        cancelRetry = null;
        if (Object.keys(pending).length > 0) save();
      }, RETRY_MS);
    }
    return load();
  }

  /** Whether something asked to be saved is still only held in memory. */
  const waiting = (key) => Object.hasOwn(pending, key);

  return { load, save, waiting };
}

module.exports = { createSettings };
