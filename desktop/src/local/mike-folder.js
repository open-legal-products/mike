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
const PARTS = ["Library", "Projects", "Exports"];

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

// Make the folder and its three parts. Existing folders, and whatever is in
// them, are left as they are.
//
// The Library is made only together with the folder itself. In a Mike folder
// that is already there, a Library that is not was renamed or moved by the
// person, and an empty one made in its place would read as every document in
// it deleted. The backend makes it again once nothing is recorded in it.
function ensureMikeFolder(folder) {
  const parts = fs.existsSync(folder) ? PARTS.filter((part) => part !== "Library") : PARTS;
  for (const part of parts) fs.mkdirSync(path.join(folder, part), { recursive: true });
  return folder;
}

const exportsDir = (folder) => path.join(folder, "Exports");

module.exports = { FOLDER_NAME, mikeFolderPath, ensureMikeFolder, exportsDir };
