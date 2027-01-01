const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createSettings } = require("./settings");

function inTemp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mike-settings-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "userData", "settings.json");
}

test("what is saved is read back, and a save keeps what it did not name", (t) => {
  const file = inTemp(t);
  const settings = createSettings(() => file);
  assert.deepEqual(settings.load(), {});
  settings.save({ dark: true });
  settings.save({ mikeFolder: "/Users/me/Mike" });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { dark: true, mikeFolder: "/Users/me/Mike" });
  assert.deepEqual(createSettings(() => file).load(), { dark: true, mikeFolder: "/Users/me/Mike" });
});

// The Mike folder has been moved and the backend reads it at the new place.
// If that could not be written down, the app must still go by it, and write
// it as soon as the disk lets it.
test("a save that could not be written is gone by for this run, and written with the next", (t) => {
  const file = inTemp(t);
  let refuse = true;
  const files = {
    ...fs,
    writeFileSync: (...args) => {
      if (refuse) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      return fs.writeFileSync(...args);
    },
  };
  const settings = createSettings(() => file, { files, log: () => {} });

  settings.save({ mikeFolder: "/Volumes/Work/Mike" });
  assert.equal(settings.waiting("mikeFolder"), true);
  assert.equal(settings.load().mikeFolder, "/Volumes/Work/Mike");
  assert.equal(fs.existsSync(file), false);

  // Any later save carries it, whatever that save is for.
  refuse = false;
  settings.save({ dark: true });
  assert.equal(settings.waiting("mikeFolder"), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { mikeFolder: "/Volumes/Work/Mike", dark: true });
});
