// The set-up screen of the packaged workspace: shown once before the
// local workspace opens, answered with Continue, never shown again, and
// reachable from Mike → Files and Startup…. It proposes a folder for saved
// files, which "Choose folder…" changes; downloads save there without a
// dialog, and through the save dialog when Mike cannot write to it. "Open
// Mike when you log in" starts on, Continue confirms it, and the menu shows
// and changes the login item.
//
// Nothing here touches the real machine. No MIKE_DOWNLOAD_DIR is set, so the
// proposed folder is <profile>/home/Mike (MIKE_USER_DATA_DIR keeps it inside
// the test profile). MIKE_E2E_PICK_FOLDER answers "Choose folder…" in place
// of the system panel, set in the main process before each pick (empty is
// Cancel). The save dialog is replaced in the main process by a will-download
// listener that picks the location, as the person would, whenever Mike left
// the save path to the dialog. MIKE_E2E_LOGIN_ITEM points the login item at a
// JSON file per profile; editing that file stands for System Settings.
import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CHOOSE_FOLDER, FILE_ACCESS_CONTINUE, CONTINUE_LOCAL, FILE_ACCESS_HEADING, FILE_ACCESS_REVISIT_HEADING, OPEN_AT_LOGIN,
} from "./helpers.mjs";
import { ARTIFACTS, deadline, launchWorkspace, openAssistant, screenshot } from "./pi-workspace.mjs";
import { printVideos } from "./video.mjs";

const root = await mkdtemp(path.join(tmpdir(), "Mike file access "));
const chosenInDialog = path.join(root, "chosen in the save dialog");
const downloadLog = path.join(root, "downloads.jsonl");
const MENU_ITEM = "Files and Startup…";
const PROBLEM = /Mike cannot save files to this folder/;

const server = createServer((request, response) => {
  response.writeHead(200, {
    "Content-Type": "text/plain",
    "Content-Disposition": `attachment; filename="${path.basename(request.url)}"`,
  });
  response.end("Mike download fixture\n");
});

const loginItemFile = (userData) => `${userData} login item.json`;
const launch = (userData, env = {}) => launchWorkspace(userData, {
  MIKE_E2E_DOWNLOAD_LOG: downloadLog,
  MIKE_E2E_CAPTURE_EXTERNAL: path.join(root, "external.txt"),
  MIKE_E2E_LOGIN_ITEM: loginItemFile(userData),
  ...env,
});

const defaultFolder = (userData) => path.join(userData, "home", "Mike");
const loginItem = async (userData) => JSON.parse(await readFile(loginItemFile(userData), "utf8"));
const settingsOf = async (userData) => JSON.parse(await readFile(path.join(userData, "settings.json"), "utf8"));
const toggle = (page) => page.getByRole("checkbox", { name: OPEN_AT_LOGIN });
const revisitHeading = (page) => page.getByRole("heading", { name: FILE_ACCESS_REVISIT_HEADING, exact: true });
const shownFolder = (page) => page.locator("#save-folder").textContent();

async function eventually(read, expected, message) {
  const until = Date.now() + 10_000;
  let last;
  while (Date.now() < until) {
    last = await read().catch(() => undefined);
    if (JSON.stringify(last) === JSON.stringify(expected)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.deepEqual(last, expected, message);
}
const waitForSaveFolder = (userData, folder) =>
  eventually(async () => (await settingsOf(userData)).saveFolder?.path ?? null, folder, "the recorded folder");
const waitForLoginItem = (userData, expected) => eventually(() => loginItem(userData), expected, "the login item stub");

/** System Settings → General → Login Items, as the stub sees it. */
async function setLoginItemOutsideMike(userData, openAtLogin) {
  const state = await loginItem(userData);
  await writeFile(loginItemFile(userData), JSON.stringify({ ...state, openAtLogin }));
}

/** What the system folder picker will answer next; "" is Cancel. */
const nextPick = (app, folder) => app.evaluate((_electron, value) => {
  process.env.MIKE_E2E_PICK_FOLDER = value;
}, folder);

async function chooseFolder(page, app, folder) {
  await nextPick(app, folder);
  await page.getByRole("link", { name: CHOOSE_FOLDER }).click();
}

async function logEntries() {
  try {
    return (await readFile(downloadLog, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

/** Stand in for the person at the save dialog: choose `chosenInDialog`. */
function answerSaveDialogs(app) {
  return app.evaluate(({ session }, directory) => {
    session.defaultSession.on("will-download", (_event, item) => {
      if (item.getSavePath()) return;
      globalThis.mikeE2eSaveDialogs = (globalThis.mikeE2eSaveDialogs ?? 0) + 1;
      item.setSavePath(directory + item.getFilename());
    });
  }, chosenInDialog + path.sep);
}
const saveDialogs = (app) => app.evaluate(() => globalThis.mikeE2eSaveDialogs ?? 0);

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

const openFromMenu = async (app, page) => {
  await app.evaluate(({ Menu }, label) => {
    Menu.getApplicationMenu().items[0].submenu.items.find((item) => item.label === label).click();
  }, MENU_ITEM);
  await revisitHeading(page).waitFor(deadline);
};

const menuOffersScreen = (app) => app.evaluate(({ Menu }, label) =>
  Boolean(Menu.getApplicationMenu().items[0].submenu.items.find((item) => item.label === label && item.visible)), MENU_ITEM);

async function done(page) {
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.getByPlaceholder("How can I help?").waitFor(deadline);
}

async function firstLaunchScreen(app, userData, name) {
  const page = await app.firstWindow();
  await page.getByRole("heading", { name: FILE_ACCESS_HEADING }).waitFor({ timeout: 120_000 });
  assert.equal(await page.locator("#folder").textContent(), path.join(userData, "local"), "the screen shows the real data folder");
  assert.equal(await shownFolder(page), defaultFolder(userData), "the proposed folder is Mike in the (test) home folder");
  assert.equal(await page.locator("#reveal-save").isVisible(), false, "Show folder waits until the folder exists");
  assert.equal((await settingsOf(userData).catch(() => ({}))).saveFolder, undefined, "nothing is recorded before Continue");
  assert.equal(await toggle(page).isChecked(), true, "open at login starts on");
  assert.equal(await loginItem(userData).catch(() => null), null, "the login item is untouched before Continue");
  await screenshot(page, name);
  return page;
}

let app;
let page;
const unwritable = path.join(root, "becomes read-only");
try {
  await mkdir(chosenInDialog, { recursive: true });
  await mkdir(ARTIFACTS, { recursive: true });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  // First launch: Continue with the proposed folder and open at login on.
  const first = path.join(root, "first profile");
  app = await launch(first);
  page = await firstLaunchScreen(app, first, "file-access-01-first-launch");
  await page.getByRole("button", { name: FILE_ACCESS_CONTINUE, exact: true }).click();
  page = await openAssistant(app);
  await waitForSaveFolder(first, defaultFolder(first));
  await waitForLoginItem(first, { openAtLogin: true, changes: [true] });
  assert.equal((await settingsOf(first)).openAtLogin.choice, true);
  await answerSaveDialogs(app);
  let entry = await download(app, "first.txt");
  assert.equal(entry.via, "folder", "a download saves to the chosen folder without a dialog");
  assert.equal(entry.savePath, path.join(defaultFolder(first), "first.txt"));
  console.log("Continue: recorded the proposed folder and open at login, and the download landed there.");

  // From the menu: choose another folder, then cancel a second pick.
  const picked = path.join(root, "picked folder");
  await openFromMenu(app, page);
  assert.equal(await shownFolder(page), defaultFolder(first));
  assert.equal(await page.locator("#reveal-save").isVisible(), true, "Show folder once the folder exists");
  await chooseFolder(page, app, picked);
  await page.locator("#save-folder", { hasText: picked }).waitFor();
  await waitForSaveFolder(first, picked);
  await screenshot(page, "file-access-02-folder-chosen");
  await chooseFolder(page, app, "");
  await page.waitForTimeout(500);
  assert.equal(await shownFolder(page), picked, "cancelling the picker keeps the folder");
  await waitForSaveFolder(first, picked);
  await done(page);
  entry = await download(app, "second.txt");
  assert.equal(entry.via, "folder");
  assert.equal(entry.savePath, path.join(picked, "second.txt"), "the next download lands in the new folder");
  console.log("Choose folder…: the next download landed in the new folder, and Cancel kept it.");

  // The login item removed in System Settings: the menu shows what the system
  // reports, not the recorded choice, and turning it on applies at once.
  await setLoginItemOutsideMike(first, false);
  await openFromMenu(app, page);
  assert.equal(await toggle(page).isChecked(), false, "the menu shows the login item the system reports");
  await toggle(page).check();
  await waitForLoginItem(first, { openAtLogin: true, changes: [true, true] });
  assert.equal(await toggle(page).isChecked(), true);
  await screenshot(page, "file-access-03-startup-from-menu");
  await done(page);
  console.log("Menu: shows the real login item and turns it back on.");

  // A folder Mike cannot write to: the download goes through the save
  // dialog, the menu says so, and choosing another folder fixes it.
  await mkdir(unwritable, { recursive: true });
  await openFromMenu(app, page);
  await chooseFolder(page, app, unwritable);
  await waitForSaveFolder(first, unwritable);
  await done(page);
  if (process.platform === "win32") {
    // Windows ignores directory write bits. Replace the chosen folder with
    // a file to reproduce the same failed-save path without changing ACLs.
    await rm(unwritable, { recursive: true });
    await writeFile(unwritable, "folder no longer available");
  } else {
    await chmod(unwritable, 0o500);
  }
  entry = await download(app, "refused.txt");
  assert.equal(entry.via, "dialog", "an unwritable folder falls back to the save dialog");
  assert.equal(entry.savePath, path.join(chosenInDialog, "refused.txt"));
  assert.equal(await saveDialogs(app), 1);
  assert.equal((await settingsOf(first)).saveFolderProblem?.code, process.platform === "win32" ? "EEXIST" : "EACCES");
  await openFromMenu(app, page);
  await page.getByText(PROBLEM).waitFor();
  await screenshot(page, "file-access-04-folder-problem");
  const fixed = path.join(root, "fixed folder");
  await chooseFolder(page, app, fixed);
  await page.getByText(PROBLEM).waitFor({ state: "hidden" });
  await waitForSaveFolder(first, fixed);
  assert.equal((await settingsOf(first)).saveFolderProblem, undefined);
  await done(page);
  entry = await download(app, "fixed.txt");
  assert.equal(entry.via, "folder");
  assert.equal(entry.savePath, path.join(fixed, "fixed.txt"));
  assert.equal(await saveDialogs(app), 1, "no further save dialog");
  console.log("Unwritable folder: the save dialog took over, the menu showed the problem, and choosing another folder fixed it.");
  await app.close();

  app = await launch(first);
  page = await app.firstWindow();
  const input = page.getByPlaceholder("How can I help?");
  const heading = page.getByRole("heading", { name: FILE_ACCESS_HEADING });
  const failed = page.getByRole("heading", { name: "Connect to a Mike server" });
  await input.or(page.getByRole("button", { name: CONTINUE_LOCAL })).or(heading).or(failed).first().waitFor({ timeout: 120_000 });
  assert.equal(await failed.isVisible(), false, "the local workspace starts on relaunch");
  assert.equal(await heading.isVisible(), false, "the screen is not shown again after an answer");
  page = await openAssistant(app);
  assert.ok(await menuOffersScreen(app), `the Mike menu offers ${MENU_ITEM}`);
  console.log("Relaunch: the workspace opened without the screen.");
  await app.close();

  // An installation that answered the earlier Downloads question is asked
  // once more, for the folder.
  const earlier = await settingsOf(first);
  delete earlier.saveFolder;
  earlier.downloadsAccess = { outcome: "granted", decidedAt: "2026-12-04T10:00:00.000Z" };
  await writeFile(path.join(first, "settings.json"), JSON.stringify(earlier, null, 2));
  app = await launch(first);
  page = await app.firstWindow();
  await page.getByRole("heading", { name: FILE_ACCESS_HEADING }).waitFor({ timeout: 120_000 });
  assert.equal(await shownFolder(page), defaultFolder(first));
  assert.equal(await toggle(page).isChecked(), true, "the recorded login choice is shown");
  await screenshot(page, "file-access-05-asked-again-for-folder");
  await page.getByRole("button", { name: FILE_ACCESS_CONTINUE, exact: true }).click();
  page = await openAssistant(app);
  await waitForSaveFolder(first, defaultFolder(first));
  assert.equal((await settingsOf(first)).downloadsAccess, undefined, "the old Downloads answer is removed");
  await waitForLoginItem(first, { openAtLogin: true, changes: [true, true, true] });
  console.log("Earlier Downloads answer: asked once more, and the old answer was removed.");
  await app.close();

  // Second profile: a folder chosen on first launch, open at login off.
  const second = path.join(root, "second profile");
  const secondPick = path.join(root, "second profile pick");
  app = await launch(second, { MIKE_E2E_PICK_FOLDER: secondPick });
  page = await firstLaunchScreen(app, second, "file-access-06-first-launch");
  await toggle(page).uncheck();
  await page.getByRole("link", { name: CHOOSE_FOLDER }).click();
  await page.locator("#save-folder", { hasText: secondPick }).waitFor();
  await page.getByRole("button", { name: FILE_ACCESS_CONTINUE, exact: true }).click();
  page = await openAssistant(app);
  await waitForSaveFolder(second, secondPick);
  await waitForLoginItem(second, { openAtLogin: false, changes: [false] });
  assert.equal((await settingsOf(second)).openAtLogin.choice, false);
  entry = await download(app, "second-profile.txt");
  assert.equal(entry.savePath, path.join(secondPick, "second-profile.txt"));
  await openFromMenu(app, page);
  assert.equal(await shownFolder(page), secondPick);
  assert.equal(await toggle(page).isChecked(), false);
  await toggle(page).check();
  await waitForLoginItem(second, { openAtLogin: true, changes: [false, true] });
  assert.equal((await settingsOf(second)).openAtLogin.choice, true);
  await screenshot(page, "file-access-07-second-profile-from-menu");
  await done(page);
  console.log("First launch with a chosen folder and open at login off: both recorded, and the menu changes them.");
  console.log("Set-up screen passed.");
} catch (error) {
  await page?.screenshot({ path: path.join(ARTIFACTS, "file-access-failure.png"), timeout: 3000 }).catch(() => {});
  throw error;
} finally {
  try {
    await app?.close();
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await chmod(unwritable, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await printVideos();
  }
}
