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
 * @param {(title: string, page: { responding: boolean }) => boolean} options.confirmLeave
 *   a page has work that is not saved, or does not answer; true when the
 *   person lets it go
 */
// How long a page is given to say whether it has unsaved work. One that
// has not answered by then has stopped responding, and the person decides.
const UNSAVED_WAIT_MS = 3_000;

// Asks a page whether it has work that is not saved, without unloading it:
// the event a browser sends a page before it unloads it, answered the same
// ways. A page that is kept is left exactly as it was, and so is every
// other page, whatever they hold that no page would warn about.
const HAS_UNSAVED_WORK = `(() => {
  const event = document.createEvent("BeforeUnloadEvent");
  event.initEvent("beforeunload", false, true);
  window.dispatchEvent(event);
  return event.defaultPrevented || (typeof event.returnValue === "string" && event.returnValue !== "");
})()`;

function createTabHost({ win, preload, origin, homePath, configure, onChange, onEmpty, onLoadFailed, confirmLeave }) {
  let state = model.createTabs();
  let hidden = false;
  // id -> { view, pending, tried, contentStart, dark, pageReports }
  // `pending` is the address (and history) a tab has yet to load. Tabs brought
  // back at launch load when they are first opened, not all at once, and have
  // no view until then. `tried` is the history a tab is being brought back
  // with.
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
    if (!contents || contents.isDestroyed()) return null;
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
    // The page is about to load something else, or be reloaded, and says it
    // has work that is not saved. The person decides. (A tab or the window
    // closing asks through mayLeave, before any page is unloaded.)
    contents.on("will-prevent-unload", (event) => {
      const tab = state.tabs.find((candidate) => candidate.id === id);
      if (confirmLeave(tab?.title ?? "", { responding: true })) event.preventDefault();
    });
    win.contentView.addChildView(view);
  }

  /** A tab that will show `url`, with nothing loaded yet. */
  function addRecord(id, url, history) {
    records.set(id, {
      view: null,
      pending: { url, history },
      restoring: false,
      tried: null,
      contentStart: 0,
      dark: null,
      pageReports: false,
    });
  }

  /**
   * What a page says of its work: "saved", "unsaved", or "silent" when it
   * gave no answer in time. A page that has crashed holds nothing. The
   * question goes to the document the tab holds now, also while its next
   * one is on the way.
   */
  async function workOf(contents) {
    if (contents.isDestroyed() || contents.isCrashed()) return "saved";
    let timer;
    try {
      return await Promise.race([
        contents.mainFrame.executeJavaScript(HAS_UNSAVED_WORK).then((unsaved) => (unsaved ? "unsaved" : "saved")),
        new Promise((resolve) => {
          timer = setTimeout(resolve, UNSAVED_WAIT_MS, "silent");
        }),
      ]);
    } catch {
      // The page went while it was being asked.
      return "saved";
    } finally {
      clearTimeout(timer);
    }
  }

  /** The work of a tab's page; a tab with no page loaded holds nothing. */
  function workOfTab(id) {
    const contents = records.get(id)?.view?.webContents;
    return contents ? workOf(contents) : Promise.resolve("saved");
  }

  /**
   * Asks the person about a tab whose page has unsaved work, or gave no
   * answer: true when they let it go. The tab is brought forward first, so
   * they see what about.
   */
  function letGo(id, work) {
    if (!records.has(id) || win.isDestroyed()) return true;
    activate(id);
    const tab = state.tabs.find((candidate) => candidate.id === id);
    return confirmLeave(tab?.title ?? "", { responding: work !== "silent" });
  }

  /**
   * Whether a tab's page may be closed: yes, unless it has work that is not
   * saved, or cannot say, and the person keeps it. Nothing is unloaded here.
   */
  async function mayLeave(id) {
    const work = await workOfTab(id);
    return work === "saved" || letGo(id, work);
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
    closing.add(id);
    void mayLeave(id).then((leave) => {
      // The tab counts as closing until it is gone, so that closeFront,
      // asked again meanwhile, does not pick it a second time.
      try {
        if (leave && records.get(id) === record) closed(id, historyOf(id));
      } finally {
        closing.delete(id);
      }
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
    const next = model.reopenTab(state, session.MAX_TABS);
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
   * Before the window goes, every page is asked whether it may: false as
   * soon as the person keeps one. No page is unloaded until all of them may
   * go, so keeping the window keeps every page as it was.
   *
   * The pages are asked together, and asked again until a round finds
   * nothing new: a tab opened meanwhile, or a page that was edited after it
   * had answered, is asked before the window goes. A tab the person has let
   * go is not asked about twice.
   */
  async function leaveAll() {
    const letGoOf = new Set();
    for (;;) {
      const ids = state.tabs.map((tab) => tab.id).filter((id) => !letGoOf.has(id));
      const works = await Promise.all(ids.map(workOfTab));
      let quiet = state.tabs.every((tab) => letGoOf.has(tab.id) || ids.includes(tab.id));
      for (const [index, id] of ids.entries()) {
        if (works[index] === "saved") continue;
        if (!letGo(id, works[index])) return false;
        letGoOf.add(id);
        quiet = false;
      }
      if (quiet) return true;
    }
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
