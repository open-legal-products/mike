const assert = require("node:assert/strict");
const test = require("node:test");
const {
  decideDownload,
  fileAccessScreenDue,
  folderReadable,
  outcomePatch,
  probeFolder,
  recordedOutcome,
} = require("./file-access");
const { loginChoicePatch } = require("./login-item");

const failing = (code) => () => {
  throw Object.assign(new Error(code), { code });
};
const fakeFs = (opendirSync) => ({ opendirSync });
const readableDir = () => ({ readSync: () => null, closeSync: () => {} });
const fakeFsp = (opendir) => ({ opendir });
const noEnv = {};

test("an answer is recorded with its time and read back from settings", () => {
  const now = new Date("2026-12-04T10:00:00Z");
  for (const outcome of ["granted", "denied", "skipped"]) {
    const settings = { serverUrl: "x", ...outcomePatch(outcome, now) };
    assert.deepEqual(settings.downloadsAccess, { outcome, decidedAt: "2026-12-04T10:00:00.000Z" });
    assert.equal(recordedOutcome(settings), outcome);
  }
  assert.throws(() => outcomePatch("maybe"), /Unknown Downloads access outcome/);
  assert.equal(recordedOutcome({}), null);
  assert.equal(recordedOutcome({ downloadsAccess: { outcome: "maybe" } }), null);
  assert.equal(recordedOutcome(undefined), null);
});

test("the screen shows on macOS until the person has answered", () => {
  assert.equal(fileAccessScreenDue({}, "darwin"), true);
  assert.equal(fileAccessScreenDue({ mode: "local", serverUrl: "http://localhost:42815" }, "darwin"), true);
  for (const outcome of ["granted", "denied", "skipped"]) {
    assert.equal(fileAccessScreenDue({ ...outcomePatch(outcome), ...loginChoicePatch(true) }, "darwin"), false);
  }
  for (const platform of ["win32", "linux"]) assert.equal(fileAccessScreenDue({}, platform), false);
});

test("downloads go to the folder only with access, and to the save dialog otherwise", () => {
  const unread = () => assert.fail("the folder is read only when access was granted");
  assert.deepEqual(decideDownload({ platform: "darwin", outcome: "granted", readable: () => true }), { saveTo: "folder" });
  assert.deepEqual(decideDownload({ platform: "darwin", outcome: "skipped", readable: unread }), { saveTo: "dialog" });
  assert.deepEqual(decideDownload({ platform: "darwin", outcome: "denied", readable: unread }), { saveTo: "dialog" });
  // Cloud and self-hosted workspaces never see the screen and keep the old behaviour.
  assert.deepEqual(decideDownload({ platform: "darwin", outcome: null, readable: unread }), { saveTo: "folder" });
  for (const outcome of ["granted", "denied", "skipped", null]) {
    assert.deepEqual(decideDownload({ platform: "win32", outcome, readable: unread }), { saveTo: "folder" });
  }
});

test("access turned off after it was granted falls back to the save dialog and is recorded", () => {
  assert.deepEqual(decideDownload({ platform: "darwin", outcome: "granted", readable: () => false }), { saveTo: "dialog", record: "denied" });
  for (const code of ["EPERM", "EACCES"]) {
    assert.equal(folderReadable("/Downloads", { fsImpl: fakeFs(failing(code)), env: noEnv }), false);
  }
  assert.equal(folderReadable("/Downloads", { fsImpl: fakeFs(readableDir), env: noEnv }), true);
  // A missing folder is created by the save, not a permission problem.
  assert.equal(folderReadable("/Downloads", { fsImpl: fakeFs(failing("ENOENT")), env: noEnv }), true);
  const readFails = () => ({ readSync: failing("EPERM"), closeSync: () => {} });
  assert.equal(folderReadable("/Downloads", { fsImpl: fakeFs(readFails), env: noEnv }), false);
});

test("allowing access reads the folder, and a refused read records denied", async () => {
  let closed = 0;
  const dir = { read: async () => null, close: async () => { closed += 1; } };
  assert.equal(await probeFolder("/Downloads", { fsp: fakeFsp(async () => dir), env: noEnv }), "granted");
  assert.equal(closed, 1);
  for (const code of ["EPERM", "EACCES"]) {
    assert.equal(await probeFolder("/Downloads", { fsp: fakeFsp(async () => failing(code)()), env: noEnv }), "denied");
  }
  const readRefused = { read: async () => failing("EPERM")(), close: async () => { closed += 1; } };
  assert.equal(await probeFolder("/Downloads", { fsp: fakeFsp(async () => readRefused), env: noEnv }), "denied");
  assert.equal(closed, 2);
  assert.equal(await probeFolder("/Downloads", { fsp: fakeFsp(async () => failing("ENOENT")()), env: noEnv }), "granted");
});

test("e2e answers for macOS instead of reading the folder", async () => {
  const untouched = fakeFsp(async () => assert.fail("the stubbed probe must not read the folder"));
  const untouchedSync = fakeFs(() => assert.fail("the stubbed check must not read the folder"));
  for (const answer of ["granted", "denied"]) {
    const env = { MIKE_E2E_DOWNLOADS_ACCESS: answer };
    assert.equal(await probeFolder("/Downloads", { fsp: untouched, env }), answer);
    assert.equal(folderReadable("/Downloads", { fsImpl: untouchedSync, env }), answer === "granted");
  }
  const ignored = { MIKE_E2E_DOWNLOADS_ACCESS: "yes" };
  assert.equal(await probeFolder("/Downloads", { fsp: fakeFsp(async () => failing("EPERM")()), env: ignored }), "denied");
});
