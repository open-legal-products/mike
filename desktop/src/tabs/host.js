// The window's tabs as Electron sees them: one page view per tab, stacked
// below the top row, with only the tab in front visible. What is open, in
// what order and which is in front is decided in model.js; this keeps the
// views in step with it.
//
// Each tab is its own page, so an answer being written in one keeps going
// while another is in front, and each has its own Back and Forward list. They
// share one session, so signing in and the web app's own messages between
// pages reach them all.

const { WebContentsView } = require("electron");
const model = require("./model");
const session = require("./session");
const { pageBounds } = require("./layout");

/**
 * @param {object} options
 * @param {Electron.BrowserWindow} options.win
 * @param {string} options.preload      preload script for every tab's page
 * @param {() => string} options.origin the workspace's origin; tabs stay inside it
 * @param {string} options.homePath     what a new tab opens
 * @param {(contents: Electron.WebContents) => void} options.configure
 *   attaches the window's navigation rules and menus to a new tab's page
 * @param {() => void} options.onChange called whenever the row would look different
 * @param {() => void} options.onEmpty  the last tab was closed
 * @param {(id: number) => void} options.onLoadFailed a tab's page could not be loaded
 * @param {(title: string) => boolean} options.confirmLeave
 *   a page has work that is not saved; true when the person lets it go
 */
// How long a page is given to answer before it is closed regardless: one
// that has stopped responding would otherwise keep its tab open for good.
const UNLOAD_WAIT_MS = 3_000;

function createTabHost({ win, preload, origin, homePath, configure, onChange, onEmpty, onLoadFailed, confirmLeave }) {
  let state = model.createTabs();
  let hidden = false;
  // id -> { view, pending, tried, unloading, left, contentStart, dark, pageReports }
  // `pending` is the address (and history) a tab has yet to load. Tabs brought
  // back at launch load when they are first opened, not all at once, and have
  // no view until then. `tried` is the history a tab is being brought back
  // with; `unloading` is a close that waits on the page, and `left` the
  // history the page had when it was asked to go.
  const records = new Map();

  const isHttp = (url) => /^https?:\/\//i.test(url);
  const inWorkspace = (url) => session.workspacePath(url, origin()) !== null;

  function idOf(contents) {
    for (const [id, record] of records) {
      if (record.view?.webContents === contents) return id;
    }
    return null;
  }

  function layoutViews() {
    if (win.isDestroyed()) return;
    const bounds = pageBounds(win.contentView.getBounds());
    for (const [id, record] of records) {
      if (!record.view) continue;
      record.view.setBounds(bounds);
      record.view.setVisible(!hidden && id === state.activeId);
    }
  }

  function historyOf(id) {
    const record = records.get(id);
    if (!record) return null;
    if (record.pending?.history || !record.view) return record.pending?.history ?? null;
    // A closed page's view no longer has one.
    const contents = record.view.webContents;
    if (!contents || contents.isDestroyed()) return record.left;
    const history = contents.navigationHistory;
    return {
      entries: history.getAllEntries().map(({ url, title }) => ({ url, title })),
      index: history.getActiveIndex(),
    };
  }

  function ensureLoaded(id) {
    const record = records.get(id);
    if (!record?.pending) return;
    const { url, history } = record.pending;
    record.pending = null;
    if (!record.view) createView(id, record);
    const contents = record.view.webContents;
    const restorable = Boolean(history && history.entries.length > 0 && history.entries.every((entry) => inWorkspace(entry.url)));
    record.restoring = restorable;
    record.tried = restorable ? history : null;
    const load = restorable
      ? contents.navigationHistory.restore({ entries: history.entries, index: history.index })
      : contents.loadURL(url);
    // A failed load is reported through did-fail-load.
    void Promise.resolve(load).catch(() => {});
  }

  function createView(id, record) {
    const view = new WebContentsView({
      webPreferences: {
        preload,
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: true,
      },
    });
    record.view = view;
    const contents = view.webContents;
    configure(contents);

    const navigated = (url, isMainFrame = true) => {
      if (!isMainFrame || !isHttp(url)) return;
      state = model.updateTab(state, id, { url });
      onChange();
    };
    contents.on("did-navigate", (_event, url) => {
      record.restoring = false;
      record.tried = null;
      // A new document speaks for itself: one that reports no title (the
      // sign-in page) must not keep the title of the page before it, nor
      // its spinner.
      record.pageReports = false;
      if (!isHttp(url)) return;
      state = model.navigateTab(state, id, url);
      onChange();
    });
    contents.on("did-navigate-in-page", (_event, url, isMainFrame) => navigated(url, isMainFrame));
    // Until a page says what it is, its document title stands in.
    contents.on("page-title-updated", (_event, title) => {
      if (record.pageReports) return;
      state = model.updateTab(state, id, { title });
      onChange();
    });
    contents.on("did-fail-load", (_event, code, _description, failedUrl, isMainFrame) => {
      if (!isMainFrame || code === -3 /* aborted, such as by our own redirect */) return;
      if (!records.has(id)) return;
      // What to load again once the workspace answers: with its Back and
      // Forward list, when it was being brought back with one.
      const history = record.restoring ? record.tried : null;
      record.restoring = false;
      if (isHttp(failedUrl) && inWorkspace(failedUrl)) record.pending = { url: failedUrl, history };
      onLoadFailed(id);
    });
    // The page is about to be unloaded (its tab or the window closed, or it
    // is loading something else) and says it has work that is not saved.
    // The person decides.
    contents.on("will-prevent-unload", (event) => {
      const tab = state.tabs.find((candidate) => candidate.id === id);
      if (confirmLeave(tab?.title ?? "")) {
        event.preventDefault();
        return;
      }
      record.unloading?.settle(false);
    });
    contents.once("destroyed", () => record.unloading?.settle(true));
    win.contentView.addChildView(view);
  }

  /** A tab that will show `url`, with nothing loaded yet. */
  function addRecord(id, url, history) {
    records.set(id, {
      view: null,
      pending: { url, history },
      restoring: false,
      tried: null,
      unloading: null,
      left: null,
      contentStart: 0,
      dark: null,
      pageReports: false,
    });
  }

  /**
   * Unloads a tab's page as a browser would: the page may say it has work
   * that is not saved, and then the person decides. Resolves true once the
   * page is gone, false when it was kept.
   */
  function unload(id) {
    const record = records.get(id);
    const contents = record?.view?.webContents;
    if (!contents || contents.isDestroyed()) return Promise.resolve(true);
    if (record.unloading) return record.unloading.promise;
    record.left = historyOf(id);
    let resolve;
    const promise = new Promise((done) => {
      resolve = done;
    });
    const timer = setTimeout(() => {
      if (!contents.isDestroyed()) contents.close();
    }, UNLOAD_WAIT_MS);
    record.unloading = {
      promise,
      settle(gone) {
        clearTimeout(timer);
        record.unloading = null;
        resolve(gone);
      },
    };
    if (contents.isCrashed()) contents.close();
    else contents.close({ waitForBeforeUnload: true });
    return promise;
  }

  function open({ url = new URL(homePath, origin()).href, title, icon, history = null, beside = null, background = false } = {}) {
    if (!inWorkspace(url)) return null;
    // No more tabs than a launch brings back, so none is dropped at the next.
    if (state.tabs.length >= session.MAX_TABS) return null;
    const next = model.openTab(state, { url, title, icon, history, beside, background });
    state = next.state;
    addRecord(next.id, url, history);
    // A tab opened in the background still loads straight away: it was asked
    // for just now, unlike one brought back at launch.
    ensureLoaded(next.id);
    layoutViews();
    if (state.activeId === next.id) focus();
    onChange();
    return next.id;
  }

  function destroy(id) {
    const record = records.get(id);
    if (!record) return;
    records.delete(id);
    if (!record.view) return;
    if (!win.isDestroyed()) win.contentView.removeChildView(record.view);
    const contents = record.view.webContents;
    if (contents && !contents.isDestroyed()) contents.close();
  }

  // Tabs that are closing and whose pages have yet to answer.
  const closing = new Set();

  /** Closes a tab, unless its page has unsaved work the person keeps. */
  function close(id) {
    const record = records.get(id);
    if (!record || closing.has(id)) return;
    const history = historyOf(id);
    closing.add(id);
    void unload(id).then((gone) => {
      closing.delete(id);
      if (gone && records.get(id) === record) closed(id, history);
    });
  }

  /**
   * Closes the tab in front. Asked again before that tab's page has
   * answered, it closes the tab that is about to come forward, so pressing
   * the key five times closes five tabs.
   */
  function closeFront() {
    let ahead = state;
    for (const id of closing) ahead = model.closeTab(ahead, id);
    if (ahead.activeId !== null) close(ahead.activeId);
  }

  function closed(id, history) {
    state = model.closeTab(state, id, history);
    destroy(id);
    if (state.tabs.length === 0) {
      onChange();
      onEmpty();
      return;
    }
    ensureLoaded(state.activeId);
    layoutViews();
    focus();
    onChange();
  }

  function closeOthers(id) {
    for (const other of state.tabs.map((tab) => tab.id)) {
      if (other !== id) close(other);
    }
  }

  function reopen() {
    const next = model.reopenTab(state);
    if (next.id === null) return null;
    state = next.state;
    const tab = state.tabs.find((candidate) => candidate.id === next.id);
    addRecord(next.id, tab.url, tab.history);
    ensureLoaded(next.id);
    layoutViews();
    focus();
    onChange();
    return next.id;
  }

  function focus() {
    if (hidden) return;
    const contents = records.get(state.activeId)?.view?.webContents;
    if (contents && !contents.isDestroyed()) contents.focus();
  }

  function activate(id, { keepRowFocus = false } = {}) {
    if (!records.has(id)) return;
    const changed = state.activeId !== id;
    state = model.activateTab(state, id);
    ensureLoaded(id);
    layoutViews();
    if (!keepRowFocus) focus();
    if (changed || !keepRowFocus) onChange();
  }

  function cycle(offset) {
    const id = model.neighbourTab(state, offset);
    if (id !== null) activate(id);
  }

  function move(id, index) {
    const next = model.moveTab(state, id, index);
    if (next === state) return;
    state = next;
    onChange();
  }

  /** What a tab's own page reports about itself; see preload.js. */
  function report(contents, patch) {
    const id = idOf(contents);
    if (id === null || !patch || typeof patch !== "object") return;
    const record = records.get(id);
    if (typeof patch.title === "string" && patch.title.trim()) record.pageReports = true;
    if (Number.isFinite(patch.contentStart)) record.contentStart = Math.max(0, Math.min(2000, Math.round(patch.contentStart)));
    if (typeof patch.dark === "boolean") record.dark = patch.dark;
    const { title, icon, busy } = patch;
    state = model.updateTab(state, id, { title, icon, busy });
    onChange();
  }

  function activeContents() {
    const contents = records.get(state.activeId)?.view?.webContents;
    return contents && !contents.isDestroyed() ? contents : null;
  }

  // Back and Forward stay inside the workspace. A tab brought back with its
  // history has that history before it has its page, and on macOS a Back
  // pressed in that moment was lost, so the two wait for the page.
  function historyTarget(offset) {
    const contents = activeContents();
    const record = records.get(state.activeId);
    if (!contents || record.pending || record.restoring) return null;
    const history = contents.navigationHistory;
    const target = history.getEntryAtIndex(history.getActiveIndex() + offset);
    return target && inWorkspace(target.url) ? history : null;
  }

  function goHistory(offset, contents = activeContents()) {
    if (!contents || contents !== activeContents()) return;
    historyTarget(offset)?.goToOffset(offset);
  }

  /** Shows `url` in the tab in front, or in a new tab when none is open. */
  function navigate(url) {
    const contents = activeContents();
    if (!contents) return void open({ url });
    if (!inWorkspace(url)) return;
    records.get(state.activeId).pending = null;
    void contents.loadURL(url).catch(() => {});
  }

  /** Loads again every tab whose page failed, once the workspace answers. */
  function reloadFailed() {
    ensureLoaded(state.activeId);
  }

  function setHidden(next) {
    if (hidden === next) return;
    hidden = next;
    layoutViews();
    if (!hidden) focus();
    onChange();
  }

  /** Opens the tabs saved by an earlier launch, or a single Home tab. */
  function restore(saved) {
    const restored = session.restoredSession(saved, origin(), homePath);
    restored.tabs.forEach((tab, index) => {
      const next = model.openTab(state, { ...tab, background: index !== 0 });
      state = next.state;
      addRecord(next.id, tab.url, tab.history);
    });
    const front = state.tabs[restored.active]?.id ?? state.activeId;
    state = model.activateTab(state, front);
    ensureLoaded(front);
    layoutViews();
    focus();
    onChange();
  }

  function closeAll() {
    for (const id of [...records.keys()]) destroy(id);
    state = model.createTabs();
    onChange();
  }

  /**
   * Before the window goes, every open page is unloaded as a browser would
   * unload it. The first page the person keeps keeps the window: false, and
   * the pages already unloaded load again when their tabs are next opened.
   * The tabs themselves stay as they are, to be brought back at the next
   * launch.
   */
  async function leaveAll() {
    const gone = [];
    for (const { id, url } of [...state.tabs]) {
      const record = records.get(id);
      if (!record?.view) continue;
      if (await unload(id)) {
        gone.push({ record, url });
        continue;
      }
      for (const left of gone) {
        if (!win.isDestroyed()) win.contentView.removeChildView(left.record.view);
        left.record.view = null;
        left.record.pending = { url: left.url, history: left.record.left };
        left.record.pageReports = false;
      }
      ensureLoaded(state.activeId);
      layoutViews();
      focus();
      onChange();
      return false;
    }
    return true;
  }

  return {
    open,
    close,
    closeFront,
    closeOthers,
    reopen,
    activate,
    cycle,
    move,
    report,
    goHistory,
    navigate,
    reloadFailed,
    setHidden,
    restore,
    closeAll,
    leaveAll,
    layout: layoutViews,
    focus,
    idOf,
    activeContents,
    count: () => state.tabs.length,
    activeId: () => state.activeId,
    canReopen: () => state.closed.length > 0,
    snapshot: () => session.sessionSnapshot(state, origin(), historyOf),
    /** What the top row needs to draw itself. */
    row() {
      const active = records.get(state.activeId);
      return {
        ...model.rowState(state),
        tabsStart: active?.contentStart ?? 0,
        // null until the page in front has said.
        dark: active?.dark ?? null,
        canGoBack: Boolean(historyTarget(-1)),
        canGoForward: Boolean(historyTarget(1)),
      };
    },
  };
}

module.exports = { createTabHost };
