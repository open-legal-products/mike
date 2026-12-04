// Electron host for the Pi assistant and Mike workspaces.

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
} = require("electron");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const DEFAULT_SERVER_URL = "https://app.mikeoss.com";
const LOCAL_FRONTEND_URL = require("./local/config").FRONTEND_URL;
const CONNECT_PAGE = path.join(__dirname, "pages", "connect.html");
const LOCAL_BOOT_PAGE = path.join(__dirname, "pages", "local-boot.html");
const WELCOME_PAGE = path.join(__dirname, "pages", "welcome.html");
const FILE_ACCESS_PAGE = path.join(__dirname, "pages", "file-access.html");
const FILE_ACCESS_URL = pathToFileURL(FILE_ACCESS_PAGE).href;
const PI_PAGE = path.join(__dirname, "pages", "pi.html");
const PI_URL = pathToFileURL(PI_PAGE).href;
const isMac = process.platform === "darwin";
const { workspaceMode } = require("./workspace");
const fileAccess = require("./file-access");
const loginItems = require("./login-item");
// Exact bundled file URLs: sibling paths and subframes receive no privileges.
const shellPageUrls = new Set([CONNECT_PAGE, LOCAL_BOOT_PAGE, WELCOME_PAGE, PI_PAGE, FILE_ACCESS_PAGE].map((page) => pathToFileURL(page).href));
function isShellPage(url) {
  try {
    const parsed = new URL(url);
    parsed.search = "";
    parsed.hash = "";
    return shellPageUrls.has(parsed.href);
  } catch { return false; }
}
const PING_TIMEOUT_MS = 3_000;
const PROBE_TIMEOUT_MS = 5_000;

// ---------------------------------------------------------------------------
// Settings — a plain JSON file in userData. Deliberately no dependency: the
// shell stores two things (server URL, window bounds) and a schema-less file
// keeps the prototype inspectable (~/Library/Application Support/Mike/).
// ---------------------------------------------------------------------------

const settingsPath = () => path.join(app.getPath("userData"), "settings.json");

function loadSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsPath(), "utf8"));
  } catch {
    return {};
  }
}

function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch };
  try {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify(next, null, 2));
  } catch (err) {
    console.error("[mike-desktop] failed to save settings", err);
  }
  return next;
}

// Precedence: --server-url= argv, then MIKE_SERVER_URL, then settings.json,
// then default. The two overrides exist so automation (e2e against a shifted
// compose stack) can retarget the packaged app without touching the user's
// real settings file.
const serverUrlOverride = () => {
  const argv = process.argv.find((a) => a.startsWith("--server-url="));
  const override =
    argv?.slice("--server-url=".length) ?? process.env.MIKE_SERVER_URL;
  return typeof override === "string" && override.trim()
    ? override.trim().replace(/\/+$/, "")
    : null;
};

let launchFlags = process.argv;
const currentMode = () => workspaceMode(loadSettings(), launchFlags, serverUrlOverride(), localStackAvailable());

function chooseWorkspace(settings) {
  // An explicit choice in the app supersedes the launcher's --pi/--local.
  launchFlags = [];
  saveSettings(settings);
}

const serverUrl = () => {
  const override = serverUrlOverride();
  if (override) return override;
  // In local mode the product's origin is the supervised local frontend —
  // returning it here keeps the origin fence, menu navigation, and the
  // connect screen's prefill all pointed at the right place with no special
  // cases downstream.
  if (currentMode() === "local") return LOCAL_FRONTEND_URL;
  const configured = loadSettings().serverUrl;
  return typeof configured === "string" && configured.trim()
    ? configured.trim()
    : DEFAULT_SERVER_URL;
};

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
// Navigation policy — who may show what, where.
//
// The main window hosts exactly one origin: the configured Mike server (plus
// the shell's own bundled pages). Popups exist for one reason: the MCP
// connector OAuth flow opens `about:blank` first to keep a synchronous window
// handle, then steers it through third-party consent pages and back to an
// API-origin callback that reports success via `window.opener.postMessage`.
// That whole chain must stay INSIDE the popup — bouncing any hop to the
// system browser severs `window.opener` and strands the flow.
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

// Child windows must NOT inherit the shell preload: a third-party consent
// page could otherwise call mikeDesktop.setServerUrl and repoint the shell at
// a hostile origin. `preload: undefined` here does defeat Electron's default
// preload inheritance (verified live: the popup has no window.mikeDesktop
// while window.opener/postMessage back to the app keep working — stripping
// the preload does not touch the opener wiring, which lives in Chromium's
// window-proxy plumbing, not in any script we inject).
const POPUP_WINDOW_OPTIONS = {
  autoHideMenuBar: true,
  webPreferences: {
    preload: undefined,
    contextIsolation: true,
    nodeIntegration: false,
  },
};

// Shared window.open policy for the main window and every child: blank and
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
  // mailto: matters even though the frontend has none of its own — the
  // markdown renderer gives every LLM-authored link target=_blank, and a
  // model can perfectly well emit a mailto link in an answer.
  if (isHttp(url) || url.startsWith("mailto:")) {
    openExternalOrCapture(url);
  }
  return { action: "deny" };
}

// Fence applied to every allowed child window (and, recursively, to popups a
// popup opens). Deliberately NOT attached: the connect-screen did-fail-load
// bounce — a consent page failing to load must not hijack the main session.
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

// Navigation policy for the main window, shared by will-navigate and
// will-redirect. App-origin and the shell's own pages pass; everything else is
// prevented, then — only if the MAIN WINDOW ITSELF initiated it — resolved to
// a download or the browser.
//
// The initiator gate closes an opener-tabnabbing hole the popup design opens
// up: every fenced popup holds a live window.opener handle, and the HTML spec
// lets a cross-origin auxiliary context navigate its opener. Without this
// check, a hostile consent page could run `opener.location = evil.dmg`, whose
// foreign navigation the main window would silently probe and download with no
// prompt. A navigation whose initiator is anything but the main window's own
// main frame (a popup, a subframe, or unknown) is dropped outright.
function handleMainWindowNavigation(event, url) {
  if (isAppOrigin(url)) return;
  // Bundled pages are opened by the main process via loadFile. Renderer
  // navigation (including redirects and dropped files) cannot open them.
  event.preventDefault();

  const selfInitiated =
    win &&
    !win.webContents.isDestroyed() &&
    event.initiator === win.webContents.mainFrame;
  if (!selfInitiated) return;

  if (isHttp(url)) {
    // Foreign-origin same-window navigation: probe whether it's really a
    // download (presigned doc URL) or a page for the browser — see the
    // Downloads section for why this can't be decided synchronously.
    void resolveForeignNavigation(url, win.webContents);
  } else if (url.startsWith("mailto:")) {
    // Same rationale as in windowOpenPolicy: model-authored markdown can emit
    // mailto links, and those belong to the OS mail client.
    openExternalOrCapture(url);
  }
  // Other schemes: swallowed. Nothing legitimate reaches here.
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

// Where downloads go when no folder was chosen on the set-up screen.
// MIKE_DOWNLOAD_DIR exists for e2e artifact capture.
const fallbackDownloadDir = () => process.env.MIKE_DOWNLOAD_DIR || app.getPath("downloads");
const proposedSaveFolder = () => fileAccess.defaultSaveFolder({ home: app.getPath("home") });

function setupDownloads() {
  session.defaultSession.on("will-download", (_event, item) => {
    // No save dialog: the flow starts from an in-app "download" affordance,
    // and a native prompt would be a worse experience than the browser it
    // replaces. The exception is a chosen folder Mike cannot write to (see
    // file-access.js): then the person picks where this download goes.
    const settings = loadSettings();
    const folder = fileAccess.recordedSaveFolder(settings);
    const decision = fileAccess.decideDownload({
      folder,
      fallback: fallbackDownloadDir(),
      writeProblem: (dir) => fileAccess.folderWriteProblem(dir),
    });
    if (folder && (decision.problem ?? null) !== fileAccess.saveFolderProblem(settings)) {
      saveSettings(fileAccess.problemPatch(folder, decision.problem));
    }
    const dir = decision.dir;
    let savePath = null;
    if (decision.saveTo === "dialog") {
      // Leaving the save path unset makes Electron show the save dialog.
      item.setSaveDialogOptions({ defaultPath: path.join(dir, item.getFilename()) });
    } else {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {
        /* setSavePath will surface the failure via "interrupted" below */
      }
      savePath = collisionFreeSavePath(dir, item.getFilename());
      item.setSavePath(savePath);
    }
    item.once("done", (_e, state) => {
      const savedTo = savePath ?? item.getSavePath();
      // Seam twin of MIKE_E2E_CAPTURE_EXTERNAL: an attached automation client
      // (Playwright over CDP) installs its own browser-level download
      // behavior, diverting the bytes away from setSavePath — so e2e can't
      // watch the directory. This log records that the handler ran, which
      // way it went, and where it saved (or would have, under automation).
      const logFile = process.env.MIKE_E2E_DOWNLOAD_LOG;
      if (logFile) {
        try {
          fs.appendFileSync(
            logFile,
            JSON.stringify({ state, savePath: savedTo, via: decision.saveTo, url: item.getURL() }) + "\n",
          );
        } catch (err) {
          console.error("[mike-desktop] failed to log download", err);
        }
      }
      if (savePath) reservedSavePaths.delete(savePath);
      if (state === "completed") {
        app.dock?.downloadFinished(savedTo);
      } else {
        console.error("[mike-desktop] download", state, item.getURL());
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Context menu — right-click copy/paste/spellcheck, the absence of which is
// the fastest way for a web-in-a-window app to feel broken. Shared by the
// main window and every child.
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
// Window
// ---------------------------------------------------------------------------

let win = null;
let navigationId = 0;

function loadShellPage(page, options) {
  navigationId++;
  return win?.loadFile(page, options);
}

// hiddenInset draws the traffic lights over the top-left of the page, where
// the web app has its sidebar. The web app's shell keeps a strip of
// --desktop-titlebar-inset clear at the top (0 in a browser). Setting it here
// moves the sidebar below the lights, makes the strip the window's drag
// handle, and shows the strip's Back and Forward buttons to the right of the
// lights. Only macOS draws controls over the page. The values are !important
// because the web app's own defaults would otherwise win the cascade.
const TITLEBAR_HEIGHT = 32;
// Centres the 12px lights in the strip.
const TRAFFIC_LIGHTS = { x: 20, y: (TITLEBAR_HEIGHT - 12) / 2 };
// Full screen hides the lights, so the buttons move to the window's edge.
const titlebarCss = (fullScreen) => `
  :root {
    --desktop-titlebar-inset: ${TITLEBAR_HEIGHT}px !important;
    --desktop-titlebar-controls-inset: ${fullScreen ? 12 : 84}px !important;
  }
  [data-slot="desktop-titlebar"] { -webkit-app-region: drag; }
  [data-slot="desktop-history"] { display: flex !important; -webkit-app-region: no-drag; }
`;
// The CSS inserted into the current document, or null when it has none.
let titlebarInset = null;

function applyTitlebarInset() {
  if (process.platform !== "darwin" || !win) return;
  const contents = win.webContents;
  if (!isHttp(contents.getURL())) return;
  const fullScreen = win.isFullScreen();
  if (titlebarInset?.fullScreen === fullScreen) return;
  const previous = titlebarInset;
  titlebarInset = {
    fullScreen,
    key: contents.insertCSS(titlebarCss(fullScreen)).catch(() => null),
  };
  void previous?.key
    .then((key) => key && contents.removeInsertedCSS(key))
    .catch(() => {});
}

// Back and Forward stay inside the workspace: older entries can be the
// shell's own pages, which would restart the connection flow.
function goHistory(offset) {
  const contents = win?.webContents;
  if (!contents || !isHttp(contents.getURL())) return;
  const history = contents.navigationHistory;
  const target = history.getEntryAtIndex(history.getActiveIndex() + offset);
  if (!target || !isHttp(target.url)) return;
  if (new URL(target.url).origin !== new URL(contents.getURL()).origin) return;
  history.goToOffset(offset);
}

function createWindow() {
  const { bounds } = loadSettings();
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
    // Content draws up to the top edge behind inset traffic lights — the
    // standard "modern mac app" look. The web app leaves a strip clear for
    // them; see applyProductChrome.
    titleBarStyle: isMac ? "hiddenInset" : "default",
    ...(isMac ? { trafficLightPosition: TRAFFIC_LIGHTS } : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  });

  win.once("ready-to-show", () => win.show());
  win.on("close", () => {
    saveSettings({ bounds: win.getBounds() });
  });
  win.on("closed", () => {
    win = null;
    navigationId++;
  });

  win.webContents.setWindowOpenHandler(windowOpenPolicy);
  win.webContents.on("did-create-window", fenceChildWindow);
  attachContextMenu(win.webContents);

  // will-redirect shares the handler: a 30x off-origin does NOT fire
  // will-navigate, and letting it through would render a foreign page in the
  // main window — the one window that carries the preload bridge. Same policy
  // for both.
  win.webContents.on("will-navigate", handleMainWindowNavigation);
  win.webContents.on("will-redirect", handleMainWindowNavigation);

  // Server died mid-session (laptop closed, docker stopped): show the
  // connection screen instead of Chromium's error page. Subframes and
  // subresources fail all the time (ad-blocked iframes, dead embeds) and
  // must not kick a healthy session to the connect screen.
  win.webContents.on(
    "did-fail-load",
    (_e, code, _desc, failedUrl, isMainFrame) => {
      if (!isMainFrame) return;
      if (code === -3 /* aborted, e.g. our own redirect */) return;
      if (failedUrl && failedUrl.startsWith("file:")) return;
      void showConnectPage();
    },
  );

  // The shell's own pages mark `-webkit-app-region: drag` regions (their
  // body doubles as a titlebar under hiddenInset), and Chromium only
  // replaces a window's native drag regions when the NEXT document reports
  // regions of its own. The web app declares no app-region at all, so
  // navigating shell page → product leaves the shell page's regions in
  // force — and after local-boot.html (whole body draggable) that is the
  // entire window: a drag region swallows every mouse event
  // (electron/electron#1354), so nothing in the product is clickable.
  // Force every http(s) document to report an explicit no-drag region,
  // which resets the native regions to none.
  win.webContents.on("did-navigate", (_e, url) => {
    buildMenu(url);
    // Inserted CSS does not outlive its document.
    titlebarInset = null;
    if (!isHttp(url)) return;
    void win.webContents
      .insertCSS("html, body { -webkit-app-region: no-drag; }")
      .catch(() => {});
    applyTitlebarInset();
  });

  // The three-finger form of the trackpad's "swipe between pages" gesture;
  // preload.js handles the two-finger form. Electron emits this on macOS
  // only, and the platform check keeps it that way if that ever changes.
  if (isMac) {
    win.on("swipe", (_e, direction) => {
      if (direction === "left") goHistory(-1);
      else if (direction === "right") goHistory(1);
    });
  }

  win.on("enter-full-screen", applyTitlebarInset);
  win.on("leave-full-screen", applyTitlebarInset);

  void connectOrExplain();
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
  if (!isMac || process.arch !== "arm64") return false;
  try {
    const { stackPaths } = require("./local/config");
    return fs.existsSync(stackPaths(app).gotrue);
  } catch {
    return false;
  }
}

async function connectOrExplain() {
  if (!win) return;
  const mode = currentMode();
  if (mode === "welcome") return loadShellPage(WELCOME_PAGE);
  if (mode === "pi") return loadShellPage(PI_PAGE);
  if (mode === "local") {
    if (localStackAvailable()) return startLocalAndLoad();
    return showConnectPage("This build does not include the full local workspace.");
  }
  const request = ++navigationId;
  const target = serverUrl();
  const reachable = isHttp(target) && await serverReachable(target);
  if (!win || request !== navigationId) return;
  if (reachable) {
    await win.loadURL(target);
  } else {
    await showConnectPage("The server could not be reached.");
  }
}

async function showConnectPage(error) {
  if (!win) return;
  await loadShellPage(CONNECT_PAGE, {
    query: { server: serverUrl(), ...(error ? { error } : {}) },
  });
}

// Boot the supervised local stack behind a progress page, then load the
// local frontend. Loaded lazily: remote-mode users never pay for the
// supervisor module.
//
// Until the person has seen the file access screen once, it stands in for the
// progress page. The stack boots behind it, so reading it costs no time; the
// person's answer then continues here, to the workspace if it is ready or to
// the progress page if not.
let localBootInFlight = null;
let lastLocalStatus = null;
async function startLocalAndLoad() {
  if (!win) return;
  const { startLocalStack, localStackRunning } = require("./local/supervisor");
  const askFirst = fileAccess.fileAccessScreenDue(loadSettings(), process.platform);
  if (localStackRunning() && !askFirst) return void (await win.loadURL(LOCAL_FRONTEND_URL));
  if (askFirst) {
    await showFileAccessPage({ revisit: false });
    if (localStackRunning()) return;
  } else {
    await loadShellPage(LOCAL_BOOT_PAGE);
    if (localBootInFlight && lastLocalStatus) win?.webContents.send("mike:local-status", lastLocalStatus);
  }
  if (localBootInFlight) return localBootInFlight;
  lastLocalStatus = null;
  localBootInFlight = (async () => {
    try {
      await startLocalStack(app, (msg) => {
        lastLocalStatus = msg;
        win?.webContents.send("mike:local-status", msg);
      });
      if (win && win.webContents.getURL() === pathToFileURL(LOCAL_BOOT_PAGE).href) {
        await win.loadURL(LOCAL_FRONTEND_URL);
      }
    } catch (err) {
      console.error("[mike-desktop] local stack failed", err);
      if (win && win.webContents.getURL() === pathToFileURL(LOCAL_BOOT_PAGE).href) {
        await showConnectPage("The local workspace could not start. See the local service logs for details.");
      }
    } finally {
      localBootInFlight = null;
    }
  })();
  await localBootInFlight;
}

// The set-up screen (file-access.html): first run of the local workspace
// (revisit false), or opened again from the Mike menu, which returns to the
// page it left.
let loginItem = null;
const currentLoginItem = () => (loginItem ??= loginItems.loginItem({ app }));
let fileAccessReturnUrl = null;
async function showFileAccessPage({ revisit }) {
  if (!win) return;
  const { dataPaths } = require("./local/config");
  const current = win.webContents.getURL();
  fileAccessReturnUrl = revisit && isHttp(current) ? current : null;
  const settings = loadSettings();
  const item = currentLoginItem();
  // On revisit the login item shows what macOS reports, since it can be
  // removed in System Settings; on first run it starts on.
  const login = revisit ? item.get() : { openAtLogin: loginItems.recordedLoginChoice(settings) ?? true, status: "" };
  const saveFolder = fileAccess.recordedSaveFolder(settings) ?? proposedSaveFolder();
  await loadShellPage(FILE_ACCESS_PAGE, {
    query: {
      dataFolder: dataPaths(app).root,
      saveFolder,
      saveFolderExists: fs.existsSync(saveFolder) ? "1" : "0",
      saveFolderProblem: fileAccess.saveFolderProblem(settings) ?? "",
      ...(item.supported ? { openAtLogin: login.openAtLogin ? "1" : "0", loginStatus: login.status ?? "" } : {}),
      ...(revisit ? { revisit: "1" } : {}),
    },
  });
}

// ---------------------------------------------------------------------------
// IPC for the connection screen
// ---------------------------------------------------------------------------

// These channels change where the shell points and reload it — power the
// hosted web app must never wield. The preload bridge is attached to the main
// window too, so gate every handler on the sender actually being one of the
// shell's own bundled pages (the connect screen); a request from the loaded
// product (or an XSS within it) is ignored.
const fromMainFrame = (event) => Boolean(win && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame);
const fromShellPage = (event) =>
  fromMainFrame(event) && isShellPage(event.senderFrame?.url ?? "");

// Sent by the preload for a two-finger swipe; see preload.js.
ipcMain.on("mike:history-swipe", (event, offset) => {
  if (!isMac || event.sender !== win?.webContents) return;
  if (event.senderFrame !== event.sender.mainFrame) return;
  if (offset === -1 || offset === 1) goHistory(offset);
});
ipcMain.handle("mike:get-server-url", () => serverUrl());
ipcMain.handle("mike:set-server-url", (event, url) => {
  if (fromShellPage(event)) {
    if (typeof url !== "string" || !URL.canParse(url) || !isHttp(url.trim())) {
      throw new Error("Enter a valid HTTP or HTTPS server address.");
    }
    // Choosing a URL is choosing remote mode — the two are one decision on
    // the connect screen, so flipping them together can't strand the app
    // pointed at a URL while local mode still owns the window.
    chooseWorkspace({ serverUrl: url.trim().replace(/\/+$/, ""), mode: "remote" });
  }
  return serverUrl();
});
ipcMain.handle("mike:retry", (event) => {
  if (fromShellPage(event)) return connectOrExplain();
});
ipcMain.handle("mike:start-local", (event) => {
  if (!fromShellPage(event) || !localStackAvailable()) return;
  chooseWorkspace({ mode: "local" });
  return startLocalAndLoad();
});
ipcMain.handle("mike:local-available", () => {
  // The connect screen only offers "Run locally" when this build actually
  // carries the stack (binaries fetched / resources staged).
  return localStackAvailable();
});
ipcMain.handle("mike:choose-cloud", (event) => {
  if (!fromShellPage(event)) return;
  // Recording the choice is what retires the first-run chooser.
  chooseWorkspace({ mode: "remote", serverUrl: DEFAULT_SERVER_URL });
  return connectOrExplain();
});
ipcMain.handle("mike:open-connect", (event) => {
  if (fromShellPage(event)) return showConnectPage();
});
ipcMain.handle("mike:open-workspaces", (event) => {
  if (fromShellPage(event)) return loadShellPage(WELCOME_PAGE);
});

// The file access screen's own channels: only that page may use them.
const fromFileAccessPage = (event) => {
  if (!fromShellPage(event)) return false;
  const url = new URL(event.senderFrame.url);
  url.search = "";
  url.hash = "";
  return url.href === FILE_ACCESS_URL;
};
// The system folder picker. Picking a folder there also grants Mike access
// to it, so macOS asks nothing more for the rest of this session.
ipcMain.handle("mike:pick-save-folder", async (event, current) => {
  if (!fromFileAccessPage(event)) return null;
  return fileAccess.pickFolder({
    current: typeof current === "string" ? current : proposedSaveFolder(),
    showOpenDialog: (options) => dialog.showOpenDialog(win, options),
  });
});
// Records the folder (taking effect for the next download) and reports
// whether Mike can write to it, creating it if needed.
ipcMain.handle("mike:set-save-folder", async (event, folder) => {
  if (!fromFileAccessPage(event)) return null;
  if (typeof folder !== "string" || !path.isAbsolute(folder)) throw new Error("Choose a folder.");
  const problem = await fileAccess.folderWriteProblemAsync(folder);
  saveSettings({ ...fileAccess.saveFolderPatch(folder), ...fileAccess.problemPatch(folder, problem) });
  return { path: folder, problem, exists: fs.existsSync(folder) };
});
ipcMain.handle("mike:set-open-at-login", (event, openAtLogin) => {
  if (!fromFileAccessPage(event)) return null;
  if (typeof openAtLogin !== "boolean") throw new Error("Open at login must be true or false.");
  saveSettings(loginItems.loginChoicePatch(openAtLogin));
  try {
    return loginItems.applyLoginChoice(currentLoginItem(), openAtLogin);
  } catch (err) {
    console.error("[mike-desktop] failed to change the login item", err);
    return currentLoginItem().get();
  }
});
ipcMain.handle("mike:file-access-continue", (event) => {
  if (!fromFileAccessPage(event)) return;
  const back = fileAccessReturnUrl;
  fileAccessReturnUrl = null;
  if (back && isAppOrigin(back)) return win?.loadURL(back);
  return connectOrExplain();
});
// "data" is the workspace folder, created if missing; "save" is the folder
// for saved files, recorded or proposed, shown only once it exists.
ipcMain.handle("mike:show-folder", (event, which) => {
  if (!fromFileAccessPage(event)) return;
  let folder;
  if (which === "data") {
    const { dataPaths } = require("./local/config");
    folder = dataPaths(app).root;
    fs.mkdirSync(folder, { recursive: true });
  } else if (which === "save") {
    folder = fileAccess.recordedSaveFolder(loadSettings()) ?? proposedSaveFolder();
    if (!fs.existsSync(folder)) return;
  } else {
    return;
  }
  openExternalOrCapture(pathToFileURL(folder).href);
});
ipcMain.handle("mike:start-pi", (event) => {
  if (!fromShellPage(event)) return;
  chooseWorkspace({ mode: "pi" });
  return loadShellPage(PI_PAGE);
});

const piBridge = require("./pi-bridge").registerPiBridge({
  ipcMain,
  getWindow: () => win,
  pageUrl: PI_URL,
  openRuntime: async () => {
    const { openPiRuntime } = await import("./pi/runtime.mjs");
    return openPiRuntime(app.getPath("userData"));
  },
});

ipcMain.handle("mike:guest-credentials", (event) => {
  // The one bridge call the PRODUCT may make (everything above is
  // shell-pages-only): the login page asks for the local guest account and
  // shows "Continue as guest" when it gets one. Answer only in local mode
  // and only to the local frontend itself — a hosted page, or anything a
  // hosted page manages to load in this window, must never be able to pull
  // credentials out of the shell.
  if (currentMode() !== "local" || !fromMainFrame(event)) return null;
  let senderOrigin;
  try {
    senderOrigin = new URL(event.senderFrame?.url ?? "").origin;
  } catch {
    return null;
  }
  if (senderOrigin !== new URL(LOCAL_FRONTEND_URL).origin) return null;
  const { dataPaths } = require("./local/config");
  const { loadOrCreateSecrets } = require("./local/secrets");
  const secrets = loadOrCreateSecrets(dataPaths(app).secretsFile);
  return { email: secrets.guestEmail, password: secrets.guestPassword };
});

// ---------------------------------------------------------------------------
// Menu — the part a browser tab can never give the product. ⌘1–⌘5 mirror the
// sidebar's NAV_ITEMS order (AppSidebar.tsx), ⌘6 the History entry from its
// footer menu, so muscle memory transfers between the sidebar and the keys.
// ---------------------------------------------------------------------------

function navigate(pathname) {
  if (!win) return;
  navigationId++;
  const target = new URL(pathname, serverUrl()).toString();
  void win.loadURL(target);
}

function buildMenu(url = "") {
  const inWebWorkspace = isHttp(url);
  const inPi = url === PI_URL;
  const template = [
    {
      label: isMac ? app.name : "Mike",
      submenu: [
        { role: "about" },
        { type: "separator" },
        {
          // mac convention: ⌘, is the app's settings, so it goes to the
          // product's settings page; the shell's own (rarer) server picker
          // moves to the shifted variant.
          label: "Settings…",
          enabled: inWebWorkspace,
          accelerator: "CmdOrCtrl+,",
          click: () => navigate("/settings"),
        },
        ...(isMac && currentMode() === "local" ? [{
          label: "Files and Startup…",
          click: () => void showFileAccessPage({ revisit: true }),
        }] : []),
        {
          label: "Change Server…",
          accelerator: "CmdOrCtrl+Shift+,",
          click: () => void showConnectPage(),
        },
        {
          label: "Switch Workspace…",
          visible: !localStackAvailable(),
          click: () => void loadShellPage(WELCOME_PAGE),
        },
        ...(localStackAvailable() && fs.existsSync(path.join(app.getPath("userData"), "pi", "main.jsonl")) ? [{
          label: "Open Preview Chats…",
          click: () => void loadShellPage(PI_PAGE),
        }] : []),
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
          label: "New Chat",
          enabled: inWebWorkspace || inPi,
          accelerator: "CmdOrCtrl+N",
          click: () => inPi ? win?.webContents.send("mike:pi-menu", "newChat") : navigate("/assistant"),
        },
        { type: "separator" },
        {
          label: "Assistant",
          enabled: inWebWorkspace,
          accelerator: "CmdOrCtrl+1",
          click: () => navigate("/assistant"),
        },
        {
          label: "Projects",
          enabled: inWebWorkspace,
          accelerator: "CmdOrCtrl+2",
          click: () => navigate("/projects"),
        },
        {
          label: "Library",
          enabled: inWebWorkspace,
          accelerator: "CmdOrCtrl+3",
          click: () => navigate("/library"),
        },
        {
          label: "Tabular Review",
          enabled: inWebWorkspace,
          accelerator: "CmdOrCtrl+4",
          click: () => navigate("/tabular-reviews"),
        },
        {
          label: "Workflows",
          enabled: inWebWorkspace,
          accelerator: "CmdOrCtrl+5",
          click: () => navigate("/workflows"),
        },
        {
          label: "History",
          enabled: inWebWorkspace || inPi,
          accelerator: "CmdOrCtrl+6",
          click: () => inPi ? win?.webContents.send("mike:pi-menu", "history") : navigate("/history"),
        },
        { type: "separator" },
        { role: "close" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        {
          label: "Home",
          enabled: inWebWorkspace,
          accelerator: "CmdOrCtrl+Shift+H",
          click: () => navigate("/"),
        },
        {
          label: "Back",
          enabled: inWebWorkspace,
          accelerator: "CmdOrCtrl+[",
          click: () => goHistory(-1),
        },
        {
          label: "Forward",
          enabled: inWebWorkspace,
          accelerator: "CmdOrCtrl+]",
          click: () => goHistory(1),
        },
        { type: "separator" },
        { role: "reload" },
        { role: "forceReload" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
        { role: "toggleDevTools" },
      ],
    },
    { role: "windowMenu" },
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

// Test seam: relocate userData BEFORE the single-instance lock and any window
// bounds are read/written. Without it an e2e run would fight the developer's
// own running Mike.app for the instance lock (and lose, quitting instantly)
// and would read/write their real window bounds. Must precede requestSingle-
// InstanceLock — the lock lives in userData.
if (process.env.MIKE_USER_DATA_DIR) {
  app.setPath("userData", process.env.MIKE_USER_DATA_DIR);
}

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

  // Flush the Pi journal and stop any supervised services before releasing
  // the installation's single-instance lock.
  let quitting = false;
  let stopped = false;
  app.on("before-quit", (event) => {
    if (stopped) return;
    const supervisor = require("./local/supervisor");
    if (quitting) {
      event.preventDefault();
      return;
    }
    const piClosed = piBridge.close();
    if (!piClosed && !supervisor.localStackActive()) return;
    event.preventDefault();
    quitting = true;
    void Promise.allSettled([
      piClosed,
      supervisor.stopLocalStack(),
    ]).then(() => {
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
