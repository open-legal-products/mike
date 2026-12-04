// The file access screen of the packaged Mac workspace: shown once before the
// local workspace opens, answered with Allow or Not now, never shown again,
// and reachable from Mike → Files and Downloads…. Downloads follow the answer:
// with access they save to the downloads folder without a dialog; without it
// they go through the save dialog.
//
// MIKE_E2E_DOWNLOADS_ACCESS answers for macOS, so no real privacy prompt
// appears on the test machine; a relaunch with "denied" stands for access
// turned off in System Settings. The save dialog is replaced in the main
// process by a will-download listener that picks the location, as the person
// would, whenever Mike left the save path to the dialog.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { FILE_ACCESS_ALLOW, FILE_ACCESS_HEADING, FILE_ACCESS_NOT_NOW } from "./helpers.mjs";
import { ARTIFACTS, deadline, launchWorkspace, openAssistant, screenshot } from "./pi-workspace.mjs";
import { printVideos } from "./video.mjs";

const root = await mkdtemp(path.join(tmpdir(), "Mike file access "));
const downloadDir = path.join(root, "downloads");
const chosenDir = path.join(root, "chosen in the dialog");
const downloadLog = path.join(root, "downloads.jsonl");
const MENU_ITEM = "Files and Downloads…";

const server = createServer((request, response) => {
  response.writeHead(200, {
    "Content-Type": "text/plain",
    "Content-Disposition": `attachment; filename="${path.basename(request.url)}"`,
  });
  response.end("Mike download fixture\n");
});

const launch = (userData, access) => launchWorkspace(userData, {
  MIKE_DOWNLOAD_DIR: downloadDir,
  MIKE_E2E_DOWNLOAD_LOG: downloadLog,
  MIKE_E2E_DOWNLOADS_ACCESS: access,
  MIKE_E2E_CAPTURE_EXTERNAL: path.join(root, "external.txt"),
});

async function outcome(userData) {
  const settings = JSON.parse(await readFile(path.join(userData, "settings.json"), "utf8"));
  return settings.downloadsAccess?.outcome ?? null;
}

async function waitForOutcome(userData, expected) {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    if ((await outcome(userData).catch(() => null)) === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.equal(await outcome(userData), expected);
}

async function logEntries() {
  try {
    return (await readFile(downloadLog, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

/** Stand in for the person at the save dialog: choose `chosenDir`. */
function answerSaveDialogs(app) {
  return app.evaluate(({ session }, directory) => {
    session.defaultSession.on("will-download", (_event, item) => {
      if (item.getSavePath()) return;
      globalThis.mikeE2eSaveDialogs = (globalThis.mikeE2eSaveDialogs ?? 0) + 1;
      item.setSavePath(`${directory}/${item.getFilename()}`);
    });
  }, chosenDir);
}

/** Download through the window's session, as an in-app download link does. */
async function download(app, name) {
  const before = (await logEntries()).length;
  const url = `http://127.0.0.1:${server.address().port}/${name}`;
  await app.evaluate(({ BrowserWindow }, target) => {
    BrowserWindow.getAllWindows()[0].webContents.downloadURL(target);
  }, url);
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    const entry = (await logEntries()).slice(before).find((each) => each.url === url);
    if (entry) return entry;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`The download of ${name} never finished`);
}

const openFromMenu = (app) => app.evaluate(({ Menu }, label) => {
  Menu.getApplicationMenu().items[0].submenu.items.find((item) => item.label === label).click();
}, MENU_ITEM);

const menuOffersScreen = (app) => app.evaluate(({ Menu }, label) =>
  Boolean(Menu.getApplicationMenu().items[0].submenu.items.find((item) => item.label === label && item.visible)), MENU_ITEM);

async function firstLaunchScreen(app, userData, name) {
  const page = await app.firstWindow();
  await page.getByRole("button", { name: /Start on this Mac/ }).click({ timeout: 120_000 });
  await page.getByRole("heading", { name: FILE_ACCESS_HEADING }).waitFor(deadline);
  assert.equal(await page.locator("#folder").textContent(), path.join(userData, "local"), "the screen shows the real data folder");
  assert.equal(await outcome(userData).catch(() => null), null, "nothing is recorded before the person answers");
  await screenshot(page, name);
  return page;
}

let app;
let page;
try {
  await mkdir(downloadDir, { recursive: true });
  await mkdir(chosenDir, { recursive: true });
  await mkdir(ARTIFACTS, { recursive: true });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  // Allow on first launch, then access turned off in System Settings.
  const allowed = path.join(root, "allow profile");
  app = await launch(allowed, "granted");
  page = await firstLaunchScreen(app, allowed, "file-access-01-first-launch");
  await page.getByRole("button", { name: FILE_ACCESS_ALLOW, exact: true }).click();
  page = await openAssistant(app);
  await waitForOutcome(allowed, "granted");
  await answerSaveDialogs(app);
  let entry = await download(app, "allowed.txt");
  assert.equal(entry.via, "folder", "with access a download saves to the folder without a dialog");
  assert.equal(entry.savePath, path.join(downloadDir, "allowed.txt"));
  assert.equal(await app.evaluate(() => globalThis.mikeE2eSaveDialogs ?? 0), 0);
  console.log("Allow: recorded granted, the workspace opened and the download saved without a dialog.");
  await app.close();

  app = await launch(allowed, "granted");
  page = await app.firstWindow();
  const input = page.getByPlaceholder("How can I help?");
  const heading = page.getByRole("heading", { name: FILE_ACCESS_HEADING });
  await input.or(page.getByRole("button", { name: "Continue on this Mac" })).or(heading).first().waitFor({ timeout: 120_000 });
  assert.equal(await heading.isVisible(), false, "the screen is not shown again after an answer");
  page = await openAssistant(app);
  assert.ok(await menuOffersScreen(app), `the Mike menu offers ${MENU_ITEM}`);
  console.log("Relaunch: the workspace opened without the screen.");
  await app.close();

  app = await launch(allowed, "denied");
  page = await openAssistant(app);
  await answerSaveDialogs(app);
  entry = await download(app, "revoked.txt");
  assert.equal(entry.via, "dialog", "access turned off falls back to the save dialog");
  assert.equal(entry.savePath, path.join(chosenDir, "revoked.txt"));
  assert.equal(await app.evaluate(() => globalThis.mikeE2eSaveDialogs), 1);
  await waitForOutcome(allowed, "denied");
  const workspaceUrl = page.url();
  await openFromMenu(app);
  await page.getByRole("heading", { name: FILE_ACCESS_HEADING }).waitFor(deadline);
  await page.getByText(/Privacy & Security, then Files and Folders/).waitFor();
  await page.getByRole("button", { name: "Check again", exact: true }).waitFor();
  await screenshot(page, "file-access-02-denied-from-menu");
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.waitForURL(workspaceUrl, deadline);
  console.log("Access turned off: the download used the save dialog, and the menu explains System Settings.");
  await app.close();

  // Not now on first launch, then Allow from the menu.
  const skipped = path.join(root, "not now profile");
  app = await launch(skipped, "granted");
  page = await firstLaunchScreen(app, skipped, "file-access-03-first-launch");
  await page.getByRole("button", { name: FILE_ACCESS_NOT_NOW, exact: true }).click();
  page = await openAssistant(app);
  await waitForOutcome(skipped, "skipped");
  await answerSaveDialogs(app);
  entry = await download(app, "skipped.txt");
  assert.equal(entry.via, "dialog", "without access a download goes through the save dialog");
  assert.equal(entry.state, "completed");
  assert.equal(entry.savePath, path.join(chosenDir, "skipped.txt"));
  assert.equal(await app.evaluate(() => globalThis.mikeE2eSaveDialogs), 1);
  console.log("Not now: recorded skipped, and the download used the save dialog.");

  await openFromMenu(app);
  await page.getByRole("heading", { name: FILE_ACCESS_HEADING }).waitFor(deadline);
  await page.getByText("Mike asks where to save each download.", { exact: false }).waitFor();
  await screenshot(page, "file-access-04-skipped-from-menu");
  await page.getByRole("button", { name: FILE_ACCESS_ALLOW, exact: true }).click();
  await page.getByText("Mike saves files you download to your Downloads folder.", { exact: true }).waitFor();
  await waitForOutcome(skipped, "granted");
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByPlaceholder("How can I help?").waitFor(deadline);
  entry = await download(app, "allowed-later.txt");
  assert.equal(entry.via, "folder", "after Allow from the menu a download saves without a dialog");
  assert.equal(entry.savePath, path.join(downloadDir, "allowed-later.txt"));
  console.log("Allow from the menu: recorded granted, and the next download saved without a dialog.");
  console.log("File access screen passed.");
} catch (error) {
  await page?.screenshot({ path: path.join(ARTIFACTS, "file-access-failure.png"), timeout: 3000 }).catch(() => {});
  throw error;
} finally {
  try {
    await app?.close();
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await printVideos();
  }
}
