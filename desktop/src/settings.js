// The app's settings: a plain JSON file in userData holding the window's
// size, the tabs to bring back, and where the Mike folder is.
//
// A save that cannot be written (a full disk, a file another program holds)
// is not lost. What it meant to save is kept for the rest of this run, is
// what `load` answers with, and is written with the next save that works.
// So the app never goes by one thing while its file says another for longer
// than the disk refuses it: the Mike folder is read where it was moved to
// even if that could not be written down at once.

const fs = require("node:fs");
const path = require("node:path");

function createSettings(file, { files = fs, log = console.error } = {}) {
  let unsaved = {};

  function load() {
    let saved = {};
    try {
      saved = JSON.parse(files.readFileSync(file(), "utf8"));
    } catch {
      saved = {};
    }
    return { ...saved, ...unsaved };
  }

  function save(patch) {
    const next = { ...load(), ...patch };
    try {
      files.mkdirSync(path.dirname(file()), { recursive: true });
      files.writeFileSync(file(), JSON.stringify(next, null, 2));
      unsaved = {};
    } catch (err) {
      log("[mike-desktop] failed to save settings", err);
      unsaved = { ...unsaved, ...patch };
    }
    return next;
  }

  /** Whether something asked to be saved is still only held in memory. */
  const waiting = (key) => Object.prototype.hasOwnProperty.call(unsaved, key);

  return { load, save, waiting };
}

module.exports = { createSettings };
