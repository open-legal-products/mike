// "Open Mike when you log in": the system login item, asked about on the
// set-up screen and changed from the Mike menu.
//
// This module is the only caller of Electron's login item API, and it calls
// it only for a packaged app outside automation. Everything else gets a stub:
//   * MIKE_E2E_LOGIN_ITEM=<file>: a JSON file the tests read, recording the
//     current state and every change;
//   * MIKE_USER_DATA_DIR set (every packaged suite sets it) or an unpackaged
//     app (`electron .`): a stub kept in memory.
// So no test run and no development checkout registers a real login item.

const fs = require("fs");

const SETTINGS_KEY = "openAtLogin";

/** The recorded choice (true or false), or null when not asked yet. */
function recordedLoginChoice(settings) {
  const choice = settings?.[SETTINGS_KEY]?.choice;
  return typeof choice === "boolean" ? choice : null;
}

/** The settings patch that records a choice. */
function loginChoicePatch(choice, now = new Date()) {
  if (typeof choice !== "boolean") throw new Error(`Open at login must be true or false, got ${choice}`);
  return { [SETTINGS_KEY]: { choice, decidedAt: now.toISOString() } };
}

function fileStub(file, fsImpl) {
  const read = () => {
    try {
      return JSON.parse(fsImpl.readFileSync(file, "utf8"));
    } catch {
      return { openAtLogin: false, changes: [] };
    }
  };
  return {
    kind: "file",
    get: () => ({ openAtLogin: read().openAtLogin === true, status: read().openAtLogin === true ? "enabled" : "not-registered" }),
    set: (openAtLogin) => {
      const state = read();
      fsImpl.writeFileSync(file, JSON.stringify({
        openAtLogin,
        changes: [...(Array.isArray(state.changes) ? state.changes : []), openAtLogin],
      }, null, 2));
    },
  };
}

function memoryStub() {
  let openAtLogin = false;
  return {
    kind: "memory",
    get: () => ({ openAtLogin, status: openAtLogin ? "enabled" : "not-registered" }),
    set: (value) => { openAtLogin = value; },
  };
}

/**
 * The login item for this process. `supported` is false outside macOS and Windows: the
 * set-up screen leaves the choice out and nothing is registered.
 */
function loginItem({ app, platform = process.platform, env = process.env, fsImpl = fs }) {
  if (platform !== "darwin" && platform !== "win32") {
    return { supported: false, kind: "none", get: () => ({ openAtLogin: false, status: "not-registered" }), set: () => {} };
  }
  let backend;
  if (env.MIKE_E2E_LOGIN_ITEM) backend = fileStub(env.MIKE_E2E_LOGIN_ITEM, fsImpl);
  else if (env.MIKE_USER_DATA_DIR || !app.isPackaged) backend = memoryStub();
  else {
    backend = {
      kind: "system",
      get: () => {
        const settings = app.getLoginItemSettings();
        // Task Manager can disable a Windows startup item without removing it.
        const enabled = platform !== "win32" || settings.executableWillLaunchAtLogin !== false;
        return { openAtLogin: enabled && settings.openAtLogin === true, status: settings.status ?? null };
      },
      set: (openAtLogin) => app.setLoginItemSettings({ openAtLogin }),
    };
  }
  return { supported: true, ...backend };
}

/** Apply a choice and return the state the system reports afterwards. */
function applyLoginChoice(item, choice) {
  if (typeof choice !== "boolean") throw new Error(`Open at login must be true or false, got ${choice}`);
  if (!item.supported) return item.get();
  item.set(choice);
  return item.get();
}

module.exports = { applyLoginChoice, loginChoicePatch, loginItem, recordedLoginChoice };
