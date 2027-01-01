// The window's tabs as plain data: which are open, in what order, which one is
// in front, and which were closed. main.js owns the page views and keeps them
// in step with this; nothing here touches Electron, so the rules can be tested
// without a window.
//
// A tab is { id, url, title, icon, busy, attention }:
//   busy       an answer is being written in it (the row shows a spinner)
//   attention  an answer finished while the tab was in the background (the
//              row shows a dot until the tab is opened)

const MAX_CLOSED = 25;
const TITLE_LIMIT = 200;
// Names of the icons the web app may ask for; the row draws only these.
const ICONS = new Set([
  "chat",
  "ide",
  "project",
  "library",
  "tabular-review",
  "skill",
  "playbook",
  "history",
  "settings",
  "document",
]);

const HOME_TITLE = "Home";

function createTabs() {
  return { tabs: [], activeId: null, closed: [], nextId: 1 };
}

function indexOfTab(state, id) {
  return state.tabs.findIndex((tab) => tab.id === id);
}

function newTab(state, { url, title = HOME_TITLE, icon = "chat", history = null }) {
  return {
    tab: { id: state.nextId, url, title, icon, busy: false, attention: false, history },
    nextId: state.nextId + 1,
  };
}

/**
 * Opens a tab. With `beside`, it goes straight after that tab (a link opened
 * from it); otherwise at the end. A background tab does not come to the front.
 */
function openTab(state, { url, title, icon, history, beside = null, background = false }) {
  const { tab, nextId } = newTab(state, { url, title, icon, history });
  const at = beside === null ? -1 : indexOfTab(state, beside);
  const tabs = [...state.tabs];
  tabs.splice(at === -1 ? tabs.length : at + 1, 0, tab);
  const activeId = background && state.activeId !== null ? state.activeId : tab.id;
  return { state: { ...state, tabs, activeId, nextId }, id: tab.id };
}

/**
 * Closes a tab and remembers it for Reopen Closed Tab. When the tab in front
 * is closed, the one to its right comes forward, or the one to its left when
 * it was the last. `history` is the tab's Back and Forward list at the moment
 * it closed.
 */
function closeTab(state, id, history = null) {
  const at = indexOfTab(state, id);
  if (at === -1) return state;
  const tab = state.tabs[at];
  const tabs = state.tabs.filter((other) => other.id !== id);
  const closed = [
    ...state.closed,
    { url: tab.url, title: tab.title, icon: tab.icon, history, index: at },
  ].slice(-MAX_CLOSED);
  if (state.activeId !== id) return { ...state, tabs, closed };
  // The tab that comes forward is seen, so its dot goes.
  const activeId = (tabs[at] ?? tabs[at - 1])?.id ?? null;
  return {
    ...state,
    tabs: tabs.map((other) => (other.id === activeId ? { ...other, attention: false } : other)),
    activeId,
    closed,
  };
}

/**
 * Reopens the tab closed last, where it was, and brings it to the front.
 * With `limit` tabs open already it does nothing, and the closed tab stays
 * to be reopened later.
 */
function reopenTab(state, limit = Infinity) {
  const last = state.closed.at(-1);
  if (!last || state.tabs.length >= limit) return { state, id: null };
  const { tab, nextId } = newTab(state, last);
  const tabs = [...state.tabs];
  tabs.splice(Math.min(last.index, tabs.length), 0, tab);
  return {
    state: { ...state, tabs, activeId: tab.id, nextId, closed: state.closed.slice(0, -1) },
    id: tab.id,
  };
}

/** Brings a tab to the front, which is also when its dot goes. */
function activateTab(state, id) {
  if (indexOfTab(state, id) === -1) return state;
  return {
    ...state,
    activeId: id,
    tabs: state.tabs.map((tab) => (tab.id === id ? { ...tab, attention: false } : tab)),
  };
}

/** The tab `offset` places along from the one in front, wrapping at the ends. */
function neighbourTab(state, offset) {
  const at = indexOfTab(state, state.activeId);
  if (at === -1 || state.tabs.length === 0) return null;
  const count = state.tabs.length;
  return state.tabs[(((at + offset) % count) + count) % count].id;
}

/** Moves a tab to position `to` in the row. */
function moveTab(state, id, to) {
  const from = indexOfTab(state, id);
  if (from === -1 || !Number.isInteger(to)) return state;
  const target = Math.max(0, Math.min(state.tabs.length - 1, to));
  if (target === from) return state;
  const tabs = [...state.tabs];
  const [tab] = tabs.splice(from, 1);
  tabs.splice(target, 0, tab);
  return { ...state, tabs };
}

function cleanTitle(value) {
  if (typeof value !== "string") return null;
  const title = value.replace(/\s+/g, " ").trim().slice(0, TITLE_LIMIT);
  return title || null;
}

/**
 * Applies what a tab's page reports about itself. An answer that finishes in
 * a background tab leaves a dot on it; one that finishes in the tab in front
 * does not.
 */
/**
 * A tab's page loaded a new document. Whatever the page before it was
 * writing went with that page, and that is no answer finishing: no dot.
 */
function navigateTab(state, id, url) {
  const at = indexOfTab(state, id);
  if (at === -1) return state;
  const tabs = [...state.tabs];
  tabs[at] = { ...tabs[at], url, busy: false };
  return { ...state, tabs };
}

function updateTab(state, id, patch) {
  const at = indexOfTab(state, id);
  if (at === -1 || !patch || typeof patch !== "object") return state;
  const tab = state.tabs[at];
  const next = { ...tab };
  if (typeof patch.url === "string") next.url = patch.url;
  if ("title" in patch) next.title = cleanTitle(patch.title) ?? tab.title;
  if (typeof patch.icon === "string" && ICONS.has(patch.icon)) next.icon = patch.icon;
  if (typeof patch.busy === "boolean") {
    next.busy = patch.busy;
    if (tab.busy && !patch.busy && state.activeId !== id) next.attention = true;
    if (patch.busy) next.attention = false;
  }
  const tabs = [...state.tabs];
  tabs[at] = next;
  return { ...state, tabs };
}

/** What the tab row is sent: no history, which only main.js needs. */
function rowState(state) {
  return {
    activeId: state.activeId,
    tabs: state.tabs.map(({ id, title, icon, busy, attention }) => ({ id, title, icon, busy, attention })),
  };
}

module.exports = {
  HOME_TITLE,
  ICONS,
  MAX_CLOSED,
  createTabs,
  openTab,
  closeTab,
  reopenTab,
  activateTab,
  neighbourTab,
  moveTab,
  navigateTab,
  updateTab,
  rowState,
  cleanTitle,
};
