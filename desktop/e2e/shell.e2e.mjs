// The window's top row and its tabs, against a loopback page standing in for
// the Mike web app: opening, closing, reopening and reordering tabs, what a
// tab shows while an answer is written behind it, messages between tabs, and
// the tabs coming back after a quit. No services or credentials needed.
//
// Runs the app from source by default. MIKE_E2E_BINARY runs the packaged app
// at that path, and MIKE_E2E_PACKAGED=1 the one `npm run dist:shell` built.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";
import { LAUNCH_ARGS, packagedAppBinary } from "./helpers.mjs";

const desktopDir = path.join(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const TITLES = { "/assistant": "Home", "/projects": "Projects", "/library": "Library" };

// Each page reports itself the way the web app does (see the web app's
// DesktopTabReporter) and listens on the channel the web app uses to tell
// its other tabs about a change.
const page = (url) => {
  const { pathname } = new URL(url, "http://localhost");
  const title = TITLES[pathname] ?? `Chat ${pathname.split("/").pop()}`;
  const icon = pathname.startsWith("/projects") ? "project" : pathname.startsWith("/library") ? "library" : "chat";
  return `<!doctype html><title>${title}</title>
    <body style="margin:0;padding-top:12px;margin-top:calc(var(--desktop-shell-lift, 0px) * -1)">
    <h1>${title}</h1>
    <a id="chat-link" href="/assistant/chat/7">Chat seven</a>
    <a id="blank-link" target="_blank" href="/library">Library in a tab</a>
    <button id="ask">Ask</button>
    <button id="draft">Draft</button>
    <p id="heard"></p>
    <script>
      const report = (patch) => window.mikeDesktop && window.mikeDesktop.updateTab(patch);
      report({ title: ${JSON.stringify(title)}, icon: ${JSON.stringify(icon)}, contentStart: 268, dark: false });
      const channel = new BroadcastChannel("mike:test");
      channel.onmessage = (event) => { document.getElementById("heard").textContent = event.data; };
      window.tell = (text) => channel.postMessage(text);
      window.answer = (ms) => { report({ busy: true }); setTimeout(() => report({ busy: false }), ms); };
      // Work that is not saved, the way a page tells its browser of it.
      document.getElementById("draft").addEventListener("click", () => {
        window.onbeforeunload = (event) => { event.preventDefault(); event.returnValue = ""; };
      });
    </script>`;
};

const server = createServer((request, response) => {
  // A page that cannot be loaded.
  if (request.url === "/broken") return void request.socket.destroy();
  response.writeHead(200, { "content-type": "text/html" });
  response.end(page(request.url));
});

const root = await mkdtemp(path.join(tmpdir(), "Mike shell "));
const profile = path.join(root, "profile");
let app;

const packaged = process.env.MIKE_E2E_BINARY || (process.env.MIKE_E2E_PACKAGED === "1" ? packagedAppBinary(desktopDir) : null);
const launch = async (args, userData = profile) => {
  const launched = await electron.launch({
    executablePath: packaged ?? require("electron"),
    args: [
      ...(packaged ? [] : [desktopDir]),
      ...args,
      // Chromium refuses to run sandboxed as root, which CI containers are.
      ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
      ...LAUNCH_ARGS,
    ],
    env: { ...process.env, MIKE_USER_DATA_DIR: userData, MIKE_FOLDER_DIR: path.join(root, "Mike"), MIKE_SERVER_URL: "" },
  });
  return launched;
};

// The row is the window's own page; every other page is a tab's.
const rowPage = async () => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const found = app.windows().find((candidate) => candidate.url().endsWith("/pages/shell.html"));
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("the window's top row did not load");
};
const tabPage = async (pathname, origin) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const found = app.windows().find((candidate) => candidate.url() === `${origin}${pathname}`);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no tab is showing ${pathname}`);
};
const tabNames = (row) => row.getByRole("tab").evaluateAll((tabs) => tabs.map((tab) => tab.querySelector(".tab-title").textContent));
const selectedTab = (row) => row.getByRole("tab", { selected: true }).locator(".tab-title").textContent();
// What every page in the window is showing and where it is in its history,
// for a failure's message.
const pagesNow = () => app.evaluate(({ webContents }) => webContents.getAllWebContents().map((contents) => ({
  url: contents.getURL(),
  loading: contents.isLoading(),
  at: contents.navigationHistory.getActiveIndex(),
  history: contents.navigationHistory.getAllEntries().map((entry) => entry.url),
}))).catch((error) => String(error));
const expectTabs = async (row, names, selected) => {
  try {
    await row.waitForFunction(
      ({ names, selected }) => {
        const tabs = [...document.querySelectorAll('[role="tab"]')];
        const shown = tabs.map((tab) => tab.querySelector(".tab-title").textContent);
        const front = tabs.find((tab) => tab.getAttribute("aria-selected") === "true");
        return JSON.stringify(shown) === JSON.stringify(names) && front?.querySelector(".tab-title").textContent === selected;
      },
      { names, selected },
      { timeout: 15_000 },
    );
  } catch {
    // Read after the wait, so the message says what the row ended up showing.
    assert.fail(`expected tabs ${JSON.stringify(names)} with ${selected} in front, got ${JSON.stringify(await tabNames(row))} with ${await selectedTab(row).catch(() => "none")}; pages: ${JSON.stringify(await pagesNow())}`);
  }
};
// What the person answers when asked about work that is not saved (0 to
// discard it, 1 to keep the page), and what they were asked.
const answerUnsaved = (choice) => app.evaluate(({ dialog }, choice) => {
  globalThis.unsavedAsked ??= [];
  dialog.showMessageBoxSync = (_window, options) => {
    globalThis.unsavedAsked.push(options.message);
    return choice;
  };
}, choice);
const unsavedAsked = () => app.evaluate(() => globalThis.unsavedAsked ?? []);
// The pages the window is showing: the one in front, or none under a notice.
const shownPages = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].contentView.children
  .filter((view) => view.getVisible())
  .map((view) => new URL(view.webContents.getURL()).pathname));
const menu = (id) => app.evaluate(({ Menu }, id) => Menu.getApplicationMenu().getMenuItemById(id).click(), id);

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;

  // A first launch opens one Home tab, with its page straight below the row.
  app = await launch([`--server-url=${origin}`]);
  let row = await rowPage();
  await expectTabs(row, ["Home"], "Home");
  const home = await tabPage("/assistant", origin);
  const pageBox = () => app.evaluate(({ BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows();
    const [width, height] = window.getContentSize();
    const bounds = window.contentView.children[0].getBounds();
    return { x: bounds.x, y: bounds.y, fills: bounds.width === width && bounds.height === height - 36 };
  });
  // The window settles its size a moment after it is shown.
  for (let attempt = 0; attempt < 50 && !(await pageBox()).fills; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(await pageBox(), { x: 0, y: 36, fills: true });
  assert.equal(await home.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--desktop-shell-lift").trim()), "12px");
  assert.equal(await home.evaluate(() => typeof window.mikeShell), "undefined", "a tab's page cannot drive the row");
  assert.equal(await row.evaluate(() => typeof window.mikeDesktop), "undefined");
  // The tabs line up with the page's left edge, past the sidebar.
  assert.equal(Math.round((await row.getByRole("tab").first().boundingBox()).x), 268);
  assert.equal(await row.getByRole("button", { name: "Back" }).isDisabled(), true);

  // The + button opens Home in a new tab and brings it to the front.
  await row.getByRole("button", { name: "New tab" }).click();
  await expectTabs(row, ["Home", "Home"], "Home");
  assert.equal(await row.getByRole("tab").nth(1).getAttribute("aria-selected"), "true");

  // A Command-click opens the link beside the current tab, behind it.
  await row.getByRole("tab").first().click();
  await home.locator("#chat-link").click({ modifiers: ["ControlOrMeta"] });
  await expectTabs(row, ["Home", "Chat 7", "Home"], "Home");
  assert.equal(await row.getByRole("tab").first().getAttribute("aria-selected"), "true");

  // A link that asks for a new tab gets one, in front; so does the web app
  // when it asks through the bridge, here behind.
  await home.locator("#blank-link").click();
  await expectTabs(row, ["Home", "Library", "Chat 7", "Home"], "Library");
  const library = await tabPage("/library", origin);
  await library.evaluate(() => window.mikeDesktop.openTab("/projects", { background: true }));
  await expectTabs(row, ["Home", "Library", "Projects", "Chat 7", "Home"], "Library");

  // An answer written behind another tab shows a spinner, then a dot until
  // the tab is opened.
  const chat = await tabPage("/assistant/chat/7", origin);
  await chat.evaluate(() => window.answer(600));
  const chatTab = row.locator(".tab", { hasText: "Chat 7" });
  await chatTab.locator(".tab-spinner").waitFor();
  await chatTab.locator(".tab-dot").waitFor();
  assert.equal(await chatTab.getByRole("tab").getAttribute("aria-label"), "Chat 7, answer ready");
  await chatTab.getByRole("tab").click();
  await expectTabs(row, ["Home", "Library", "Projects", "Chat 7", "Home"], "Chat 7");
  assert.equal(await chatTab.locator(".tab-dot").count(), 0);

  // What one tab tells the others reaches them without a reload.
  await chat.evaluate(() => window.tell("renamed to Lease review"));
  await home.waitForFunction(() => document.getElementById("heard").textContent === "renamed to Lease review");
  await library.waitForFunction(() => document.getElementById("heard").textContent === "renamed to Lease review");

  // A page that fails to load says so in its own tab only: the notice goes
  // when another tab comes forward, and is there again with its tab.
  const stopped = row.getByRole("heading", { name: "Mike stopped responding" });
  await chat.evaluate(() => window.mikeDesktop.openTab("/broken"));
  await stopped.waitFor();
  assert.equal(await row.getByRole("tab").count(), 6);
  assert.deepEqual(await shownPages(), []);
  await row.getByRole("tab").first().click();
  await stopped.waitFor({ state: "hidden" });
  assert.deepEqual(await shownPages(), ["/assistant"]);
  await row.getByRole("tab").nth(4).click();
  await stopped.waitFor();
  await row.locator(".tab").nth(4).getByRole("button").click();
  await stopped.waitFor({ state: "hidden" });
  await chatTab.getByRole("tab").click();
  await expectTabs(row, ["Home", "Library", "Projects", "Chat 7", "Home"], "Chat 7");
  assert.deepEqual(await shownPages(), ["/assistant/chat/7"]);

  // Back and Forward belong to the tab in front.
  await chat.evaluate(() => { location.href = "/assistant/chat/8"; });
  await expectTabs(row, ["Home", "Library", "Projects", "Chat 8", "Home"], "Chat 8");
  await row.getByRole("button", { name: "Back" }).click();
  await expectTabs(row, ["Home", "Library", "Projects", "Chat 7", "Home"], "Chat 7");
  await row.getByRole("button", { name: "Forward" }).click();
  await expectTabs(row, ["Home", "Library", "Projects", "Chat 8", "Home"], "Chat 8");

  // Control-Tab moves along the row and wraps; the arrow keys do the same
  // from the row itself.
  await menu("next-tab");
  await expectTabs(row, ["Home", "Library", "Projects", "Chat 8", "Home"], "Home");
  assert.equal(await row.getByRole("tab").nth(4).getAttribute("aria-selected"), "true");
  await menu("next-tab");
  assert.equal(await row.getByRole("tab").nth(0).getAttribute("aria-selected"), "true");
  await menu("previous-tab");
  await menu("previous-tab");
  await expectTabs(row, ["Home", "Library", "Projects", "Chat 8", "Home"], "Chat 8");

  // A tab whose page has work that is not saved asks before it closes, and
  // stays when the person keeps it.
  await chat.locator("#draft").click();
  await answerUnsaved(1);
  await row.getByRole("button", { name: "Close Chat 8" }).click();
  for (let attempt = 0; attempt < 50 && (await unsavedAsked()).length < 1; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(await unsavedAsked(), ["“Chat 8” has changes that are not saved yet."]);
  await expectTabs(row, ["Home", "Library", "Projects", "Chat 8", "Home"], "Chat 8");
  assert.equal(await chat.getByRole("heading", { name: "Chat 8" }).isVisible(), true);

  // A page that has stopped responding cannot say whether its work is
  // saved, so the person is asked about that too, and Cancel keeps the tab.
  await chat.evaluate(() => {
    setTimeout(() => {
      const until = Date.now() + 10_000;
      while (Date.now() < until);
    }, 50);
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await row.getByRole("button", { name: "Close Chat 8" }).click();
  for (let attempt = 0; attempt < 80 && (await unsavedAsked()).length < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal((await unsavedAsked())[1], "“Chat 8” is not responding.");
  await expectTabs(row, ["Home", "Library", "Projects", "Chat 8", "Home"], "Chat 8");

  // Closing a tab, whatever its page says, and bringing it back with its
  // history.
  await answerUnsaved(0);
  await row.getByRole("button", { name: "Close Chat 8" }).click();
  await expectTabs(row, ["Home", "Library", "Projects", "Home"], "Home");
  await menu("reopen-tab");
  await expectTabs(row, ["Home", "Library", "Projects", "Chat 8", "Home"], "Chat 8");
  await row.getByRole("button", { name: "Back" }).click();
  await expectTabs(row, ["Home", "Library", "Projects", "Chat 7", "Home"], "Chat 7");

  // Five tabs, their order and the one in front survive a quit.
  await app.close();
  const saved = JSON.parse(await readFile(path.join(profile, "settings.json"), "utf8")).session;
  assert.deepEqual(saved.tabs.map((tab) => tab.path), ["/assistant", "/library", "/projects", "/assistant/chat/7", "/assistant"]);
  assert.equal(saved.active, 3);
  assert.equal(saved.server, origin);
  app = await launch([`--server-url=${origin}`]);
  row = await rowPage();
  await expectTabs(row, ["Home", "Library", "Projects", "Chat 7", "Home"], "Chat 7");
  await row.getByRole("button", { name: "Forward" }).click();
  await expectTabs(row, ["Home", "Library", "Projects", "Chat 8", "Home"], "Chat 8");
  // A tab that was behind loads when it is opened.
  await row.getByRole("tab").nth(2).click();
  await (await tabPage("/projects", origin)).getByRole("heading", { name: "Projects" }).waitFor();

  // Closing the window asks the same of every page, and a page that is kept
  // keeps the window, its tabs and every other page as it was: what Home
  // holds, which no page would warn about, is still there.
  await row.getByRole("tab").first().click();
  const keptHome = await tabPage("/assistant", origin);
  await keptHome.getByRole("heading", { name: "Home" }).waitFor();
  await keptHome.evaluate(() => { window.halfWritten = "a question not yet sent"; });
  await row.getByRole("tab").nth(2).click();
  await (await tabPage("/projects", origin)).locator("#draft").click();
  await answerUnsaved(1);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  for (let attempt = 0; attempt < 50 && (await unsavedAsked()).length < 1; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(await unsavedAsked(), ["“Projects” has changes that are not saved yet."]);
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1);
  await expectTabs(row, ["Home", "Library", "Projects", "Chat 8", "Home"], "Projects");
  assert.deepEqual(await shownPages(), ["/projects"]);
  assert.equal(await keptHome.evaluate(() => window.halfWritten), "a question not yet sent");
  // Asked to close twice in a row, the person is asked once.
  await app.evaluate(({ BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows();
    window.close();
    window.close();
  });
  for (let attempt = 0; attempt < 50 && (await unsavedAsked()).length < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((await unsavedAsked()).length, 2);
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1);

  // Closing the last tab closes the window. On macOS the app stays open
  // without one; elsewhere it quits with its last window, and must quit
  // cleanly.
  await answerUnsaved(0);
  const quit = new Promise((resolve) => {
    app.process().once("exit", (code, signal) => resolve({ code, signal }));
  });
  for (let remaining = 5; remaining > 0; remaining -= 1) await menu("close-tab");
  if (process.platform === "darwin") {
    await app.evaluate(async ({ BrowserWindow }) => {
      for (let attempt = 0; attempt < 50 && BrowserWindow.getAllWindows().length > 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (BrowserWindow.getAllWindows().length > 0) throw new Error("the window stayed open");
    });
    await app.close();
  } else {
    const ended = await Promise.race([
      quit,
      new Promise((resolve) => setTimeout(resolve, 15_000, "the app was still running")),
    ]);
    assert.deepEqual(ended, { code: 0, signal: null });
  }

  // Tabs saved against another server are not brought back against this one.
  const elsewhere = path.join(root, "elsewhere");
  await mkdir(elsewhere);
  await writeFile(path.join(elsewhere, "settings.json"), JSON.stringify({
    session: { tabs: [{ path: "/library", title: "Library" }, { path: "/projects", title: "Projects" }], active: 1, server: "http://127.0.0.1:9" },
  }));
  app = await launch([`--server-url=${origin}`], elsewhere);
  row = await rowPage();
  await expectTabs(row, ["Home"], "Home");
  await app.close();

  // When Mike cannot be reached the window says so and offers to try again.
  app = await launch(["--server-url=http://127.0.0.1:9"], path.join(root, "unreachable"));
  row = await rowPage();
  await row.getByRole("heading", { name: "Mike could not be reached" }).waitFor({ timeout: 30_000 });
  assert.equal(await row.getByRole("button", { name: "Try again" }).isVisible(), true);
  assert.equal(await row.getByRole("tab").count(), 0);
  console.log("Desktop window: tabs opened, closed, reopened and restored; background answer, messages between tabs, history, unsaved work, a failed page and the unreachable notice passed.");
} finally {
  await app?.close().catch(() => {});
  server.close();
  await rm(root, { recursive: true, force: true });
}
