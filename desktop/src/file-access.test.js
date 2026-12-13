const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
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
} = require("./file-access");
const { loginChoicePatch } = require("./login-item");

const failing = (code) => () => {
  throw Object.assign(new Error(code), { code });
};
// What saveSettings does with a patch: merge, then drop undefined keys.
const merged = (settings, patch) => JSON.parse(JSON.stringify({ ...settings, ...patch }));

test("the proposed folder is Mike in the home folder", () => {
  assert.equal(defaultSaveFolder({ home: "/Users/sam", env: {} }), path.join("/Users/sam", "Mike"));
});

test("under a test profile the proposed folder stays inside it, never the real home", () => {
  assert.equal(
    defaultSaveFolder({ home: "/Users/sam", env: { MIKE_USER_DATA_DIR: "/tmp/profile" } }),
    path.join("/tmp/profile", "home", "Mike"),
  );
  assert.equal(
    defaultSaveFolder({ home: "/Users/sam", env: { MIKE_USER_DATA_DIR: "/tmp/profile", MIKE_DOWNLOAD_DIR: "/tmp/artifacts/downloads" } }),
    "/tmp/artifacts/downloads",
  );
});

test("a chosen folder is recorded with its time, replacing the old Downloads answer", () => {
  const now = new Date("2026-12-04T10:00:00Z");
  const before = { serverUrl: "x", downloadsAccess: { outcome: "granted" }, saveFolderProblem: { path: "/old", code: "EPERM" } };
  const after = merged(before, saveFolderPatch("/Users/sam/Mike", now));
  assert.deepEqual(after, { serverUrl: "x", saveFolder: { path: "/Users/sam/Mike", decidedAt: "2026-12-04T10:00:00.000Z" } });
  assert.equal(recordedSaveFolder(after), "/Users/sam/Mike");
  assert.equal(recordedSaveFolder({}), null);
  assert.equal(recordedSaveFolder({ saveFolder: { path: "relative/Mike" } }), null);
  assert.throws(() => saveFolderPatch("Mike"), /absolute path/);
});

test("the screen stays due until a folder and the login choice are recorded", () => {
  const folder = saveFolderPatch("/Users/sam/Mike");
  const login = loginChoicePatch(true);
  assert.equal(fileAccessScreenDue({}, "darwin"), true);
  assert.equal(fileAccessScreenDue(folder, "darwin"), true);
  assert.equal(fileAccessScreenDue(login, "darwin"), true);
  assert.equal(fileAccessScreenDue({ ...folder, ...login }, "darwin"), false);
  // Installations that answered the earlier Downloads question are asked once more.
  assert.equal(fileAccessScreenDue({ downloadsAccess: { outcome: "granted" }, ...login }, "darwin"), true);
  assert.equal(fileAccessScreenDue({}, "linux"), false);
  assert.equal(fileAccessScreenDue({}, "win32"), true);
  assert.equal(fileAccessScreenDue(folder, "win32"), true);
  assert.equal(fileAccessScreenDue({ ...folder, ...login }, "win32"), false);
});

test("downloads save silently to the chosen folder, and to Downloads when none was chosen", () => {
  const writable = () => null;
  assert.deepEqual(decideDownload({ folder: "/Users/sam/Mike", fallback: "/Users/sam/Downloads", writeProblem: writable }),
    { saveTo: "folder", dir: "/Users/sam/Mike" });
  const unchecked = () => assert.fail("without a chosen folder nothing is checked, as before");
  assert.deepEqual(decideDownload({ folder: null, fallback: "/Users/sam/Downloads", writeProblem: unchecked }),
    { saveTo: "folder", dir: "/Users/sam/Downloads" });
});

test("a folder Mike cannot write to falls back to the save dialog and keeps the problem", () => {
  for (const code of ["EPERM", "EACCES", "ENOENT", "EROFS"]) {
    assert.deepEqual(
      decideDownload({ folder: "/Volumes/Gone/Mike", fallback: "/Users/sam/Downloads", writeProblem: () => code }),
      { saveTo: "dialog", dir: "/Users/sam/Downloads", problem: code },
    );
  }
  const settings = merged(saveFolderPatch("/Volumes/Gone/Mike"), problemPatch("/Volumes/Gone/Mike", "EPERM"));
  assert.equal(saveFolderProblem(settings), "EPERM");
  // A problem with a folder no longer chosen is not shown, and a good save clears it.
  assert.equal(saveFolderProblem(merged(settings, saveFolderPatch("/Users/sam/Mike"))), null);
  assert.equal(saveFolderProblem(merged(settings, problemPatch("/Volumes/Gone/Mike", null))), null);
});

test("the write check creates the folder and reports the refusal's code", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mike-save-folder-"));
  const folder = path.join(root, "nested", "Mike");
  assert.equal(folderWriteProblem(folder), null);
  assert.deepEqual(fs.readdirSync(folder), [], "the check leaves nothing behind");
  assert.equal(await folderWriteProblemAsync(path.join(root, "other")), null);
  fs.rmSync(root, { recursive: true, force: true });
  const refusing = { mkdirSync: () => {}, writeFileSync: failing("EPERM"), rmSync: () => {} };
  assert.equal(folderWriteProblem("/Users/sam/Desktop/Mike", refusing), "EPERM");
  assert.equal(folderWriteProblem("/Volumes/Gone/Mike", { ...refusing, mkdirSync: failing("EACCES") }), "EACCES");
  const refusingAsync = { mkdir: async () => {}, writeFile: async () => failing("EACCES")(), rm: async () => {} };
  assert.equal(await folderWriteProblemAsync("/Users/sam/Documents/Mike", refusingAsync), "EACCES");
});

test("the folder picker returns the pick, or null when cancelled", async () => {
  const opened = [];
  const panel = (result) => async (options) => { opened.push(options); return result; };
  assert.equal(await pickFolder({ current: "/Users/sam/Mike", env: {}, showOpenDialog: panel({ canceled: false, filePaths: ["/Users/sam/Cases"] }) }), "/Users/sam/Cases");
  assert.deepEqual(opened[0].properties, ["openDirectory", "createDirectory"]);
  assert.equal(opened[0].defaultPath, "/Users/sam/Mike");
  assert.equal(await pickFolder({ current: "/x", env: {}, showOpenDialog: panel({ canceled: true, filePaths: [] }) }), null);
});

test("under test the picker answers from MIKE_E2E_PICK_FOLDER without opening a panel", async () => {
  const noPanel = async () => assert.fail("the native panel was opened under test");
  assert.equal(await pickFolder({ current: "/x", env: { MIKE_E2E_PICK_FOLDER: "/tmp/picked" }, showOpenDialog: noPanel }), "/tmp/picked");
  assert.equal(await pickFolder({ current: "/x", env: { MIKE_E2E_PICK_FOLDER: "" }, showOpenDialog: noPanel }), null);
});
