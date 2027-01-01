const test = require("node:test");
const assert = require("node:assert/strict");
const { createTabs, openTab, activateTab } = require("./model");
const {
  MAX_HISTORY,
  workspacePath,
  workspaceUrl,
  savedHistory,
  sessionSnapshot,
  restoredSession,
} = require("./session");

const ORIGIN = "http://localhost:42815";

test("only addresses inside the workspace are saved, as paths", () => {
  assert.equal(workspacePath(`${ORIGIN}/projects/1?tab=chats#top`, ORIGIN), "/projects/1?tab=chats#top");
  assert.equal(workspacePath("https://example.com/projects/1", ORIGIN), null);
  assert.equal(workspacePath("file:///etc/passwd", ORIGIN), null);
  assert.equal(workspacePath("nonsense", ORIGIN), null);
});

test("a saved path cannot lead outside the workspace", () => {
  assert.equal(workspaceUrl("/library", ORIGIN), `${ORIGIN}/library`);
  assert.equal(workspaceUrl("//evil.example/x", ORIGIN), null);
  assert.equal(workspaceUrl("https://evil.example/x", ORIGIN), null);
  // A backslash reads as a slash in a URL, so this names another host.
  assert.equal(workspaceUrl("/\\evil.example", ORIGIN), null);
  assert.equal(workspaceUrl(42, ORIGIN), null);
});

test("five tabs come back in the same order with the same one in front and their history", () => {
  let state = createTabs();
  const ids = [];
  for (const path of ["/assistant", "/projects/p1", "/assistant/chat/c1", "/library", "/tabular-reviews/r1"]) {
    const next = openTab(state, { url: `${ORIGIN}${path}`, title: path, icon: "chat" });
    state = next.state;
    ids.push(next.id);
  }
  state = activateTab(state, ids[2]);
  const histories = {
    [ids[2]]: { entries: [{ url: `${ORIGIN}/assistant`, title: "Home" }, { url: `${ORIGIN}/assistant/chat/c1`, title: "Chat" }], index: 1 },
  };
  const saved = JSON.parse(JSON.stringify(sessionSnapshot(state, ORIGIN, (id) => histories[id] ?? null)));
  const restored = restoredSession(saved, ORIGIN, "/assistant");

  assert.deepEqual(restored.tabs.map((tab) => tab.url), state.tabs.map((tab) => tab.url));
  assert.equal(restored.active, 2);
  assert.deepEqual(restored.tabs[2].history, histories[ids[2]]);
  assert.equal(restored.tabs[0].history, null);
  assert.equal(restored.tabs[1].title, "/projects/p1");
});

test("with nothing saved, or nothing usable, a single Home tab opens", () => {
  const home = { tabs: [{ url: `${ORIGIN}/assistant`, history: null }], active: 0 };
  assert.deepEqual(restoredSession(undefined, ORIGIN, "/assistant"), home);
  assert.deepEqual(restoredSession({ tabs: [] }, ORIGIN, "/assistant"), home);
  assert.deepEqual(restoredSession({ tabs: [{ path: "https://evil.example/" }, null, "x"], active: 7 }, ORIGIN, "/assistant"), home);
});

test("a saved tab with a damaged history still opens at its address", () => {
  const restored = restoredSession({
    tabs: [{ path: "/library", history: { entries: [{ path: "https://evil.example/" }], index: 0 } }],
    active: 0,
  }, ORIGIN, "/assistant");
  assert.deepEqual(restored.tabs, [{ url: `${ORIGIN}/library`, history: null }]);
});

test("pages outside the workspace are dropped from a saved history and the position follows", () => {
  const history = {
    entries: [
      { url: "file:///boot.html", title: "" },
      { url: `${ORIGIN}/a`, title: "A" },
      { url: `${ORIGIN}/b`, title: "B" },
    ],
    index: 2,
  };
  assert.deepEqual(savedHistory(history, ORIGIN), {
    entries: [{ path: "/a", title: "A" }, { path: "/b", title: "B" }],
    index: 1,
  });
  assert.equal(savedHistory({ entries: [{ url: "file:///boot.html" }], index: 0 }, ORIGIN), null);
});

test("a long history is cut down around the page that is showing", () => {
  const entries = Array.from({ length: 200 }, (_, n) => ({ url: `${ORIGIN}/${n}`, title: "" }));
  const saved = savedHistory({ entries, index: 150 }, ORIGIN);
  assert.equal(saved.entries.length, MAX_HISTORY);
  assert.equal(saved.entries[saved.index].path, "/150");
});
