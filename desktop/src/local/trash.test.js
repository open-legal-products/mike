const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { moveToTrash, standing } = require("./trash");

function inTemp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mike-trash-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const quiet = { what: "a document", log: () => {} };

test("a file that is there goes to the Trash", async (t) => {
  const file = path.join(inTemp(t), "Lease.pdf");
  fs.writeFileSync(file, "the lease");
  const binned = [];
  assert.equal(await moveToTrash(file, { ...quiet, trash: async (target) => binned.push(target) }), true);
  assert.deepEqual(binned, [file]);
});

test("a file that has already gone is dealt with, and nothing is binned", async (t) => {
  const dir = inTemp(t);
  fs.writeFileSync(path.join(dir, "Lease.pdf"), "a file, not a folder");
  const trash = async () => assert.fail("nothing is there to bin");
  assert.equal(await moveToTrash(path.join(dir, "Gone.pdf"), { ...quiet, trash }), true);
  assert.equal(await moveToTrash(path.join(dir, "Lease.pdf", "inside.pdf"), { ...quiet, trash }), true);
});

// The page deletes the record when it hears true. A folder that may not be
// read is not a file that has gone.
test("a file that cannot be looked at is not called dealt with", async () => {
  const files = {
    lstat: async () => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    },
  };
  const trash = async () => assert.fail("not looked at, so not binned");
  assert.equal(await standing("/private/Lease.pdf", files), "unknown");
  assert.equal(await moveToTrash("/private/Lease.pdf", { ...quiet, trash, files }), false);
});

test("a file the system will not bin is not called dealt with", async (t) => {
  const file = path.join(inTemp(t), "Lease.pdf");
  fs.writeFileSync(file, "the lease");
  const trash = async () => {
    throw new Error("the Trash is not available on this disk");
  };
  assert.equal(await moveToTrash(file, { ...quiet, trash }), false);
});
