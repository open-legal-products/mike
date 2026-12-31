// The open tabs as they are kept in settings.json between launches, so that
// quitting and reopening Mike shows the same tabs in the same order with the
// same one in front. Addresses are stored as paths within the workspace, not
// as full URLs, so nothing saved here can make a tab open another site.

const MAX_TABS = 50;
const MAX_HISTORY = 50;

/** The path of `url` inside the workspace at `origin`, or null when it is elsewhere. */
function workspacePath(url, origin) {
  try {
    const parsed = new URL(url);
    if (parsed.origin !== new URL(origin).origin) return null;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

/** A saved path as a URL in the workspace, or null when it is not a path. */
function workspaceUrl(savedPath, origin) {
  if (typeof savedPath !== "string" || !savedPath.startsWith("/") || savedPath.startsWith("//")) return null;
  try {
    const url = new URL(savedPath, origin);
    return url.origin === new URL(origin).origin ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * A tab's Back and Forward list as it is saved: the pages inside the
 * workspace, and which of them is showing. Pages elsewhere (there should be
 * none) are dropped, and the position moves with them.
 */
function savedHistory(history, origin) {
  if (!history || !Array.isArray(history.entries)) return null;
  const entries = [];
  let index = -1;
  history.entries.forEach((entry, at) => {
    const path = workspacePath(entry?.url ?? "", origin);
    if (path === null) return;
    entries.push({ path, title: typeof entry.title === "string" ? entry.title : "" });
    if (at <= history.index) index = entries.length - 1;
  });
  if (entries.length === 0) return null;
  const from = Math.max(0, Math.min(index - Math.floor(MAX_HISTORY / 2), entries.length - MAX_HISTORY));
  return { entries: entries.slice(from, from + MAX_HISTORY), index: Math.max(0, index - from) };
}

/** The saved list as URLs again, for Electron to restore. */
function restoredHistory(saved, origin) {
  if (!saved || !Array.isArray(saved.entries)) return null;
  const entries = [];
  for (const entry of saved.entries.slice(0, MAX_HISTORY)) {
    const url = workspaceUrl(entry?.path, origin);
    if (!url) return null;
    entries.push({ url, title: typeof entry.title === "string" ? entry.title : "" });
  }
  if (entries.length === 0) return null;
  const index = Number.isInteger(saved.index) ? Math.max(0, Math.min(entries.length - 1, saved.index)) : entries.length - 1;
  return { entries, index };
}

/**
 * What to write to settings.json for the tabs open now. `historyOf(id)` gives
 * a tab's Back and Forward list, or null.
 */
function sessionSnapshot(state, origin, historyOf = () => null) {
  const tabs = [];
  let active = 0;
  for (const tab of state.tabs.slice(0, MAX_TABS)) {
    const path = workspacePath(tab.url, origin);
    if (path === null) continue;
    if (tab.id === state.activeId) active = tabs.length;
    tabs.push({ path, title: tab.title, icon: tab.icon, history: savedHistory(historyOf(tab.id), origin) });
  }
  return { tabs, active };
}

/**
 * The tabs to open at launch: what was saved, or a single Home tab when
 * nothing usable was.
 */
function restoredSession(saved, origin, homePath) {
  const tabs = [];
  for (const entry of Array.isArray(saved?.tabs) ? saved.tabs.slice(0, MAX_TABS) : []) {
    const url = workspaceUrl(entry?.path, origin);
    if (!url) continue;
    tabs.push({
      url,
      ...(typeof entry.title === "string" && entry.title ? { title: entry.title } : {}),
      ...(typeof entry.icon === "string" ? { icon: entry.icon } : {}),
      history: restoredHistory(entry.history, origin),
    });
  }
  if (tabs.length === 0) return { tabs: [{ url: new URL(homePath, origin).href, history: null }], active: 0 };
  const active = Number.isInteger(saved.active) ? Math.max(0, Math.min(tabs.length - 1, saved.active)) : 0;
  return { tabs, active };
}

module.exports = {
  MAX_TABS,
  MAX_HISTORY,
  workspacePath,
  workspaceUrl,
  savedHistory,
  restoredHistory,
  sessionSnapshot,
  restoredSession,
};
