const test = require("node:test");
const assert = require("node:assert/strict");
const {
  HOME_TITLE,
  MAX_CLOSED,
  createTabs,
  openTab,
  closeTab,
  reopenTab,
  activateTab,
  neighbourTab,
  moveTab,
  updateTab,
  navigateTab,
  rowState,
} = require("./model");

const open = (state, url, options = {}) => openTab(state, { url, ...options });
const urls = (state) => state.tabs.map((tab) => tab.url);

function three() {
  let state = createTabs();
  const ids = [];
  for (const url of ["/a", "/b", "/c"]) {
    const next = open(state, url);
    state = next.state;
    ids.push(next.id);
  }
  return { state, ids };
}

test("a new tab goes at the end, comes to the front and reads Home", () => {
  const { state, ids } = three();
  assert.deepEqual(urls(state), ["/a", "/b", "/c"]);
  assert.equal(state.activeId, ids[2]);
  assert.equal(state.tabs[0].title, HOME_TITLE);
});

test("a link opened in a new tab goes beside its tab without coming to the front", () => {
  const { state, ids } = three();
  const front = activateTab(state, ids[0]);
  const next = open(front, "/linked", { beside: ids[0], background: true });
  assert.deepEqual(urls(next.state), ["/a", "/linked", "/b", "/c"]);
  assert.equal(next.state.activeId, ids[0]);
});

test("the first tab comes to the front even when asked to open in the background", () => {
  const next = open(createTabs(), "/a", { background: true });
  assert.equal(next.state.activeId, next.id);
});

test("closing the tab in front brings forward the one to its right, or to its left at the end", () => {
  const { state, ids } = three();
  const middle = closeTab(activateTab(state, ids[1]), ids[1]);
  assert.equal(middle.activeId, ids[2]);
  const end = closeTab(state, ids[2]);
  assert.equal(end.activeId, ids[1]);
});

test("closing a background tab leaves the tab in front where it is", () => {
  const { state, ids } = three();
  assert.equal(closeTab(state, ids[0]).activeId, ids[2]);
});

test("closing the last tab leaves none in front", () => {
  const first = open(createTabs(), "/a");
  const closed = closeTab(first.state, first.id);
  assert.deepEqual(closed.tabs, []);
  assert.equal(closed.activeId, null);
});

test("the tab closed last reopens where it was, in front, with its history", () => {
  const { state, ids } = three();
  const history = { entries: [{ url: "/a0" }, { url: "/a" }], index: 1 };
  const closed = closeTab(state, ids[0], history);
  const reopened = reopenTab(closed);
  assert.deepEqual(urls(reopened.state), ["/a", "/b", "/c"]);
  assert.equal(reopened.state.activeId, reopened.id);
  assert.deepEqual(reopened.state.tabs[0].history, history);
  assert.equal(reopenTab(reopened.state).id, null, "nothing more to reopen");
});

test("at the limit a closed tab is not reopened, and is kept for later", () => {
  const { state, ids } = three();
  const closed = closeTab(state, ids[0]);
  const full = reopenTab(closed, 2);
  assert.equal(full.id, null);
  assert.equal(full.state, closed, "the closed tab is still there to reopen");
  assert.deepEqual(urls(reopenTab(full.state, 3).state), ["/a", "/b", "/c"]);
});

test("only the most recent closed tabs are remembered", () => {
  let state = createTabs();
  for (let n = 0; n < MAX_CLOSED + 5; n++) {
    const next = open(state, `/${n}`);
    state = closeTab(next.state, next.id);
  }
  assert.equal(state.closed.length, MAX_CLOSED);
  assert.equal(state.closed.at(-1).url, `/${MAX_CLOSED + 4}`);
});

test("next and previous wrap at the ends of the row", () => {
  const { state, ids } = three();
  assert.equal(neighbourTab(state, 1), ids[0]);
  assert.equal(neighbourTab(state, -1), ids[1]);
  assert.equal(neighbourTab(createTabs(), 1), null);
});

test("a tab can be dragged to another place in the row", () => {
  const { state, ids } = three();
  assert.deepEqual(urls(moveTab(state, ids[2], 0)), ["/c", "/a", "/b"]);
  assert.deepEqual(urls(moveTab(state, ids[0], 99)), ["/b", "/c", "/a"]);
  assert.equal(moveTab(state, ids[0], 0), state);
  assert.equal(moveTab(state, 999, 0), state);
});

test("an answer finishing in a background tab leaves a dot until the tab is opened", () => {
  const { state, ids } = three();
  let next = updateTab(state, ids[0], { busy: true });
  assert.equal(next.tabs[0].busy, true);
  next = updateTab(next, ids[0], { busy: false });
  assert.equal(next.tabs[0].attention, true);
  next = activateTab(next, ids[0]);
  assert.equal(next.tabs[0].attention, false);
});

test("a tab that comes to the front because another closed loses its dot", () => {
  const { state, ids } = three();
  // ids[2] is in front; an answer finishes behind it in the tab to its left.
  let next = updateTab(updateTab(state, ids[1], { busy: true }), ids[1], { busy: false });
  assert.equal(next.tabs[1].attention, true);
  next = closeTab(next, ids[2]);
  assert.equal(next.activeId, ids[1]);
  assert.equal(next.tabs[1].attention, false);
});

test("a page that loads something else stops being busy, and leaves no dot", () => {
  const { state, ids } = three();
  let next = updateTab(state, ids[0], { busy: true });
  next = navigateTab(next, ids[0], "http://localhost:3000/login");
  assert.deepEqual(
    { url: next.tabs[0].url, busy: next.tabs[0].busy, attention: next.tabs[0].attention },
    { url: "http://localhost:3000/login", busy: false, attention: false },
  );
  assert.equal(navigateTab(next, 999, "http://localhost:3000/x"), next);
});

test("an answer finishing in the tab in front leaves no dot", () => {
  const { state, ids } = three();
  const next = updateTab(updateTab(state, ids[2], { busy: true }), ids[2], { busy: false });
  assert.equal(next.tabs[2].attention, false);
});

test("a page's title is tidied and an unknown icon is ignored", () => {
  const { state, ids } = three();
  let next = updateTab(state, ids[0], { title: "  Harbour \n Street  lease ", icon: "project" });
  assert.equal(next.tabs[0].title, "Harbour Street lease");
  assert.equal(next.tabs[0].icon, "project");
  next = updateTab(next, ids[0], { title: "", icon: "../../etc/passwd" });
  assert.equal(next.tabs[0].title, "Harbour Street lease");
  assert.equal(next.tabs[0].icon, "project");
  next = updateTab(next, ids[0], { title: "x".repeat(500) });
  assert.equal(next.tabs[0].title.length, 200);
});

test("the row is sent each tab's state but not its history", () => {
  const { state } = three();
  const row = rowState(state);
  assert.equal(row.activeId, state.activeId);
  assert.deepEqual(Object.keys(row.tabs[0]), ["id", "title", "icon", "busy", "attention"]);
});
