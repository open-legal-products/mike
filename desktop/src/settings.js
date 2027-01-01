// The app's settings: a plain JSON file in userData holding the window's
// size, the tabs to bring back, and where the Mike folder is.
//
// A save that cannot be written (a full disk, a file another program holds)
// is not lost. Everything it meant to save is kept for the rest of this run,
// is what `load` answers with, and is tried again shortly and with every
// later save until it is written. So the app never goes by one thing while
// its file says another for longer than the disk refuses it: the Mike folder
// is read where it was moved to even if that could not be written down at
// once.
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
  // While a save has not been written: all the settings as they should be,
  // and the names that are new in them.
  let held = null;
  let unsaved = new Set();
  let cancelRetry = null;

  function read() {
    try {
      return JSON.parse(files.readFileSync(file(), "utf8"));
    } catch {
      return {};
    }
  }

  const load = () => ({ ...(held ?? read()) });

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
    const next = { ...load(), ...patch };
    cancelRetry?.();
    cancelRetry = null;
    try {
      write(next);
      held = null;
      unsaved = new Set();
    } catch (err) {
      log("[mike-desktop] failed to save settings", err);
      held = next;
      for (const key of Object.keys(patch)) unsaved.add(key);
      cancelRetry = retry(() => {
        cancelRetry = null;
        if (held) save();
      }, RETRY_MS);
    }
    return next;
  }

  /** Whether something asked to be saved is still only held in memory. */
  const waiting = (key) => unsaved.has(key);

  return { load, save, waiting };
}

module.exports = { createSettings };
