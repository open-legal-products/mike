// Moving one of the person's files or folders to the Trash (the Recycle Bin
// on Windows).
//
// The page deletes the document's record once this says the file is dealt
// with, so "dealt with" is said only of a file that went to the Trash or
// that is plainly not there. A path that cannot be looked at (a folder the
// person may not read, a disk that does not answer) is neither: the file may
// well be there, and would come back as a new document.

const fs = require("node:fs");

// "there", "gone", or "unknown" when the disk would not say.
async function standing(target, files = fs.promises) {
  try {
    await files.lstat(target);
    return "there";
  } catch (err) {
    return err?.code === "ENOENT" || err?.code === "ENOTDIR" ? "gone" : "unknown";
  }
}

// True when nothing of the person's is left at `target`.
async function moveToTrash(target, { trash, what, log = console.error, files = fs.promises }) {
  const found = await standing(target, files);
  if (found === "gone") return true;
  if (found === "unknown") {
    log(`[mike-desktop] could not look at ${what} to move it to the Trash`);
    return false;
  }
  try {
    await trash(target);
    return true;
  } catch (err) {
    log(`[mike-desktop] could not move ${what} to the Trash`, err);
    return false;
  }
}

module.exports = { standing, moveToTrash };
