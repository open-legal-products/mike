const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { applyLoginChoice, loginChoicePatch, loginItem, recordedLoginChoice } = require("./login-item");
const { fileAccessScreenDue, saveFolderPatch } = require("./file-access");

// An app whose login item API must never be reached.
const untouchable = (isPackaged = true) => ({
  isPackaged,
  getLoginItemSettings: () => assert.fail("the real login item was read"),
  setLoginItemSettings: () => assert.fail("a real login item was registered"),
});

function systemApp(initial = { openAtLogin: false, status: "not-registered" }) {
  const calls = [];
  let state = initial;
  return {
    calls,
    app: {
      isPackaged: true,
      getLoginItemSettings: () => state,
      setLoginItemSettings: (settings) => {
        calls.push(settings);
        state = { openAtLogin: settings.openAtLogin, status: settings.openAtLogin ? "enabled" : "not-registered" };
      },
    },
  };
}

test("a choice is recorded as true or false and read back", () => {
  const now = new Date("2026-12-04T10:00:00Z");
  assert.deepEqual(loginChoicePatch(true, now), { openAtLogin: { choice: true, decidedAt: "2026-12-04T10:00:00.000Z" } });
  assert.equal(recordedLoginChoice(loginChoicePatch(true)), true);
  assert.equal(recordedLoginChoice(loginChoicePatch(false)), false);
  assert.equal(recordedLoginChoice({}), null);
  assert.equal(recordedLoginChoice({ openAtLogin: { choice: "yes" } }), null);
  assert.throws(() => loginChoicePatch("on"), /true or false/);
});

test("the set-up screen stays due until both questions are answered", () => {
  const folder = saveFolderPatch("/Users/sam/Mike");
  const login = loginChoicePatch(false);
  assert.equal(fileAccessScreenDue({}, "darwin"), true);
  assert.equal(fileAccessScreenDue(folder, "darwin"), true);
  assert.equal(fileAccessScreenDue(login, "darwin"), true);
  assert.equal(fileAccessScreenDue({ ...folder, ...login }, "darwin"), false);
  assert.equal(fileAccessScreenDue({}, "win32"), true);
});

test("on and off are applied to the system login item and read back from it", () => {
  const { app, calls } = systemApp();
  const item = loginItem({ app, platform: "darwin", env: {} });
  assert.equal(item.kind, "system");
  assert.deepEqual(applyLoginChoice(item, true), { openAtLogin: true, status: "enabled" });
  assert.deepEqual(applyLoginChoice(item, false), { openAtLogin: false, status: "not-registered" });
  assert.deepEqual(calls, [{ openAtLogin: true }, { openAtLogin: false }]);
  assert.throws(() => applyLoginChoice(item, "on"), /true or false/);
});

test("the revisit state comes from macOS, not from settings", () => {
  // Turned on at set-up, then removed in System Settings → Login Items.
  const { app } = systemApp({ openAtLogin: false, status: "not-registered" });
  assert.deepEqual(loginItem({ app, platform: "darwin", env: {} }).get(), { openAtLogin: false, status: "not-registered" });
  const approval = systemApp({ openAtLogin: false, status: "requires-approval" });
  assert.equal(loginItem({ app: approval.app, platform: "darwin", env: {} }).get().status, "requires-approval");
});

test("Windows respects a startup item disabled in Task Manager", () => {
  const { app, calls } = systemApp({ openAtLogin: true, executableWillLaunchAtLogin: false });
  const item = loginItem({ app, platform: "win32", env: {} });
  assert.equal(item.get().openAtLogin, false);
  assert.equal(applyLoginChoice(item, true).openAtLogin, true);
  assert.equal(applyLoginChoice(item, false).openAtLogin, false);
  assert.deepEqual(calls, [{ openAtLogin: true }, { openAtLogin: false }]);
  const stub = loginItem({ app: untouchable(), platform: "win32", env: { MIKE_USER_DATA_DIR: "test" } });
  assert.equal(stub.kind, "memory");
});

test("an unsupported platform never registers a login item", () => {
  const item = loginItem({ app: untouchable(), platform: "linux", env: {} });
  assert.equal(item.supported, false);
  assert.deepEqual(applyLoginChoice(item, true), { openAtLogin: false, status: "not-registered" });
});

test("automation and development checkouts never reach the real login item", () => {
  // Every packaged suite sets MIKE_USER_DATA_DIR; without the file seam the
  // stub lives in memory.
  const suite = loginItem({ app: untouchable(), platform: "darwin", env: { MIKE_USER_DATA_DIR: "/tmp/profile" } });
  assert.equal(suite.kind, "memory");
  assert.deepEqual(applyLoginChoice(suite, true), { openAtLogin: true, status: "enabled" });
  assert.deepEqual(applyLoginChoice(suite, false), { openAtLogin: false, status: "not-registered" });
  // `electron .` would register the bare Electron binary.
  const dev = loginItem({ app: untouchable(false), platform: "darwin", env: {} });
  assert.equal(dev.kind, "memory");
  applyLoginChoice(dev, true);
});

test("the file seam records the state and every change for the tests", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mike-login-item-")), "login-item.json");
  const item = loginItem({ app: untouchable(), platform: "darwin", env: { MIKE_E2E_LOGIN_ITEM: file, MIKE_USER_DATA_DIR: "/tmp/profile" } });
  assert.equal(item.kind, "file");
  assert.deepEqual(item.get(), { openAtLogin: false, status: "not-registered" });
  applyLoginChoice(item, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { openAtLogin: true, changes: [true] });
  // A test can stand in for System Settings by editing the file.
  fs.writeFileSync(file, JSON.stringify({ openAtLogin: false, changes: [true] }));
  assert.equal(item.get().openAtLogin, false);
  applyLoginChoice(item, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).changes, [true, true]);
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});

test("only login-item.js calls Electron's login item API", () => {
  const sources = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(full);
    return /\.(c|m)?js$/.test(entry.name) && !/\.test\./.test(entry.name) ? [full] : [];
  });
  const callers = sources(__dirname)
    .filter((file) => /\b(set|get)LoginItemSettings\b/.test(fs.readFileSync(file, "utf8")))
    .map((file) => path.relative(__dirname, file));
  assert.deepEqual(callers, ["login-item.js"]);
});
