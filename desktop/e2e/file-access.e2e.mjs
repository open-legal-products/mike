// The set-up screen of the packaged Mac workspace: shown once before the
// local workspace opens, answered with Allow or Not now, never shown again,
// and reachable from Mike → Files and Startup…. Downloads follow the answer:
// with access they save to the downloads folder without a dialog; without it
// they go through the save dialog. "Open Mike when you log in" starts on,
// either answer confirms it, and the menu shows and changes the login item.
//
// MIKE_E2E_DOWNLOADS_ACCESS answers for macOS, so no real privacy prompt
// appears on the test machine; a relaunch with "denied" stands for access
// turned off in System Settings. The save dialog is replaced in the main
// process by a will-download listener that picks the location, as the person
// would, whenever Mike left the save path to the dialog. MIKE_E2E_LOGIN_ITEM
// points the login item at a JSON file per profile, so no real login item is
// registered; editing that file stands for a change in System Settings.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FILE_ACCESS_ALLOW, FILE_ACCESS_HEADING, FILE_ACCESS_NOT_NOW, FILE_ACCESS_REVISIT_HEADING, OPEN_AT_LOGIN,
} from "./helpers.mjs";
import { ARTIFACTS, deadline, launchWorkspace, openAssistant, screenshot } from "./pi-workspace.mjs";
import { printVideos } from "./video.mjs";

const root = await mkdtemp(path.join(tmpdir(), "Mike file access "));
const downloadDir = path.join(root, "downloads");
const chosenDir = path.join(root, "chosen in the dialog");
const downloadLog = path.join(root, "downloads.jsonl");
const MENU_ITEM = "Files and Startup…";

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
  MIKE_E2E_LOGIN_ITEM: loginItemFile(userData),
});

const loginItemFile = (userData) => `${userData} login item.json`;
const loginItem = async (userData) => JSON.parse(await readFile(loginItemFile(userData), "utf8"));
const settingsOf = async (userData) => JSON.parse(await readFile(path.join(userData, "settings.json"), "utf8"));
const toggle = (page) => page.getByRole("checkbox", { name: OPEN_AT_LOGIN });
const revisitHeading = (page) => page.getByRole("heading", { name: FILE_ACCESS_REVISIT_HEADING, exact: true });

/** System Settings → General → Login Items, as the stub sees it. */
async function setLoginItemOutsideMike(userData, openAtLogin) {
  const state = await loginItem(userData);
  await writeFile(loginItemFile(userData), JSON.stringify({ ...state, openAtLogin }));
}

async function waitForLoginItem(userData, expected) {
  const until = Date.now() + 10_000;
  let last;
  while (Date.now() < until) {
    last = await loginItem(userData).catch(() => null);
    if (JSON.stringify(last) === JSON.stringify(expected)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.deepEqual(last, expected);
}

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
  assert.equal(await toggle(page).isChecked(), true, "open at login starts on");
  assert.equal(await loginItem(userData).catch(() => null), null, "the login item is untouched before the person answers");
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
  await waitForLoginItem(allowed, { openAtLogin: true, changes: [true] });
  assert.equal((await settingsOf(allowed)).openAtLogin.choice, true);
  await answerSaveDialogs(app);
  let entry = await download(app, "allowed.txt");
  assert.equal(entry.via, "folder", "with access a download saves to the folder without a dialog");
  assert.equal(entry.savePath, path.join(downloadDir, "allowed.txt"));
  assert.equal(await app.evaluate(() => globalThis.mikeE2eSaveDialogs ?? 0), 0);
  console.log("Allow: recorded granted and open at login, the workspace opened and the download saved without a dialog.");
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

  // The login item removed in System Settings: the menu shows what macOS
  // reports, not the recorded choice, and turning it on applies at once.
  await setLoginItemOutsideMike(allowed, false);
  await openFromMenu(app);
  await revisitHeading(page).waitFor(deadline);
  assert.equal(await toggle(page).isChecked(), false, "the menu shows the login item macOS reports");
  await toggle(page).check();
  await waitForLoginItem(allowed, { openAtLogin: true, changes: [true, true] });
  assert.equal(await toggle(page).isChecked(), true);
  await screenshot(page, "file-access-02-startup-from-menu");
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByPlaceholder("How can I help?").waitFor(deadline);
  console.log("Menu: shows the real login item and turns it back on.");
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
  await revisitHeading(page).waitFor(deadline);
  await page.getByText(/Privacy & Security, then Files and Folders/).waitFor();
  await page.getByRole("button", { name: "Check again", exact: true }).waitFor();
  await screenshot(page, "file-access-03-denied-from-menu");
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.waitForURL(workspaceUrl, deadline);
  console.log("Access turned off: the download used the save dialog, and the menu explains System Settings.");
  await app.close();

  // Someone who answered the Downloads question before the login choice was
  // added is asked once more, with Continue instead of the Downloads buttons.
  const earlier = await settingsOf(allowed);
  delete earlier.openAtLogin;
  await writeFile(path.join(allowed, "settings.json"), JSON.stringify(earlier, null, 2));
  app = await launch(allowed, "denied");
  page = await app.firstWindow();
  await page.getByRole("heading", { name: FILE_ACCESS_HEADING }).waitFor({ timeout: 120_000 });
  assert.equal(await toggle(page).isChecked(), true);
  assert.equal(await page.getByRole("button", { name: FILE_ACCESS_NOT_NOW, exact: true }).count(), 0);
  await screenshot(page, "file-access-04-asked-again-for-startup");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  page = await openAssistant(app);
  assert.equal((await settingsOf(allowed)).openAtLogin.choice, true);
  assert.equal((await settingsOf(allowed)).downloadsAccess.outcome, "denied", "the Downloads answer is kept");
  await waitForLoginItem(allowed, { openAtLogin: true, changes: [true, true, true] });
  console.log("Earlier answer: the screen asked only to confirm open at login.");
  await app.close();

  // Not now on first launch, then Allow from the menu.
  const skipped = path.join(root, "not now profile");
  app = await launch(skipped, "granted");
  page = await firstLaunchScreen(app, skipped, "file-access-05-first-launch");
  await toggle(page).uncheck();
  await page.getByRole("button", { name: FILE_ACCESS_NOT_NOW, exact: true }).click();
  page = await openAssistant(app);
  await waitForOutcome(skipped, "skipped");
  await waitForLoginItem(skipped, { openAtLogin: false, changes: [false] });
  assert.equal((await settingsOf(skipped)).openAtLogin.choice, false);
  await answerSaveDialogs(app);
  entry = await download(app, "skipped.txt");
  assert.equal(entry.via, "dialog", "without access a download goes through the save dialog");
  assert.equal(entry.state, "completed");
  assert.equal(entry.savePath, path.join(chosenDir, "skipped.txt"));
  assert.equal(await app.evaluate(() => globalThis.mikeE2eSaveDialogs), 1);
  console.log("Not now with open at login off: recorded skipped and off, and the download used the save dialog.");

  await openFromMenu(app);
  await revisitHeading(page).waitFor(deadline);
  await page.getByText("Mike asks where to save each download.", { exact: false }).waitFor();
  assert.equal(await toggle(page).isChecked(), false);
  await screenshot(page, "file-access-06-skipped-from-menu");
  await toggle(page).check();
  await waitForLoginItem(skipped, { openAtLogin: true, changes: [false, true] });
  assert.equal((await settingsOf(skipped)).openAtLogin.choice, true);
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
