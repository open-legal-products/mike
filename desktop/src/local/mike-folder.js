// The Mike folder: where the person's documents are kept, as ordinary files
// they can open in Finder or Explorer.
//
//   ~/Mike/Library            the library
//   ~/Mike/Projects/<name>    a project Mike made a folder for
//   ~/Mike/Exports            what the person exports
//
// It is made in the home folder on first launch without asking, and can be
// moved from the File menu. Mike's own working files (the database, saved
// versions, extracted text, keys, logs, window settings) are not in it: they
// stay in the app's data folder.

const fs = require("node:fs");
const path = require("node:path");

const FOLDER_NAME = "Mike";
// The parts the shell makes. The Library is the backend's to make.
const PARTS = ["Projects", "Exports"];

// Where the folder is: where it was moved to, else ~/Mike. MIKE_FOLDER_DIR
// is a test seam, honoured only alongside the relocated user data directory
// that tests already use, so a stray variable cannot move a real folder.
function mikeFolderPath({ settings = {}, home, env = process.env }) {
  if (env.MIKE_USER_DATA_DIR && env.MIKE_FOLDER_DIR && path.isAbsolute(env.MIKE_FOLDER_DIR)) {
    return path.resolve(env.MIKE_FOLDER_DIR);
  }
  const moved = settings.mikeFolder;
  if (typeof moved === "string" && path.isAbsolute(moved)) return path.resolve(moved);
  return path.join(home, FOLDER_NAME);
}

// Make the folder, with its Projects and Exports. Existing folders, and
// whatever is in them, are left as they are.
//
// The Library is not made here. A Library that is not there may have been
// renamed or moved by the person, alone or with the whole Mike folder, and an
// empty one made in its place would read as every document in it deleted.
// Only the backend knows whether any document is recorded in it, so the
// backend makes it: on a first start, and whenever nothing is recorded there.
function ensureMikeFolder(folder) {
  for (const part of PARTS) fs.mkdirSync(path.join(folder, part), { recursive: true });
  return folder;
}

const exportsDir = (folder) => path.join(folder, "Exports");

// What to say when the Mike folder was moved to another disk and some files
// stayed in the old folder: they were in use while it was cleared, and may
// say more there than their copies do. Null when none stayed. A `left` of
// null is the backend saying it could not clear the old folder and does not
// know how much of it is still there.
function leftBehindNotice(left, from) {
  if (left === null) return `Some files may still be in ${from}.`;
  if (!Number.isInteger(left) || left <= 0) return null;
  return left === 1
    ? `1 file was in use and stayed in ${from}.`
    : `${left} files were in use and stayed in ${from}.`;
}

module.exports = { FOLDER_NAME, mikeFolderPath, ensureMikeFolder, exportsDir, leftBehindNotice };
