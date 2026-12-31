const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { mikeFolderPath, ensureMikeFolder, exportsDir } = require("./mike-folder");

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

test("making the folder makes its three parts and keeps what is there", () => {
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
