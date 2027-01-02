const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { mikeFolderPath, ensureMikeFolder, exportsDir, leftBehindNotice } = require("./mike-folder");

test("the Mike folder is in the home folder unless it was moved", () => {
  const home = path.join(os.tmpdir(), "home", "sam");
  assert.equal(mikeFolderPath({ home, env: {} }), path.join(home, "Mike"));
  const moved = path.join(os.tmpdir(), "Work", "Mike");
  assert.equal(mikeFolderPath({ settings: { mikeFolder: moved }, home, env: {} }), moved);
  // A setting that is not a place is ignored.
  assert.equal(mikeFolderPath({ settings: { mikeFolder: "Mike" }, home, env: {} }), path.join(home, "Mike"));
});

test("tests can put the folder elsewhere, and nothing else can", () => {
  const home = path.join(os.tmpdir(), "home", "sam");
  const elsewhere = path.join(os.tmpdir(), "e2e", "Mike");
  assert.equal(
    mikeFolderPath({ home, env: { MIKE_USER_DATA_DIR: "/tmp/x", MIKE_FOLDER_DIR: elsewhere } }),
    elsewhere,
  );
  assert.equal(mikeFolderPath({ home, env: { MIKE_FOLDER_DIR: elsewhere } }), path.join(home, "Mike"));
});

// The Mike folder may be new, or the person may have moved the one they had
// while the app was shut. The shell cannot tell, and an empty Library in a
// folder made in its place would read as every document in it deleted: the
// Library is left to the backend, which knows what is recorded in it.
test("a Mike folder that is not there is made without a Library", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mike-folder-"));
  try {
    const folder = ensureMikeFolder(path.join(dir, "Mike"));
    assert.deepEqual(fs.readdirSync(folder).sort(), ["Exports", "Projects"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The person renamed it in Finder. An empty Library in its place would read
// as every document in it deleted.
test("a Library that has gone from a Mike folder that is there is not put back", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mike-folder-"));
  try {
    const folder = path.join(dir, "Mike");
    fs.mkdirSync(path.join(folder, "Library old"), { recursive: true });

    ensureMikeFolder(folder);

    assert.deepEqual(fs.readdirSync(folder).sort(), ["Exports", "Library old", "Projects"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("making the folder keeps what is there", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mike-folder-"));
  try {
    const folder = path.join(dir, "Mike");
    fs.mkdirSync(path.join(folder, "Library"), { recursive: true });
    fs.writeFileSync(path.join(folder, "Library", "Lease.pdf"), "kept");

    ensureMikeFolder(folder);

    assert.deepEqual(fs.readdirSync(folder).sort(), ["Exports", "Library", "Projects"]);
    assert.equal(fs.readFileSync(path.join(folder, "Library", "Lease.pdf"), "utf8"), "kept");
    assert.equal(exportsDir(folder), path.join(folder, "Exports"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Moved to another disk, with a file open in another program: it stays in
// the old folder, and the person is told so, in one sentence.
test("a move that left files in the old folder says how many, and where", () => {
  const from = path.join(os.tmpdir(), "home", "sam", "Mike");
  assert.equal(leftBehindNotice(1, from), `1 file was in use and stayed in ${from}.`);
  assert.equal(leftBehindNotice(3, from), `3 files were in use and stayed in ${from}.`);
  // Nothing stayed, or the answer did not say: nothing is said.
  for (const none of [0, undefined, "2", -1, 1.5]) assert.equal(leftBehindNotice(none, from), null);
  // The old folder could not be cleared, and how much is left is not known.
  assert.equal(leftBehindNotice(null, from), `Some files may still be in ${from}.`);
});
