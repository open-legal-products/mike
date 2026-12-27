// End-to-end proof of SELF-CONTAINED local mode: launch the app with --local
// and a FRESH userData dir, let the supervisor initdb + boot the whole stack
// (postgres, gotrue, postgrest, gateway, backend, frontend — no Docker, no
// network beyond loopback), then drive the real product over CDP: sign up and
// onboard, create a project, upload a document into the library, download it
// back, and wait for the background job to extract its text — which
// round-trips the filesystem storage driver, the blob-token signed-URL route,
// AND the isolated parser child.
//
// The extraction step reads document_version_texts straight from the local
// postgres because no HTTP route exposes it: the versions endpoint's
// page_count / textless_page_count are measured in-process at upload and stay
// correct even when every background extraction fails. That is how the bug
// #799 fixed went unnoticed: the parser child's env allowlist dropped
// ELECTRON_RUN_AS_NODE, so in the packaged app the child relaunched Mike
// instead of parsing, and this suite stayed green because it only checked the
// stored bytes.
//
// Two launch modes:
//   node e2e/local.e2e.mjs                  # packaged Mike.app (dist:local)
//   MIKE_E2E_DEV=1 node e2e/local.e2e.mjs   # electron . (repo dev mode)
//
// A fresh userData per run is the point: it exercises the first-run path a
// downloader hits (initdb → roles → gotrue migrations → schema.sql → ledger
// baseline) every single time. The run then QUITS and relaunches on the same
// userData — the returning-user path (warm postgres, ledger already
// complete, session cookie and data persisted) that a fresh-only suite
// never touches. Schema upgrades from older baselines are covered by
// src/local/upgrade.test.js against the same runner.

import { chromium } from "playwright-core";
import pg from "pg";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FILE_ACCESS_CONTINUE,
  FILE_ACCESS_HEADING,
  LAUNCH_ARGS,
  OPEN_AT_LOGIN,
  completeOnboardingIfRequired,
  dismissFirstRunOverlay,
  packagedAppBinary,
  signUpThroughUi,
} from "./helpers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.join(here, "..");
const DEV = process.env.MIKE_E2E_DEV === "1";
const APP_BINARY = DEV
  ? path.join(DESKTOP, "node_modules", ".bin", "electron")
  : packagedAppBinary(DESKTOP);
const FRONTEND_URL = "http://localhost:42815";
const ARTIFACTS = path.join(here, "artifacts");
const DOWNLOAD_DIR = path.join(ARTIFACTS, "local-downloads");
const CAPTURE_FILE = path.join(ARTIFACTS, "local-external-urls.txt");
const USER_DATA_DIR = path.join(ARTIFACTS, "local-userdata");
const DOWNLOAD_LOG = path.join(ARTIFACTS, "local-download-log.jsonl");
const LOGIN_ITEM = path.join(ARTIFACTS, "local-login-item.json");
const PDF_FIXTURE = path.join(here, "..", "..", "e2e", "fixtures", "test.pdf");
const CDP_PORT = 9224;
// desktop/src/local/config.js PORTS.postgres; secrets.json holds its password.
const LOCAL_PG_PORT = 42810;
const EXTRACTION_TIMEOUT_MS = 120_000;
const RUN_ID = Date.now().toString(36);
const EMAIL = `local-e2e-${RUN_ID}@example.com`;
const PASSWORD = `E2e!${RUN_ID}aA1`;
const PROJECT_NAME = `Local E2E ${RUN_ID}`;
const DOC_BASE = `local-doc-${RUN_ID}`;
const DOC_NAME = `${DOC_BASE}.pdf`;

// Fresh first-run every time.
rmSync(USER_DATA_DIR, { recursive: true, force: true });
rmSync(DOWNLOAD_LOG, { force: true });
rmSync(LOGIN_ITEM, { force: true });
mkdirSync(ARTIFACTS, { recursive: true });
mkdirSync(DOWNLOAD_DIR, { recursive: true });

const fail = (msg) => {
  console.error(`FAIL: ${msg}`);
  process.exitCode = 1;
};
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const readDownloadLog = () => {
  try {
    return readFileSync(DOWNLOAD_LOG, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

async function waitForCdp(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error("CDP endpoint never came up — did the app launch?");
}

// One row for the uploaded document's active version: its text row (written
// only by the extraction job) and the latest extraction job, for diagnostics.
const EXTRACTION_SQL = `
  select d.id as document_id, v.id as version_id, v.page_count,
         t.status, t.textless_page_count, t.error_code, left(t.text_content, 200) as text_head,
         j.status as job_status, j.attempts as job_attempts, j.last_error as job_error
  from public.documents d
  join public.document_versions v on v.id = d.current_version_id
  left join public.document_version_texts t
    on t.version_id = v.id and t.source_revision = v.text_revision and t.extractor_version = 1
  left join lateral (
    select status, attempts, last_error from public.db_jobs
    where kind = 'document.extract_text' and payload->>'versionId' = v.id::text
    order by created_at desc limit 1
  ) j on true
  where v.filename = $1
  order by d.created_at desc limit 1`;

const describeExtraction = (row) =>
  row
    ? `text status=${row.status ?? "none"}, error_code=${row.error_code ?? "none"}, ` +
      `job=${row.job_status ?? "none"} after ${row.job_attempts ?? 0} attempt(s), last_error=${row.job_error ?? "none"}`
    : "no document row with that filename";

async function waitForExtraction(filename) {
  const { dbPassword } = JSON.parse(
    readFileSync(path.join(USER_DATA_DIR, "local", "secrets.json"), "utf8"),
  );
  const client = new pg.Client({
    host: "127.0.0.1",
    port: LOCAL_PG_PORT,
    user: "postgres",
    password: dbPassword,
    database: "postgres",
  });
  await client.connect();
  try {
    const deadline = Date.now() + EXTRACTION_TIMEOUT_MS;
    let last = null;
    while (Date.now() < deadline) {
      last = (await client.query(EXTRACTION_SQL, [filename])).rows[0] ?? null;
      if (last?.status === "ready") return { ok: true, last };
      // The job gave up for good: waiting longer cannot change the outcome.
      if (last?.job_status === "failed") break;
      await sleep(2_000);
    }
    return { ok: false, last };
  } finally {
    await client.end();
  }
}

const shot = async (page, name) => {
  await page.screenshot({ path: path.join(ARTIFACTS, `${name}.png`) });
  console.log(`  📸 ${name}`);
};

const args = [
  ...(DEV ? ["."] : []),
  `--remote-debugging-port=${CDP_PORT}`,
  "--local",
  ...LAUNCH_ARGS,
];
const launchApp = () =>
  spawn(APP_BINARY, args, {
    stdio: "ignore",
    detached: false,
    cwd: DESKTOP,
    env: {
      ...process.env,
      MIKE_DOWNLOAD_DIR: DOWNLOAD_DIR,
      // The login item stub: never the real one on the test machine.
      MIKE_E2E_LOGIN_ITEM: LOGIN_ITEM,
      MIKE_E2E_CAPTURE_EXTERNAL: CAPTURE_FILE,
      MIKE_E2E_DOWNLOAD_LOG: DOWNLOAD_LOG,
      MIKE_USER_DATA_DIR: USER_DATA_DIR,
    },
  });
const connectApp = async () => {
  await waitForCdp();
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  const context = browser.contexts()[0];
  const page = context.pages().find((p) => !p.url().startsWith("devtools"));
  if (!page) throw new Error("no app page found over CDP");
  return { browser, page };
};
// SIGTERM is what ⌘Q becomes for the process: Electron routes it through
// app.quit() → before-quit → supervisor.stopLocalStack (postgres fast
// shutdown). Wait for the real exit so the next launch finds a clean
// cluster and free ports, not a stale postmaster.pid.
const quitApp = async (proc) => {
  proc.kill("SIGTERM");
  await new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once("exit", resolve);
    setTimeout(resolve, 30_000);
  });
  if (proc.exitCode === null && proc.signalCode === null) {
    proc.kill("SIGKILL");
    throw new Error("app did not exit within 30s of SIGTERM");
  }
};

let app = launchApp();

try {
  let { browser, page } = await connectApp();

  // 1. First-run boot: the set-up screen opens first and the stack boots
  //    behind it. It proposes MIKE_DOWNLOAD_DIR as the folder for saved
  //    files; Continue records it and goes on to the local-boot progress page
  //    while the supervisor initdbs and starts six services, then lands on
  //    the LOCAL frontend's /login. Generous timeout — this is a cold initdb.
  await page.getByRole("heading", { name: FILE_ACCESS_HEADING }).waitFor({ timeout: 60_000 });
  await shot(page, "local-00-file-access");
  assert(await page.getByRole("checkbox", { name: OPEN_AT_LOGIN }).isChecked(), "open at login starts on");
  assert((await page.locator("#save-folder").textContent()) === DOWNLOAD_DIR, "the screen proposes MIKE_DOWNLOAD_DIR");
  await page.getByRole("button", { name: FILE_ACCESS_CONTINUE, exact: true }).click();
  await page.waitForURL((url) => url.href.startsWith(FRONTEND_URL), {
    timeout: 180_000,
  });
  await page.waitForURL(/\/login/, { timeout: 30_000 });
  const { saveFolder, openAtLogin } = JSON.parse(readFileSync(path.join(USER_DATA_DIR, "settings.json"), "utf8"));
  assert(saveFolder?.path === DOWNLOAD_DIR, `expected the save folder ${DOWNLOAD_DIR}, got ${JSON.stringify(saveFolder)}`);
  assert(openAtLogin?.choice === true, `expected open at login confirmed, got ${JSON.stringify(openAtLogin)}`);
  const loginItem = JSON.parse(readFileSync(LOGIN_ITEM, "utf8"));
  assert(loginItem.openAtLogin === true && loginItem.changes.length === 1, `expected one login item change to on, got ${JSON.stringify(loginItem)}`);
  console.log("✓ local stack booted from scratch behind the set-up screen; app routed to /login");
  await shot(page, "local-01-login");

  // 2. Sign up — GoTrue autoconfirms, entirely offline. Because it
  //    autoconfirms, signUp returns a session and the page pushes to
  //    /onboarding/profile rather than /signup/check-email, so the wizard is
  //    part of the offline path too (the profile writes go to local postgres
  //    through the local backend — still no network).
  await signUpThroughUi(page, { email: EMAIL, password: PASSWORD });
  await page.waitForURL((url) => !/\/(login|signup)/.test(url.href), {
    timeout: 30_000,
  });
  await completeOnboardingIfRequired(page, {
    name: "Local E2E",
    organisation: "Mike Local CI",
  });
  await page
    .getByRole("button", { name: "Assistant", exact: true })
    .first()
    .waitFor({ timeout: 20_000 });
  console.log(`✓ signed up + onboarded + auto-signed-in as ${EMAIL} (no network)`);
  await shot(page, "local-02-signed-in");

  // 2b. Dismiss any first-run overlay (welcome / API-key modal).
  await dismissFirstRunOverlay(page);

  // 3. Create a project through the real wizard.
  await page.goto(`${FRONTEND_URL}/projects`);
  const createBtn = page.getByRole("button", { name: "New project", exact: true });
  await createBtn.waitFor({ timeout: 15_000 });
  await createBtn.click();
  await page.getByPlaceholder("Add project name").fill(PROJECT_NAME);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("dialog", { name: "Access", exact: true }).waitFor();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("dialog", { name: "Add Documents", exact: true })
    .getByRole("button", { name: "Create project", exact: true })
    .click({ timeout: 15_000 });
  await page.getByText(PROJECT_NAME, { exact: false }).first().waitFor({ timeout: 20_000 });
  console.log(`✓ project "${PROJECT_NAME}" created (data in local postgres)`);
  await shot(page, "local-03-project");

  // 4. Upload a PDF to the library → exercises the fs storage driver's write
  //    path (multipart to backend → STORAGE_FS_ROOT under userData).
  await page.goto(`${FRONTEND_URL}/library`);
  const addBtn = page.getByRole("button", { name: "Upload", exact: true }).first();
  await addBtn.waitFor({ timeout: 15_000 });
  const chooserPromise = page.waitForEvent("filechooser", { timeout: 10_000 });
  await addBtn.click();
  await page.getByRole("menuitem", { name: "Upload Documents", exact: true }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({
    name: DOC_NAME,
    mimeType: "application/pdf",
    buffer: readFileSync(PDF_FIXTURE),
  });
  await page.getByText(DOC_BASE, { exact: false }).first().waitFor({ timeout: 30_000 });

  // The table row renders before the backend finishes persisting, so poll —
  // the bytes land under STORAGE_FS_ROOT shortly after.
  const storageRoot = path.join(USER_DATA_DIR, "local", "storage");
  const walk = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)],
    );
  const storageDeadline = Date.now() + 30_000;
  let stored = [];
  while (Date.now() < storageDeadline) {
    stored = existsSync(storageRoot) ? walk(storageRoot).filter((file) => !file.startsWith(path.join(storageRoot, "mike-workflows") + path.sep)) : [];
    if (stored.length > 0) break;
    await sleep(1_000);
  }
  assert(stored.length > 0, "upload produced no file under the fs storage root");
  console.log(`✓ upload landed as plain files under userData/local/storage (${stored.length} object[s])`);

  // 5. Row menu → Download: the backend mints a blob-token signed URL
  //    (getSignedUrl, fs driver), the browser follows it with no auth
  //    header, the shell's will-download handler saves it. Waits out
  //    ingestion like flows.e2e.mjs does.
  const rowFor = () =>
    page
      .locator("div")
      .filter({ hasText: DOC_BASE })
      .filter({ has: page.getByRole("button", { name: "Open row actions" }) })
      .last();
  let menuBtn = null;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const candidate = rowFor().getByRole("button", { name: "Open row actions" }).first();
    if (await candidate.isVisible().catch(() => false)) {
      menuBtn = candidate;
      break;
    }
    await sleep(6_000);
    await page.reload().catch(() => {});
    await page.getByText(DOC_BASE, { exact: false }).first().waitFor({ timeout: 15_000 }).catch(() => {});
  }
  assert(menuBtn, "document never finished processing (row menu never appeared)");

  const before = readDownloadLog().length;
  await menuBtn.click();
  await page
    .getByRole("menuitem", { name: "Download", exact: true })
    .first()
    .click({ timeout: 10_000 });
  let entry = null;
  const dlDeadline = Date.now() + 20_000;
  while (Date.now() < dlDeadline && !entry) {
    entry = readDownloadLog().slice(before).find((e) => e.state === "completed");
    if (!entry) await sleep(400);
  }
  assert(entry, "download never completed via the shell handler");
  assert(entry.via === "folder", `a download saves to the chosen folder without a dialog, got via=${entry.via}`);
  assert(path.dirname(entry.savePath) === DOWNLOAD_DIR, `expected the download in ${DOWNLOAD_DIR}, got ${entry.savePath}`);
  assert(
    entry.url.includes("/download/signed/"),
    `expected a blob-token signed URL, got: ${entry.url}`,
  );
  console.log(`✓ downloaded back via blob-token URL: ${path.basename(entry.savePath)}`);
  await shot(page, "local-04-download");

  // 5b. Text extraction: the upload queued a document.extract_text job, which
  //     the backend runs in an isolated parser child (backend/src/lib/
  //     extraction/isolated.ts). Only that child writes document_version_texts
  //     (publish_document_text sets status 'ready' + textless_page_count), so a
  //     ready row proves the child started in Node mode and parsed the PDF.
  //     Generous budget: the first extraction cold-starts the parser.
  const extraction = await waitForExtraction(DOC_NAME);
  await shot(page, "local-04b-extracted");
  assert(
    extraction.ok,
    `text extraction never completed for document ${extraction.last?.document_id ?? "(not found)"} ` +
      `(last seen: ${describeExtraction(extraction.last)}): in the packaged app this usually means ` +
      "the isolated parser child did not start in Node mode (see #799)",
  );
  const { last: extracted } = extraction;
  assert(extracted.textless_page_count === 0,
    `test.pdf has a text layer on every page, got textless_page_count=${extracted.textless_page_count}`);
  assert(extracted.page_count >= 1, `expected page_count >= 1, got ${extracted.page_count}`);
  assert(/Test PDF Document/.test(extracted.text_head ?? ""),
    `extracted text does not contain the fixture's heading: ${JSON.stringify(extracted.text_head)}`);
  console.log(`✓ background extraction produced text in the parser child (document ${extracted.document_id}, ${extracted.page_count} page[s], 0 textless)`);

  // 6. Guest mode: from a signed-out /login, "Continue as guest" must land
  //    in the product with zero typing. Run it twice — the first click hits
  //    the signUp fallback (the guest account doesn't exist yet), the second
  //    proves signInWithPassword against the account the first one created.
  //
  //    Both clicks push to /onboarding/profile (the guest handler in
  //    frontend/src/app/login/page.tsx sends every guest to the same place a
  //    password login goes), and OnboardingGate then decides: round one is a
  //    brand-new account, so it stays on the wizard and we walk it; round two
  //    is the SAME account coming back with onboarding already complete, so
  //    the gate bounces it straight to /assistant and the helper is a no-op.
  //    That asymmetry is the interesting half of the guest story, which is why
  //    the same helper runs in both rounds instead of only the first.
  for (const round of ["first click (creates the guest account)", "second click (signs into it)"]) {
    // Auth now lives in httpOnly cookies; clearing localStorage does not log out.
    await page.evaluate(async () => {
      const response = await fetch("/api/auth/logout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: "local" }),
      });
      if (!response.ok) throw new Error("Local logout failed");
    });
    await page.goto(`${FRONTEND_URL}/login`);
    const guestBtn = page.getByRole("button", { name: "Continue on this Mac" });
    await guestBtn.waitFor({ timeout: 15_000 });
    await guestBtn.click();
    await page.waitForURL((url) => !/\/(login|signup)/.test(url.href), {
      timeout: 30_000,
    });
    await completeOnboardingIfRequired(page, {
      name: "Local Guest",
      organisation: "Mike Local CI",
    });
    await page
      .getByRole("button", { name: "Assistant", exact: true })
      .first()
      .waitFor({ timeout: 20_000 });
    console.log(`✓ guest mode, ${round}: /login → signed-in product`);
  }
  await shot(page, "local-05-guest");

  // 7. Returning user: quit for real, relaunch on the SAME userData. This is
  //    the path every launch after the first takes, and the one a fresh-only
  //    run can never see: the supervisor finds an initialised cluster and a
  //    complete ledger (must replay nothing), the guest's httpOnly session
  //    cookie is still in the profile (must land in the product, not on
  //    /login), and what was written before the quit is still there
  //    (postgres + fs storage survived a clean stop). The session that
  //    survives is the GUEST's — the signup account's project and document
  //    are rightly invisible to it — so the guest leaves its own project
  //    behind first, and the signup account's upload is checked on disk.
  const GUEST_PROJECT = `${PROJECT_NAME} (guest)`;
  await page.goto(`${FRONTEND_URL}/projects`);
  await page.getByRole("button", { name: "New project", exact: true }).click({ timeout: 15_000 });
  await page.getByPlaceholder("Add project name").fill(GUEST_PROJECT);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("dialog", { name: "Access", exact: true }).waitFor();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("dialog", { name: "Add Documents", exact: true })
    .getByRole("button", { name: "Create project", exact: true })
    .click({ timeout: 15_000 });
  await page.getByText(GUEST_PROJECT, { exact: false }).first().waitFor({ timeout: 20_000 });
  await browser.close();
  await quitApp(app);
  const pgLog = readFileSync(path.join(USER_DATA_DIR, "local", "logs", "postgres.log"), "utf8");
  assert(/database system is shut down/.test(pgLog), "quit must stop postgres cleanly");
  const relaunchedAt = Date.now();
  app = launchApp();
  ({ browser, page } = await connectApp());
  await page.waitForURL((url) => url.href.startsWith(FRONTEND_URL), { timeout: 120_000 });
  const warmBootMs = Date.now() - relaunchedAt;
  await page
    .getByRole("button", { name: "Assistant", exact: true })
    .first()
    .waitFor({ timeout: 30_000 });
  assert(!/\/(login|signup|onboarding)/.test(page.url()),
    `returning user must land in the product, got ${page.url()}`);
  await page.goto(`${FRONTEND_URL}/projects`);
  await page.getByText(GUEST_PROJECT, { exact: false }).first().waitFor({ timeout: 20_000 });
  assert(walk(storageRoot).some((file) => !file.startsWith(path.join(storageRoot, "mike-workflows") + path.sep)),
    "the first run's upload must still be on disk after quit + relaunch");
  const relaunchLog = readFileSync(path.join(USER_DATA_DIR, "local", "logs", "postgres.log"), "utf8").slice(pgLog.length);
  assert(!/(FATAL|PANIC|database system was not properly shut down)/.test(relaunchLog),
    "warm boot must not pay crash recovery or fail");
  console.log(`✓ returning user: relaunch on the same workspace → product in ${(warmBootMs / 1000).toFixed(1)}s, guest project + first run's upload still there`);
  await shot(page, "local-06-returning");

  writeFileSync(
    path.join(ARTIFACTS, "local-summary.json"),
    JSON.stringify(
      { ok: process.exitCode !== 1, EMAIL, PROJECT_NAME, download: entry, warmBootMs },
      null,
      2,
    ),
  );
  await browser.close();
  console.log(process.exitCode === 1 ? "LOCAL E2E FAILED" : "LOCAL E2E PASSED");
} catch (err) {
  fail(err.message);
  try {
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
    const page = browser.contexts()[0]?.pages()[0];
    if (page) await shot(page, "local-99-failure");
    await browser.close();
  } catch { /* app already gone */ }
} finally {
  app.kill();
  // Give the supervisor's before-quit shutdown a moment (clean pg stop).
  await sleep(4_000);
}
