// Electron host for Mike: one window whose top row holds the tabs, and one
// page view per tab below it.

const {
  app,
  BrowserWindow,
  Menu,
  shell,
  ipcMain,
  dialog,
  session,
  net,
  clipboard,
  nativeTheme,
} = require("electron");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { mikeFolderPath, ensureMikeFolder, exportsDir, leftBehindNotice } = require("./local/mike-folder");
const { moveToTrash } = require("./local/trash");
const { readAnswer, placeIn } = require("./local/files-answer");

const LOCAL_FRONTEND_URL = require("./local/config").FRONTEND_URL;
const SHELL_PAGE = path.join(__dirname, "pages", "shell.html");
const isMac = process.platform === "darwin";
const isWindows = process.platform === "win32";
const { developmentServerUrl } = require("./workspace");
const { createSettings } = require("./settings");
const { createTabHost } = require("./tabs/host");
const layout = require("./tabs/layout");
// Home: a new chat, with the message box ready.
const HOME_PATH = "/assistant";
const PING_TIMEOUT_MS = 3_000;
const PROBE_TIMEOUT_MS = 5_000;

// ---------------------------------------------------------------------------
// Settings: a plain JSON file in userData holding the window's size and the
// tabs to bring back (see settings.js).
// ---------------------------------------------------------------------------

const settingsPath = () => path.join(app.getPath("userData"), "settings.json");
const settings = createSettings(settingsPath);
const loadSettings = settings.load;
const saveSettings = settings.save;

// The Mike folder (see local/mike-folder.js), and a token made new at every
// launch that only this process and the backend it starts know: the backend
// takes a request to move the folder only with it.
const mikeFolder = () =>
  mikeFolderPath({ settings: loadSettings(), home: app.getPath("home"), env: process.env });
const shellToken = crypto.randomBytes(32).toString("hex");

// Mike runs on this computer. --server-url= and MIKE_SERVER_URL point the
// window at a web app that is already running instead, which is how the app is
// developed (`npm run dev` in frontend/) and how its tests drive it. Neither
// is offered anywhere in the app.
const serverUrlOverride = () => {
  const argv = process.argv.find((a) => a.startsWith("--server-url="));
  return developmentServerUrl(argv?.slice("--server-url=".length) ?? process.env.MIKE_SERVER_URL);
};
const runsLocally = () => !serverUrlOverride();
const serverUrl = () => serverUrlOverride() ?? LOCAL_FRONTEND_URL;

// ---------------------------------------------------------------------------
// External links — one funnel for every hand-off to the default browser.
// MIKE_E2E_CAPTURE_EXTERNAL (a file path) diverts the URL to that file
// instead, so e2e can assert "the shell WOULD have opened the browser here"
// without actually spraying tabs across the test machine.
// ---------------------------------------------------------------------------

function openExternalOrCapture(url) {
  const captureFile = process.env.MIKE_E2E_CAPTURE_EXTERNAL;
  if (captureFile) {
    try {
      fs.appendFileSync(captureFile, url + "\n");
    } catch (err) {
      console.error("[mike-desktop] failed to capture external url", err);
    }
    return;
  }
  void shell.openExternal(url);
}

// ---------------------------------------------------------------------------
// Navigation policy: who may show what, where.
//
// A tab shows exactly one origin: the Mike web app. Popups exist for one
// reason: the MCP connector OAuth flow opens `about:blank` first to keep a
// synchronous window handle, then steers it through third-party consent pages
// and back to an API-origin callback that reports success via
// `window.opener.postMessage`. That whole chain must stay INSIDE the popup:
// bouncing any hop to the system browser severs `window.opener` and strands
// the flow.
// ---------------------------------------------------------------------------

const isHttp = (url) => /^https?:\/\//i.test(url);
// window.open("about:blank", ...) reaches the handler as "about:blank"; some
// Chromium paths hand over "" — both are the script-driven-popup case.
const isBlankUrl = (url) => !url || url === "about:blank";

const isAppOrigin = (url) => {
  try {
    return isHttp(url) && new URL(url).origin === new URL(serverUrl()).origin;
  } catch {
    return false;
  }
};

// Child windows must NOT inherit a tab's preload: a third-party consent page
// would otherwise get the tab bridge. `preload: undefined` here does defeat
// Electron's default preload inheritance, and it leaves the opener wiring
// alone, which lives in Chromium's window-proxy plumbing.
const POPUP_WINDOW_OPTIONS = {
  autoHideMenuBar: true,
  webPreferences: {
    preload: undefined,
    contextIsolation: true,
    nodeIntegration: false,
  },
};

// Shared window.open policy for every tab and every child window: blank and
// app-origin targets become real (fenced, preload-less) windows; external
// http(s) goes to the default browser; anything else (file:, custom schemes)
// is dropped outright.
function windowOpenPolicy({ url }) {
  if (isBlankUrl(url) || isAppOrigin(url)) {
    return {
      action: "allow",
      overrideBrowserWindowOptions: POPUP_WINDOW_OPTIONS,
    };
  }
  // mailto: matters even though the frontend has none of its own: the
  // markdown renderer gives every LLM-authored link target=_blank, and a
  // model can perfectly well emit a mailto link in an answer.
  if (isHttp(url) || url.startsWith("mailto:")) {
    openExternalOrCapture(url);
  }
  return { action: "deny" };
}

// What a tab adds to that policy: a link into the app that asks for a tab
// (Command-click, middle-click, target=_blank) gets one. Command-click and
// middle-click open it beside the current tab without switching to it.
function tabWindowOpenPolicy(contents) {
  return (details) => {
    const { url, disposition } = details;
    const wantsTab = disposition === "background-tab" || disposition === "foreground-tab";
    if (wantsTab && isAppOrigin(url) && tabs) {
      tabs.open({ url, beside: tabs.idOf(contents), background: disposition === "background-tab" });
      return { action: "deny" };
    }
    return windowOpenPolicy(details);
  };
}

// Fence applied to every allowed child window (and, recursively, to popups a
// popup opens).
function fenceChildWindow(child) {
  const contents = child.webContents;
  contents.on("will-navigate", (event, url) => {
    // OAuth consent chains hop across many origins (IdP → consent → API
    // callback); all http(s) hops must stay in the popup so window.opener
    // survives. Everything else — file: above all — is blocked, not bounced.
    if (isHttp(url) || isBlankUrl(url)) return;
    event.preventDefault();
  });
  contents.setWindowOpenHandler(windowOpenPolicy);
  contents.on("did-create-window", fenceChildWindow);
  attachContextMenu(contents);
}

// Navigation policy for a tab, shared by will-navigate and will-redirect.
// The app's own origin passes; everything else is prevented, then — only if
// THE TAB ITSELF initiated it — resolved to a download or the browser.
//
// The initiator gate closes an opener-tabnabbing hole the popup design opens
// up: every fenced popup holds a live window.opener handle, and the HTML spec
// lets a cross-origin auxiliary context navigate its opener. Without this
// check, a hostile consent page could run `opener.location = evil.dmg`, whose
// foreign navigation the tab would silently probe and download with no
// prompt. A navigation whose initiator is anything but the tab's own main
// frame (a popup, a subframe, or unknown) is dropped outright.
function handleTabNavigation(contents, event, url) {
  if (isAppOrigin(url)) return;
  event.preventDefault();
  if (contents.isDestroyed() || event.initiator !== contents.mainFrame) return;

  if (isHttp(url)) {
    // Foreign-origin same-window navigation: probe whether it's really a
    // download (presigned doc URL) or a page for the browser — see the
    // Downloads section for why this can't be decided synchronously.
    void resolveForeignNavigation(url, contents);
  } else if (url.startsWith("mailto:")) {
    openExternalOrCapture(url);
  }
  // Other schemes: swallowed. Nothing legitimate reaches here.
}

// Everything a new tab's page needs before it loads anything.
function configureTab(contents) {
  contents.setWindowOpenHandler(tabWindowOpenPolicy(contents));
  contents.on("did-create-window", fenceChildWindow);
  attachContextMenu(contents);
  // will-redirect shares the handler: a 30x off-origin does NOT fire
  // will-navigate, and letting it through would render a foreign page in a
  // view that carries the tab bridge.
  contents.on("will-navigate", (event, url) => handleTabNavigation(contents, event, url));
  contents.on("will-redirect", (event, url) => handleTabNavigation(contents, event, url));
  // The row already separates the page from the window's edge, so the page
  // gives up the space it keeps clear at the top in a browser. Inserted CSS
  // does not outlive its document.
  contents.on("did-navigate", (_event, url) => {
    void contents.insertCSS(`:root { --desktop-shell-lift: ${layout.PAGE_LIFT}px !important; }`).catch(() => {});
    void leaveSignInPage(contents, url);
  });
  // The web app moves between its pages without loading a document.
  contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (isMainFrame) void leaveSignInPage(contents, url);
  });
  contents.on("before-input-event", (_event, input) => watchForMenuKey(input));
  contents.on("focus", () => buildMenu());
}

// ---------------------------------------------------------------------------
// Downloads
//
// Same-window navigations to foreign origins are, in this app, almost always
// presigned storage URLs (DocTable's `a.href = url; a.download; a.click()` —
// the `download` attribute is ignored cross-origin, so it reaches us as a
// plain navigation). Real external links all use target=_blank and never hit
// this path. will-navigate fires before any response headers exist, so we
// probe the URL for one byte and decide: attachment/binary → download in-app,
// looks like a page (or the probe fails) → default browser.
// ---------------------------------------------------------------------------

async function resolveForeignNavigation(url, webContents) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  let shouldDownload = false;
  try {
    // GET with Range, not HEAD: presigned URLs are commonly signed for GET
    // only, and Range keeps the probe from pulling the whole file.
    const res = await net.fetch(url, {
      method: "GET",
      headers: { Range: "bytes=0-0" },
      signal: controller.signal,
    });
    // Headers are all we need — drop the body before it buffers anything.
    try {
      await res.body?.cancel();
    } catch {
      /* body may already be closed */
    }
    const disposition = (
      res.headers.get("content-disposition") ?? ""
    ).toLowerCase();
    const type = (res.headers.get("content-type") ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    shouldDownload =
      disposition.includes("attachment") ||
      (type !== "" && type !== "text/html" && type !== "application/xhtml+xml");
  } catch {
    // Unreachable/CORS-less/timeout — the browser can deal with it.
  } finally {
    clearTimeout(timer);
  }
  // Decided outside the try so a throw from downloadURL (e.g. the window was
  // closed during the probe) can't fall through to openExternalOrCapture and
  // surprise-open a presigned download URL in the system browser.
  if (shouldDownload) {
    if (!webContents.isDestroyed()) webContents.downloadURL(url);
    return;
  }
  openExternalOrCapture(url);
}

// " (2)", " (3)"… before the extension, like Finder does. reservedSavePaths
// covers the in-flight gap existsSync can't see: two downloads of the same
// name fired near-simultaneously would otherwise both resolve to one path and
// the second would clobber the first.
const reservedSavePaths = new Set();
function collisionFreeSavePath(dir, filename) {
  const ext = path.extname(filename);
  const stem = path.basename(filename, ext);
  let candidate = path.join(dir, filename);
  for (
    let n = 2;
    fs.existsSync(candidate) || reservedSavePaths.has(candidate);
    n += 1
  ) {
    candidate = path.join(dir, `${stem} (${n})${ext}`);
  }
  reservedSavePaths.add(candidate);
  return candidate;
}

// What the person exports is saved in the Mike folder's Exports without
// asking. MIKE_DOWNLOAD_DIR exists for e2e artifact capture.
const downloadDir = () => process.env.MIKE_DOWNLOAD_DIR || exportsDir(mikeFolder());

function setupDownloads() {
  session.defaultSession.on("will-download", (_event, item) => {
    // No save dialog: the flow starts from an in-app "download" affordance,
    // and a native prompt would be a worse experience than the browser it
    // replaces.
    const dir = downloadDir();
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* setSavePath will surface the failure via "interrupted" below */
    }
    const savePath = collisionFreeSavePath(dir, item.getFilename());
    item.setSavePath(savePath);
    item.once("done", (_e, state) => {
      // Seam twin of MIKE_E2E_CAPTURE_EXTERNAL: an attached automation client
      // (Playwright over CDP) installs its own browser-level download
      // behavior, diverting the bytes away from setSavePath — so e2e can't
      // watch the directory. This log records that the handler ran and where
      // it saved (or would have, under automation).
      const logFile = process.env.MIKE_E2E_DOWNLOAD_LOG;
      if (logFile) {
        try {
          fs.appendFileSync(logFile, JSON.stringify({ state, savePath, url: item.getURL() }) + "\n");
        } catch (err) {
          console.error("[mike-desktop] failed to log download", err);
        }
      }
      reservedSavePaths.delete(savePath);
      if (state === "completed") {
        app.dock?.downloadFinished(savePath);
      } else {
        console.error("[mike-desktop] download", state, item.getURL());
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Context menu — right-click copy/paste/spellcheck, the absence of which is
// the fastest way for a web-in-a-window app to feel broken. Shared by the
// tabs and every child window.
// ---------------------------------------------------------------------------

function attachContextMenu(contents) {
  contents.on("context-menu", (_event, params) => {
    const template = [];

    for (const suggestion of params.dictionarySuggestions ?? []) {
      template.push({
        label: suggestion,
        click: () => contents.replaceMisspelling(suggestion),
      });
    }
    if (params.misspelledWord) {
      template.push({
        label: "Add to Dictionary",
        click: () =>
          contents.session.addWordToSpellCheckerDictionary(
            params.misspelledWord,
          ),
      });
      template.push({ type: "separator" });
    }

    if (params.isEditable) {
      template.push(
        { role: "cut", enabled: params.editFlags.canCut },
        { role: "copy", enabled: params.editFlags.canCopy },
        { role: "paste", enabled: params.editFlags.canPaste },
        { role: "selectAll", enabled: params.editFlags.canSelectAll },
      );
    } else if (params.selectionText.trim()) {
      template.push({ role: "copy" });
    }

    // Only web/mail links get browser hand-off: openExternal launches a URL
    // with its default OS handler, so a file:/custom-scheme href (an LLM can
    // emit any href, and this menu is attached to fenced popups too) must not
    // be reachable here — that would re-open the exact scheme door the
    // navigation policy keeps shut. Copy Link stays available for any scheme.
    if (params.linkURL) {
      if (template.length > 0) template.push({ type: "separator" });
      // Offered in a tab's own page only, never in a popup.
      const tabId = tabs?.idOf(contents) ?? null;
      if (tabId !== null && isAppOrigin(params.linkURL)) {
        template.push({
          label: "Open in New Tab",
          click: () => tabs?.open({ url: params.linkURL, beside: tabId, background: true }),
        });
      }
      if (isHttp(params.linkURL) || params.linkURL.startsWith("mailto:")) {
        template.push({
          label: "Open Link in Browser",
          click: () => openExternalOrCapture(params.linkURL),
        });
      }
      template.push({
        label: "Copy Link",
        click: () => clipboard.writeText(params.linkURL),
      });
    }

    if (template.length > 0) {
      Menu.buildFromTemplate(template).popup();
    }
  });
}

// ---------------------------------------------------------------------------
// Window: the top row (pages/shell.html) is the window's own page, and each
// tab's page is a view below it (tabs/host.js).
// ---------------------------------------------------------------------------

let win = null;
let tabs = null;
// What the window shows in place of the tabs' pages while Mike starts, or
// when it cannot: { kind: "starting" | "error", heading, detail, retry }.
let stage = null;
let shellReady = false;
// The saved tabs are only replaced once they have been brought back.
let sessionLive = false;
// Whether the page in front is dark, remembered so the row is drawn in the
// right colours before any page has loaded.
let lastDark = false;

const windowBackground = (dark) => (dark ? layout.ROW_COLOURS.dark : layout.ROW_COLOURS.light);
// Windows draws its three window buttons over the right end of the row.
const windowsButtons = (dark) => ({
  color: windowBackground(dark),
  symbolColor: dark ? layout.ROW_COLOURS.darkText : layout.ROW_COLOURS.lightText,
  height: layout.ROW_HEIGHT,
});

function shellState() {
  const fullScreen = win.isFullScreen();
  const row = tabs.row();
  return {
    platform: process.platform,
    fullScreen,
    origin: new URL(serverUrl()).origin,
    controlsStart: layout.controlsStart({ platform: process.platform, fullScreen }),
    rightReserve: isWindows ? layout.WINDOWS_BUTTONS_WIDTH : layout.EDGE_INSET,
    ...row,
    dark: lastDark,
    stage,
  };
}

let statePushPending = false;
function pushState() {
  if (statePushPending) return;
  statePushPending = true;
  setImmediate(() => {
    statePushPending = false;
    if (!win || !tabs) return;
    const row = tabs.row();
    if (typeof row.dark === "boolean" && row.dark !== lastDark) {
      lastDark = row.dark;
      saveSettings({ dark: lastDark });
      win.setBackgroundColor(windowBackground(lastDark));
      if (isWindows) win.setTitleBarOverlay(windowsButtons(lastDark));
    }
    const front = row.tabs.find((tab) => tab.id === row.activeId);
    win.setTitle(front ? `${front.title} - Mike` : "Mike");
    if (shellReady) win.webContents.send("mike:shell-state", shellState());
    buildMenu();
    scheduleSessionSave();
  });
}

let sessionSaveTimer = null;
function saveSession() {
  clearTimeout(sessionSaveTimer);
  sessionSaveTimer = null;
  if (sessionLive && tabs) saveSettings({ session: { ...tabs.snapshot(), server: sessionServer() } });
}
// Whose tabs a saved session holds: a development server's, by its address,
// or (null) those of Mike running on this computer. Tabs saved against one
// are not brought back against another, whose pages they do not name.
function sessionServer() {
  return runsLocally() ? null : serverUrl();
}
function savedSession() {
  const saved = loadSettings().session;
  return saved && (saved.server ?? null) === sessionServer() ? saved : null;
}
function scheduleSessionSave() {
  if (!sessionLive || sessionSaveTimer) return;
  sessionSaveTimer = setTimeout(saveSession, 1_000);
}

function showStage(next) {
  stage = next;
  tabs?.setHidden(true);
  pushState();
}

// One tab's page failing to load is that tab's trouble: the notice goes when
// another tab comes to the front, so a page that did load is not kept hidden.
function tabsChanged() {
  if (stage && stage.tab !== undefined && tabs && tabs.activeId() !== stage.tab) {
    stage = null;
    tabs.setHidden(false);
  }
  pushState();
}

// A page is about to be closed and says it has work that is not saved, or
// has stopped responding and cannot say.
function confirmLeave(title, { responding }) {
  if (!win) return true;
  const tab = title ? `“${title}”` : "This tab";
  const choice = dialog.showMessageBoxSync(win, {
    type: "warning",
    message: responding ? `${tab} has changes that are not saved yet.` : `${tab} is not responding.`,
    ...(responding ? {} : { detail: "Closing it loses any changes that are not saved yet." }),
    buttons: [responding ? "Discard Changes" : "Close Anyway", "Cancel"],
    defaultId: 1,
    cancelId: 1,
  });
  return choice === 0;
}

// Set by a quit that is waiting on the window's pages, and by a window whose
// pages have all agreed to go.
let quitAfterClose = false;
let leaving = false;
let asking = false;

function createWindow() {
  const settings = loadSettings();
  const { bounds } = settings;
  lastDark = typeof settings.dark === "boolean" ? settings.dark : nativeTheme.shouldUseDarkColors;
  win = new BrowserWindow({
    width: bounds?.width ?? 1280,
    height: bounds?.height ?? 860,
    x: bounds?.x,
    y: bounds?.y,
    // The frontend flips to mobile chrome below 768px innerWidth — keep the
    // window from ever slipping into a phone layout on the desktop.
    minWidth: 800,
    minHeight: 600,
    show: false,
    backgroundColor: windowBackground(lastDark),
    // The row takes the place of the title bar. On a Mac the traffic lights
    // sit at its left end; on Windows the window buttons sit at its right.
    ...(isMac ? { titleBarStyle: "hiddenInset", trafficLightPosition: layout.TRAFFIC_LIGHTS } : {}),
    ...(isWindows ? { titleBarStyle: "hidden", titleBarOverlay: windowsButtons(lastDark) } : {}),
    webPreferences: {
      preload: path.join(__dirname, "shell-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const created = win;

  tabs = createTabHost({
    win,
    preload: path.join(__dirname, "preload.js"),
    origin: () => new URL(serverUrl()).origin,
    homePath: HOME_PATH,
    configure: configureTab,
    confirmLeave,
    onChange: tabsChanged,
    // Closing the last tab closes the window.
    onEmpty: () => created.close(),
    onLoadFailed: (id) => {
      // A tab behind the one in front loads again when it is opened.
      if (!tabs || id !== tabs.activeId()) return;
      showStage({ kind: "error", heading: "Mike stopped responding", detail: "", retry: true, tab: id });
    },
  });

  win.once("ready-to-show", () => win?.show());
  // The area below the title bar, which is not always the size the window
  // reports before it is shown.
  win.contentView.on("bounds-changed", () => tabs?.layout());
  win.on("enter-full-screen", pushState);
  win.on("leave-full-screen", pushState);
  win.on("close", (event) => {
    saveSettings({ bounds: created.getBounds() });
    saveSession();
    const host = tabs;
    if (leaving || win !== created || !host) return;
    // The pages are asked first, as a browser asks them: one with work that
    // is not saved can keep the window open.
    event.preventDefault();
    // Asked to close again while the pages are still answering: one round
    // of questions is enough.
    if (asking) return;
    asking = true;
    void host.leaveAll().then((left) => {
      asking = false;
      const quit = quitAfterClose;
      quitAfterClose = false;
      if (!left || created.isDestroyed()) return;
      leaving = true;
      created.close();
      if (quit) app.quit();
    });
  });
  win.on("closed", () => {
    if (win !== created) return;
    leaving = false;
    asking = false;
    tabs?.closeAll();
    win = null;
    tabs = null;
    stage = null;
    shellReady = false;
    sessionLive = false;
    openAttempt++;
    buildMenu();
  });

  // The row is a bundled page and stays one: it goes nowhere and opens
  // nothing. A file dropped on it would otherwise replace it.
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("before-input-event", (_event, input) => watchForMenuKey(input));

  // The three-finger form of the trackpad's "swipe between pages" gesture;
  // preload.js handles the two-finger form. Electron emits this on macOS
  // only, and the platform check keeps it that way if that ever changes.
  if (isMac) {
    win.on("swipe", (_e, direction) => {
      if (direction === "left") tabs?.goHistory(-1);
      else if (direction === "right") tabs?.goHistory(1);
    });
  }

  void win.loadFile(SHELL_PAGE);
  void openWorkspace();
}

async function serverReachable(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PING_TIMEOUT_MS);
  try {
    // fetch resolves for ANY http response (including 404/405) and only
    // throws on network failure — exactly the reachability signal we want.
    await fetch(url, { method: "HEAD", signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function localStackAvailable() {
  try {
    const { stackAvailable } = require("./local/config");
    return stackAvailable(app);
  } catch {
    return false;
  }
}

// Signs the window in to this install's own account (local/account.js). The
// session is a cookie in the window's session, which every tab shares.
let signingIn = null;
function signInLocally() {
  const { FRONTEND_URL, dataPaths } = require("./local/config");
  const { loadOrCreateSecrets } = require("./local/secrets");
  const account = require("./local/account");
  signingIn ??= (async () => {
    const secrets = loadOrCreateSecrets(dataPaths(app).secretsFile);
    const request = (url, init) => session.defaultSession.fetch(url, init);
    return account.signInLocally(request, {
      origin: FRONTEND_URL,
      email: secrets.accountEmail,
      password: secrets.accountPassword,
    });
  })().finally(() => {
    signingIn = null;
  });
  return signingIn;
}

// The desktop app has no sign-in pages. A page that heads for one has lost
// its session (the backend ended it, or the cookie went), so the app signs
// in again and carries on to where the page was going. A tab that keeps
// being sent back is left where it is: something else is wrong, and a loop
// would hide it.
const signInReturns = new WeakMap();
async function leaveSignInPage(contents, url) {
  if (!runsLocally()) return;
  const account = require("./local/account");
  const origin = serverUrl();
  if (!account.asksToSignIn(url, origin)) return;
  const recent = (signInReturns.get(contents) ?? []).filter((at) => Date.now() - at < 60_000);
  if (recent.length >= 3) return;
  signInReturns.set(contents, [...recent, Date.now()]);
  try {
    await signInLocally();
  } catch (err) {
    console.error("[mike-desktop] signing in to the local account failed", err);
    return;
  }
  if (contents.isDestroyed()) return;
  // Signing in takes a moment, and the tab may have been sent somewhere else
  // meanwhile (the menu still works): a tab that has left the sign-in page is
  // where the person wants it, and is not taken back.
  const now = contents.getURL();
  if (!account.asksToSignIn(now, origin)) return;
  void contents.loadURL(account.afterSignIn(now, origin, HOME_PATH)).catch(() => {});
}

// Starts Mike's services on this computer if they are not running, then
// brings back the tabs. The window shows progress in the meantime, and what
// went wrong if they cannot start.
let openAttempt = 0;
let localBoot = null;
let lastLocalStatus = "";
async function openWorkspace() {
  if (!win) return;
  const attempt = ++openAttempt;
  const current = () => Boolean(win) && attempt === openAttempt;
  if (runsLocally()) {
    if (!localStackAvailable()) {
      showStage({
        kind: "error",
        heading: "This copy of Mike is incomplete",
        detail: "Download Mike again to repair it.",
        retry: false,
      });
      return;
    }
    const supervisor = require("./local/supervisor");
    if (!supervisor.localStackRunning()) {
      showStage({ kind: "starting", heading: "Starting Mike", detail: localBoot ? lastLocalStatus : "" });
      try {
        // Making the Mike folder can fail too (a file where a folder should
        // be, a disk that is not there): that is a start that failed, and is
        // shown as one, with Retry.
        localBoot ??= supervisor
          .startLocalStack(
            app,
            (message) => {
              lastLocalStatus = String(message);
              if (stage?.kind === "starting") showStage({ ...stage, detail: lastLocalStatus });
            },
            { mikeFolder: ensureMikeFolder(mikeFolder()), shellToken },
          )
          .finally(() => {
            localBoot = null;
          });
        await localBoot;
      } catch (err) {
        console.error("[mike-desktop] local services failed to start", err);
        if (current()) {
          const { dataPaths } = require("./local/config");
          showStage({
            kind: "error",
            heading: "Mike could not start",
            detail: `Logs are kept in ${dataPaths(app).logs}`,
            retry: true,
          });
        }
        return;
      }
    }
    try {
      await signInLocally();
    } catch (err) {
      console.error("[mike-desktop] signing in to the local account failed", err);
      if (current()) {
        const { dataPaths } = require("./local/config");
        showStage({
          kind: "error",
          heading: "Mike could not start",
          detail: `Logs are kept in ${dataPaths(app).logs}`,
          retry: true,
        });
      }
      return;
    }
  } else if (!(await serverReachable(serverUrl()))) {
    if (current()) {
      showStage({ kind: "error", heading: "Mike could not be reached", detail: serverUrl(), retry: true });
    }
    return;
  }
  if (!current() || !tabs) return;
  stage = null;
  tabs.setHidden(false);
  if (tabs.count() === 0) {
    tabs.restore(savedSession());
    sessionLive = true;
  } else {
    tabs.reloadFailed();
  }
  pushState();
}

function newTab() {
  if (!win) return createWindow();
  if (stage || !tabs) return;
  tabs.open();
}

// ---------------------------------------------------------------------------
// Messages from the top row. Only the row's own page may send them.
// ---------------------------------------------------------------------------

function fromShell(event) {
  try {
    return Boolean(win && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame);
  } catch {
    return false;
  }
}
const tabId = (value) => (Number.isInteger(value) ? value : null);

ipcMain.handle("mike:shell-ready", (event) => {
  if (!fromShell(event) || !tabs) return null;
  shellReady = true;
  return shellState();
});
ipcMain.on("mike:shell-activate-tab", (event, id, options) => {
  if (!fromShell(event) || tabId(id) === null) return;
  tabs?.activate(id, { keepRowFocus: options?.keepRowFocus === true });
});
ipcMain.on("mike:shell-close-tab", (event, id) => {
  if (fromShell(event) && tabId(id) !== null) tabs?.close(id);
});
ipcMain.on("mike:shell-move-tab", (event, id, index) => {
  if (fromShell(event) && tabId(id) !== null && Number.isInteger(index)) tabs?.move(id, index);
});
ipcMain.on("mike:shell-new-tab", (event) => {
  if (fromShell(event)) newTab();
});
ipcMain.on("mike:shell-history", (event, offset) => {
  if (fromShell(event) && (offset === -1 || offset === 1)) tabs?.goHistory(offset);
});
ipcMain.on("mike:shell-retry", (event) => {
  if (fromShell(event)) void openWorkspace();
});
ipcMain.on("mike:shell-tab-menu", (event, id) => {
  if (!fromShell(event) || tabId(id) === null || !tabs) return;
  Menu.buildFromTemplate([
    { label: "New Tab", click: () => newTab() },
    { type: "separator" },
    { label: "Close Tab", click: () => tabs?.close(id) },
    { label: "Close Other Tabs", enabled: tabs.count() > 1, click: () => tabs?.closeOthers(id) },
    { type: "separator" },
    { label: "Reopen Closed Tab", enabled: tabs.canReopen(), click: () => tabs?.reopen() },
  ]).popup({ window: win });
});
ipcMain.on("mike:shell-app-menu", (event, position) => {
  if (!fromShell(event)) return;
  popUpAppMenu({ x: Math.round(Number(position?.x) || 0), y: Math.round(Number(position?.y) || layout.ROW_HEIGHT) });
});

// Windows has no menu bar in this window: the row's menu button opens the
// menu, and so does pressing and letting go of Alt on its own.
function popUpAppMenu({ x, y }) {
  if (win) Menu.getApplicationMenu()?.popup({ window: win, x, y });
}
let altOnItsOwn = false;
function watchForMenuKey(input) {
  if (!isWindows) return;
  if (input.type === "keyDown") {
    altOnItsOwn = input.key === "Alt";
  } else if (input.type === "keyUp" && input.key === "Alt" && altOnItsOwn) {
    altOnItsOwn = false;
    popUpAppMenu({ x: layout.EDGE_INSET, y: layout.ROW_HEIGHT });
  }
}

// ---------------------------------------------------------------------------
// Messages from a tab's page (see preload.js). They are accepted only from
// the main frame of a tab that is showing the Mike web app.
// ---------------------------------------------------------------------------

function fromTab(event) {
  try {
    if (!tabs || tabs.idOf(event.sender) === null) return false;
    if (event.senderFrame !== event.sender.mainFrame) return false;
    return isAppOrigin(event.senderFrame.url);
  } catch {
    return false;
  }
}

// The page says what it is showing: its name and icon, whether an answer is
// being written, where its content starts beside the sidebar and whether it
// is dark.
ipcMain.on("mike:tab-update", (event, patch) => {
  if (fromTab(event)) tabs.report(event.sender, patch);
});
// The page asks for another tab, for a Command-click on something that is
// not a link.
ipcMain.on("mike:tab-open", (event, target, options) => {
  if (!fromTab(event) || typeof target !== "string") return;
  let url;
  try {
    url = new URL(target, serverUrl()).href;
  } catch {
    return;
  }
  tabs.open({ url, beside: tabs.idOf(event.sender), background: options?.background === true });
});
// ---------------------------------------------------------------------------
// Files. Documents are ordinary files in the Mike folder and in project
// folders. A page never names a path to act on: it names a document or a
// project, and the backend says where that is, so a page can only ever show
// or bin a file that is one of the person's own documents.
// ---------------------------------------------------------------------------

async function filesRequest(pathname, init = {}) {
  const response = await session.defaultSession.fetch(`${serverUrl()}/api/local-files${pathname}`, {
    ...init,
    headers: {
      ...(init.body ? { "content-type": "application/json" } : {}),
      // What a page's own request carries; the backend refuses a change without it.
      ...(init.method && init.method !== "GET" ? { origin: serverUrl() } : {}),
      ...init.headers,
    },
  });
  // A success that could not be read whole is not an answer (files-answer.js).
  return readAnswer(response);
}

// A document of the person's own: `known` once the backend has answered for
// it, `file` when it is a file in one of their folders, and `current` when
// that file is the document as it now stands (it is not when the newest
// version was made in Mike and has not become the file).
async function documentFile(documentId) {
  if (typeof documentId !== "string" || !/^[0-9a-f-]{36}$/i.test(documentId)) {
    return { known: false, file: null, current: false };
  }
  const answer = await filesRequest(`/documents/${documentId}`);
  const { known, at: file } = placeIn(answer, "path");
  return { known, file, current: !!file && answer.body.current === true };
}

// A project's folder and whose it is, or null when the backend did not say.
async function projectFolder(projectId) {
  if (typeof projectId !== "string" || !/^[0-9a-f-]{36}$/i.test(projectId)) return null;
  const answer = await filesRequest(`/projects/${projectId}`);
  // Both, or it is not the answer: a folder is put in the Trash going by whose it is.
  if (!placeIn(answer, "folder").known || !Object.hasOwn(answer.body, "kind")) return null;
  return answer.body;
}

// Show in Finder / Show in Explorer. This stands where the web app downloads
// the document, so a file that holds an earlier state of it is not shown:
// the page then downloads the document as it is now, as it did before.
ipcMain.handle("mike:files-show", async (event, documentId) => {
  if (!fromTab(event)) return false;
  const { file, current } = await documentFile(documentId);
  if (!file || !current || !fs.existsSync(file)) return false;
  shell.showItemInFolder(file);
  return true;
});
// Delete: the file goes to the Trash, where it can be put back from. The
// page has already asked, naming the document.
ipcMain.handle("mike:files-trash", async (event, documentId) => {
  if (!fromTab(event)) return false;
  const { known, file } = await documentFile(documentId);
  if (!known) return false;
  // Nothing of the person's to move: a document Mike keeps itself, or a file
  // that has already gone.
  if (!file) return true;
  return moveToTrash(file, { trash: (target) => shell.trashItem(target), what: "a document" });
});
// Deleting a folder in the Library or in a project: the folder on disk goes
// to the Trash with what is in it, or it would be found again a moment later.
ipcMain.handle("mike:files-trash-folder", async (event, scope, folderId) => {
  if (!fromTab(event)) return false;
  if (scope !== "library" && scope !== "project") return false;
  if (typeof folderId !== "string" || !/^[0-9a-f-]{36}$/i.test(folderId)) return false;
  const { known, at: dir } = placeIn(await filesRequest(`/folders/${scope}/${folderId}`), "path");
  if (!known) return false;
  if (!dir) return true;
  return moveToTrash(dir, { trash: (target) => shell.trashItem(target), what: "a folder" });
});
// Deleting a project whose folder Mike made takes the folder to the Trash.
// A folder the person already had is never touched.
ipcMain.handle("mike:files-trash-project", async (event, projectId) => {
  if (!fromTab(event)) return false;
  const project = await projectFolder(projectId);
  if (!project) return false;
  if (project.kind !== "new" || typeof project.folder !== "string") return true;
  return moveToTrash(project.folder, { trash: (target) => shell.trashItem(target), what: "a project folder" });
});
ipcMain.handle("mike:files-open", async (event, target) => {
  if (!fromTab(event)) return false;
  let dir = null;
  if (target === "mike") dir = mikeFolder();
  else if (target === "library") dir = path.join(mikeFolder(), "Library");
  else if (target === "exports") dir = exportsDir(mikeFolder());
  else if (target && typeof target.project === "string") dir = (await projectFolder(target.project))?.folder;
  if (!dir || !fs.existsSync(dir)) return false;
  return (await shell.openPath(dir)) === "";
});
// The folder picker for a project made from a folder the person has.
ipcMain.handle("mike:files-choose-folder", async (event) => {
  if (!fromTab(event) || !win) return null;
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: "Choose a folder",
    buttonLabel: "Choose",
    properties: ["openDirectory"],
  });
  if (canceled || !filePaths[0]) return null;
  // The backend reads only folders it was told of this way.
  require("./local/supervisor").noteChosenFolder(filePaths[0]);
  return filePaths[0];
});
// A folder dropped on the window is chosen too. The path is the one the
// system gave for the dropped item (preload.js), not one a page wrote.
ipcMain.on("mike:files-dropped", (event, dropped) => {
  if (!fromTab(event) || typeof dropped !== "string" || !path.isAbsolute(dropped)) return;
  require("./local/supervisor").noteChosenFolder(dropped);
});

async function moveMikeFolder() {
  if (!win) return;
  const from = mikeFolder();
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: "Move Mike Folder",
    message: "Choose where to keep the Mike folder.",
    buttonLabel: "Move Here",
    defaultPath: path.dirname(from),
    properties: ["openDirectory", "createDirectory"],
  });
  if (canceled || !filePaths[0]) return;
  let result;
  try {
    // The backend moves the folder only to a place it was told of this way.
    require("./local/supervisor").noteChosenFolder(filePaths[0]);
    result = await filesRequest("/move", {
      method: "POST",
      headers: { "x-mike-shell-token": shellToken },
      body: JSON.stringify({ parent: filePaths[0] }),
    });
  } catch (err) {
    console.error("[mike-desktop] could not move the Mike folder", err);
    result = { ok: false, body: null };
  }
  if (result.ok && typeof result.body?.folder === "string") {
    // The backend reads the folder at its new place from now on, and so does
    // the app: if this cannot be written just now it is still gone by, and is
    // written with the next save that works (settings.js).
    saveSettings({ mikeFolder: result.body.folder });
    shell.openPath(result.body.folder);
    if (settings.waiting("mikeFolder")) {
      dialog.showMessageBox(win, {
        type: "warning",
        message: "The Mike folder was moved, but its new place could not be saved",
        detail: `It is now at ${result.body.folder}. Mike will keep trying to save that while it is open. If it cannot, it will look in the old place the next time it starts.`,
      });
    }
    // Files that were in use while the old folder was cleared are still in
    // it, and may say more there than their copies in the new one.
    const stayed = leftBehindNotice(result.body.left, from);
    if (stayed) dialog.showMessageBox(win, { type: "warning", message: stayed });
    return;
  }
  const reason = result.body?.reason;
  if (reason === "same") return;
  dialog.showMessageBox(win, {
    type: "warning",
    message: "The Mike folder was not moved",
    detail:
      reason === "not_empty"
        ? "There is already a Mike folder there with files in it. Choose another place."
        : reason === "inside"
          ? "Choose a place outside the Mike folder."
          : reason === "in_project"
            ? "Choose a place outside your project folders."
            : "Your documents are where they were. Try again, or choose another place.",
  });
}

// Sent by the preload for a two-finger swipe; see preload.js.
ipcMain.on("mike:history-swipe", (event, offset) => {
  if (!isMac || !fromTab(event)) return;
  if (offset === -1 || offset === 1) tabs.goHistory(offset, event.sender);
});

// ---------------------------------------------------------------------------
// Menu — the part a browser tab can never give the product. ⌘1–⌘5 mirror the
// sidebar's NAV_ITEMS order (AppSidebar.tsx), ⌘6 the History entry from its
// footer menu, so muscle memory transfers between the sidebar and the keys.
// They change the page in the current tab.
// ---------------------------------------------------------------------------

function navigate(pathname) {
  if (!tabs || stage) return;
  tabs.navigate(new URL(pathname, serverUrl()).toString());
}

function zoom(step) {
  const contents = tabs?.activeContents();
  if (!contents) return;
  contents.setZoomLevel(step === 0 ? 0 : contents.getZoomLevel() + step);
}

let builtMenu = null;
function buildMenu() {
  const inWorkspace = Boolean(tabs && !stage && tabs.count() > 0);
  const canReopen = Boolean(tabs && !stage && tabs.canReopen());
  const key = `${inWorkspace}:${canReopen}:${Boolean(win)}`;
  if (builtMenu === key) return;
  builtMenu = key;
  const template = [
    {
      label: isMac ? app.name : "Mike",
      submenu: [
        { role: "about" },
        { type: "separator" },
        {
          label: "Settings…",
          enabled: inWorkspace,
          accelerator: "CmdOrCtrl+,",
          click: () => navigate("/settings"),
        },
        { type: "separator" },
        ...(isMac ? [
          { role: "services" },
          { type: "separator" },
          { role: "hide" },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
        ] : []),
        { role: "quit" },
      ],
    },
    {
      label: "File",
      submenu: [
        {
          id: "new-tab",
          label: "New Tab",
          enabled: !stage,
          accelerator: "CmdOrCtrl+T",
          click: () => newTab(),
        },
        {
          label: "New Chat",
          enabled: inWorkspace,
          accelerator: "CmdOrCtrl+N",
          click: () => navigate("/assistant"),
        },
        { type: "separator" },
        {
          label: "Assistant",
          enabled: inWorkspace,
          accelerator: "CmdOrCtrl+1",
          click: () => navigate("/assistant"),
        },
        {
          label: "Projects",
          enabled: inWorkspace,
          accelerator: "CmdOrCtrl+2",
          click: () => navigate("/projects"),
        },
        {
          label: "Library",
          enabled: inWorkspace,
          accelerator: "CmdOrCtrl+3",
          click: () => navigate("/library"),
        },
        {
          label: "Tabular Review",
          enabled: inWorkspace,
          accelerator: "CmdOrCtrl+4",
          click: () => navigate("/tabular-reviews"),
        },
        {
          label: "Skills",
          enabled: inWorkspace,
          accelerator: "CmdOrCtrl+5",
          click: () => navigate("/skills"),
        },
        {
          label: "History",
          enabled: inWorkspace,
          accelerator: "CmdOrCtrl+6",
          click: () => navigate("/history"),
        },
        { type: "separator" },
        {
          label: "Open Mike Folder",
          enabled: inWorkspace,
          click: () => shell.openPath(ensureMikeFolder(mikeFolder())),
        },
        {
          label: "Move Mike Folder…",
          enabled: inWorkspace,
          click: () => void moveMikeFolder(),
        },
        { type: "separator" },
        {
          // In a window Mike opened for a connector's sign-in this closes
          // that window; in the main window, the tab in front.
          id: "close-tab",
          label: "Close Tab",
          enabled: Boolean(win),
          accelerator: "CmdOrCtrl+W",
          click: (_item, focused) => {
            if (focused && focused !== win) return focused.close();
            if (tabs && tabs.count() > 0) return tabs.closeFront();
            win?.close();
          },
        },
        {
          id: "reopen-tab",
          label: "Reopen Closed Tab",
          enabled: canReopen,
          accelerator: "CmdOrCtrl+Shift+T",
          click: () => tabs?.reopen(),
        },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        {
          label: "Home",
          enabled: inWorkspace,
          accelerator: "CmdOrCtrl+Shift+H",
          click: () => navigate(HOME_PATH),
        },
        {
          label: "Back",
          enabled: inWorkspace,
          accelerator: "CmdOrCtrl+[",
          click: () => tabs?.goHistory(-1),
        },
        {
          label: "Forward",
          enabled: inWorkspace,
          accelerator: "CmdOrCtrl+]",
          click: () => tabs?.goHistory(1),
        },
        { type: "separator" },
        // These act on the tab in front; the roles of the same names would
        // act on the row.
        {
          label: "Reload",
          enabled: inWorkspace,
          accelerator: "CmdOrCtrl+R",
          click: () => tabs?.activeContents()?.reload(),
        },
        {
          label: "Force Reload",
          enabled: inWorkspace,
          accelerator: "CmdOrCtrl+Shift+R",
          click: () => tabs?.activeContents()?.reloadIgnoringCache(),
        },
        { type: "separator" },
        { label: "Actual Size", enabled: inWorkspace, accelerator: "CmdOrCtrl+0", click: () => zoom(0) },
        { label: "Zoom In", enabled: inWorkspace, accelerator: "CmdOrCtrl+Plus", click: () => zoom(0.5) },
        { label: "Zoom Out", enabled: inWorkspace, accelerator: "CmdOrCtrl+-", click: () => zoom(-0.5) },
        { type: "separator" },
        { role: "togglefullscreen" },
        {
          label: "Toggle Developer Tools",
          enabled: inWorkspace,
          accelerator: isMac ? "Alt+Command+I" : "Ctrl+Shift+I",
          click: () => tabs?.activeContents()?.toggleDevTools(),
        },
      ],
    },
    {
      role: "windowMenu",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        { type: "separator" },
        {
          id: "next-tab",
          label: "Show Next Tab",
          enabled: inWorkspace,
          accelerator: "Ctrl+Tab",
          click: () => tabs?.cycle(1),
        },
        {
          id: "previous-tab",
          label: "Show Previous Tab",
          enabled: inWorkspace,
          accelerator: "Ctrl+Shift+Tab",
          click: () => tabs?.cycle(-1),
        },
        ...(isMac ? [{ type: "separator" }, { role: "front" }] : []),
      ],
    },
    {
      role: "help",
      submenu: [
        {
          label: "Mike on GitHub",
          click: () =>
            openExternalOrCapture("https://github.com/Open-Legal-Products/mike"),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

// Where the app's own folder goes. On Windows that is the folder for data
// that stays on this computer (%LOCALAPPDATA%), not the one a roaming
// profile copies between computers (%APPDATA%): the database must not be
// copied about while it is in use.
function appDataFolder() {
  if (process.platform === "win32" && process.env.LOCALAPPDATA) return process.env.LOCALAPPDATA;
  return app.getPath("appData");
}

// Test seam: relocate userData BEFORE the single-instance lock and any window
// bounds are read/written. Without it an e2e run would fight the developer's
// own running Mike.app for the instance lock (and lose, quitting instantly)
// and would read/write their real window bounds. Must precede requestSingle-
// InstanceLock — the lock lives in userData.
// The app is named MikeOSS, but its data is kept in a folder named "Mike".
app.setPath(
  "userData",
  process.env.MIKE_USER_DATA_DIR || path.join(appDataFolder(), "Mike"),
);

// One dock icon, one window; a second launch focuses the first instance.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    buildMenu();
    setupDownloads();
    createWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  // Mac convention: closing the window keeps the app in the dock.
  app.on("window-all-closed", () => {
    if (!isMac) app.quit();
  });

  // Stop any supervised services before releasing the installation's
  // single-instance lock.
  let quitting = false;
  let stopped = false;
  app.on("before-quit", (event) => {
    saveSession();
    if (stopped) return;
    // The window's pages are asked before anything is stopped: a page that
    // is kept needs the services it was using.
    if (win && tabs && !leaving) {
      event.preventDefault();
      quitAfterClose = true;
      win.close();
      return;
    }
    const supervisor = require("./local/supervisor");
    if (quitting) {
      event.preventDefault();
      return;
    }
    if (!supervisor.localStackActive()) return;
    event.preventDefault();
    quitting = true;
    void Promise.allSettled([supervisor.stopLocalStack()]).then(() => {
      stopped = true;
      app.quit();
    });
  });
}

process.on("uncaughtException", (err) => {
  console.error("[mike-desktop] uncaught", err);
  if (app.isReady() && win === null) {
    dialog.showErrorBox("Mike", String(err?.message ?? err));
  }
});
