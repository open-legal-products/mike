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
  const settings = createSettings(() => file, { files, log: () => {}, retry: () => () => {} });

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

// A disk that fills while the file is being written must not cost what the
// file already held: where the Mike folder is, above all.
test("a write that fails half way keeps the settings that were there", (t) => {
  const file = inTemp(t);
  createSettings(() => file).save({ mikeFolder: "/Volumes/Work/Mike" });
  let refuse = true;
  const files = {
    ...fs,
    writeFileSync: (target, ...rest) => {
      if (!refuse) return fs.writeFileSync(target, ...rest);
      fs.writeFileSync(target, ""); // Cut short: the file is there, and empty.
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    },
  };
  const settings = createSettings(() => file, { files, log: () => {}, retry: () => () => {} });

  settings.save({ dark: true });

  assert.deepEqual(settings.load(), { mikeFolder: "/Volumes/Work/Mike", dark: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { mikeFolder: "/Volumes/Work/Mike" });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["settings.json"]);
  // Another start of the app, before any save has worked, still finds the folder.
  assert.equal(createSettings(() => file).load().mikeFolder, "/Volumes/Work/Mike");

  refuse = false;
  settings.save({});
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { mikeFolder: "/Volumes/Work/Mike", dark: true });
});

// Nothing else may come along to save: the app tries again by itself.
test("a save that could not be written is tried again without being asked", (t) => {
  const file = inTemp(t);
  let refuse = true;
  const files = {
    ...fs,
    writeFileSync: (...args) => {
      if (refuse) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      return fs.writeFileSync(...args);
    },
  };
  const again = [];
  const retry = (run) => {
    again.push(run);
    return () => again.splice(again.indexOf(run), 1);
  };
  const settings = createSettings(() => file, { files, log: () => {}, retry });

  settings.save({ mikeFolder: "/Volumes/Work/Mike" });
  assert.equal(again.length, 1);
  again.shift()(); // Still refused: it asks to be tried once more.
  assert.equal(again.length, 1);
  assert.equal(fs.existsSync(file), false);

  refuse = false;
  again.shift()();
  assert.equal(again.length, 0);
  assert.equal(settings.waiting("mikeFolder"), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { mikeFolder: "/Volumes/Work/Mike" });
});

// The file is there and holds everything, but cannot be read just now (held
// by another program, or its disk is slow to answer), and cannot be written
// either. When it can be again, what is written is all of it with the new
// setting, not the new setting alone.
test("a file that cannot be read is not replaced by the one setting that was being saved", (t) => {
  const file = inTemp(t);
  createSettings(() => file).save({ mikeFolder: "/Volumes/Work/Mike", dark: true });
  let away = true;
  const refused = () => Object.assign(new Error("resource busy"), { code: "EBUSY" });
  const files = {
    ...fs,
    readFileSync: (...args) => {
      if (away) throw refused();
      return fs.readFileSync(...args);
    },
    writeFileSync: (...args) => {
      if (away) throw refused();
      return fs.writeFileSync(...args);
    },
  };
  let again = null;
  const settings = createSettings(() => file, {
    files,
    log: () => {},
    retry: (run) => {
      again = run;
      return () => {};
    },
  });

  settings.save({ width: 900 });
  assert.equal(settings.waiting("width"), true);
  assert.equal(settings.load().width, 900);

  away = false;
  again();

  assert.equal(settings.waiting("width"), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    mikeFolder: "/Volumes/Work/Mike",
    dark: true,
    width: 900,
  });
});

// It could be read but not written: nothing is written over it with less
// than it holds, even though reading it has failed too by the next try.
test("a file that can no longer be read is written from what was last read of it", (t) => {
  const file = inTemp(t);
  createSettings(() => file).save({ mikeFolder: "/Volumes/Work/Mike" });
  let unreadable = false;
  const files = {
    ...fs,
    readFileSync: (...args) => {
      if (unreadable) throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
      return fs.readFileSync(...args);
    },
  };
  const settings = createSettings(() => file, { files, log: () => {}, retry: () => () => {} });
  assert.equal(settings.load().mikeFolder, "/Volumes/Work/Mike");

  unreadable = true;
  settings.save({ dark: true });

  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { mikeFolder: "/Volumes/Work/Mike", dark: true });
});
