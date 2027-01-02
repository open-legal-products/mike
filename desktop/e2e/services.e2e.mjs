// The app with its three local services, started for real: Postgres, the
// backend and the web server. It opens on Home with nobody asked to sign in,
// carries no sharing and no organizations, and comes back as it was after a
// quit. Needs `npm run local:fetch` and `npm run local:build`; no account,
// model or network.
//
// Runs the app from source by default. MIKE_E2E_BINARY runs the packaged app
// at that path, and MIKE_E2E_PACKAGED=1 the one `npm run dist:local` built.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";
import { LAUNCH_ARGS, packagedAppBinary } from "./helpers.mjs";

const desktopDir = path.join(import.meta.dirname, "..");
const require = createRequire(import.meta.url);
const ORIGIN = "http://localhost:42815";

const root = await mkdtemp(path.join(tmpdir(), "Mike services "));
const profile = path.join(root, "profile");
const mikeFolder = path.join(root, "home", "Mike");
let app;

const packaged = process.env.MIKE_E2E_BINARY || (process.env.MIKE_E2E_PACKAGED === "1" ? packagedAppBinary(desktopDir) : null);
const launch = async () => electron.launch({
  executablePath: packaged ?? require("electron"),
  args: [
    ...(packaged ? [] : [desktopDir]),
    // Chromium refuses to run sandboxed as root, and without a user
    // namespace, which CI containers lack.
    ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    ...LAUNCH_ARGS,
  ],
  env: { ...process.env, MIKE_USER_DATA_DIR: profile, MIKE_FOLDER_DIR: mikeFolder, MIKE_SERVER_URL: "" },
  timeout: 60_000,
});

const until = async (what, probe, ms = 120_000) => {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await probe();
      if (last) return last;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${what} did not happen in ${ms} ms (last: ${last instanceof Error ? last.message : JSON.stringify(last)})`);
};

// The first page of the web app, once the services are up and it has settled.
const workspace = () => until("the workspace opening", () => {
  const page = app.windows().find((candidate) => candidate.url().startsWith(`${ORIGIN}/`));
  return page && new URL(page.url()).pathname === "/assistant" ? page : null;
});

// What the backend answers a request the page makes for itself.
const status = (page, target, init) => page.evaluate(async ([url, options]) => {
  const response = await fetch(url, { credentials: "include", ...options });
  return response.status;
}, [target, init]);

try {
  // 1. First start: a new database, a new account, and Home.
  app = await launch();
  let page = await workspace();
  assert.equal(await status(page, "/api/auth/session"), 200, "the window is signed in without anyone being asked");
  const profileAnswer = await page.evaluate(async () => (await fetch("/api/user/profile", { credentials: "include" })).json());
  assert.equal(typeof profileAnswer, "object");

  // 2. No sharing and no organizations: the backend has no such routes here.
  for (const target of ["/api/orgs", "/api/orgs/00000000-0000-4000-8000-000000000000/members", "/api/user/invitations",
    "/api/projects/00000000-0000-4000-8000-000000000000/people", "/api/chat/00000000-0000-4000-8000-000000000000/access"]) {
    assert.equal(await status(page, target), 404, `${target} is not served`);
  }
  assert.equal(await status(page, "/api/projects?workspace=00000000-0000-4000-8000-000000000000"), 404);
  assert.equal(await status(page, "/api/projects?workspace=personal"), 200);
  const created = await page.evaluate(async () => {
    const response = await fetch("/api/projects", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Lease review" }),
    });
    return { status: response.status, body: await response.json() };
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const projectId = created.body.id;
  assert.equal(await status(page, `/api/projects/${projectId}/people`), 404, "a real project has no people list either");
  assert.equal(await status(page, `/api/projects/${projectId}/access`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "someone@example.com", role: "viewer" }),
  }), 404, "and cannot be shared");

  // The Mike folder was made without asking, the project has a folder in
  // it, and the page can ask for a document to be shown but is given no path
  // to anything.
  // (The shell makes Projects and Exports; the backend makes the Library on
  // its first look, once it knows that nothing is recorded in one.)
  await until("the Mike folder's three parts", async () =>
    (await readdir(mikeFolder)).sort().join() === "Exports,Library,Projects", 15_000);
  await until("the project's folder", async () =>
    (await readdir(path.join(mikeFolder, "Projects"))).includes("Lease review"), 15_000);
  const bridge = await page.evaluate(() => Object.fromEntries(
    Object.entries(window.mikeDesktop.files).map(([name, value]) => [name, typeof value]),
  ));
  assert.deepEqual(bridge, {
    show: "function", trash: "function", trashFolder: "function", trashProjectFolder: "function",
    open: "function", chooseFolder: "function", pathFor: "function",
  });
  assert.equal(await page.evaluate(() => window.mikeDesktop.files.show("00000000-0000-4000-8000-000000000000")), false);
  assert.equal(await page.evaluate(() => window.mikeDesktop.files.trash("../../etc/passwd")), false);
  assert.equal(await page.evaluate(() => window.mikeDesktop.files.trashFolder("project", "../../etc")), false);
  assert.equal(await page.evaluate(() => window.mikeDesktop.files.trashFolder("anything", "00000000-0000-4000-8000-000000000000")), false);

  // A page can point the backend only at a folder the person chose in the
  // system's folder picker: any other path is answered as not there.
  const ownFolder = path.join(root, "Lease papers");
  await mkdir(ownFolder);
  const asked = (folder) => page.evaluate(async (at) => {
    const response = await fetch("/api/local-files/folder", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: at }),
    });
    return response.json();
  }, folder);
  assert.deepEqual(await asked(ownFolder), { ok: false, refusal: { reason: "not_found" } });
  await app.evaluate(({ dialog }, folder) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
  }, ownFolder);
  assert.equal(await page.evaluate(() => window.mikeDesktop.files.chooseFolder()), ownFolder);
  const chosen = await asked(ownFolder);
  assert.equal(chosen.ok, true, JSON.stringify(chosen));
  assert.equal(chosen.name, "Lease papers");
  assert.deepEqual(await asked(root), { ok: false, refusal: { reason: "not_found" } }, "its parent was not chosen");

  // 3. A page that heads for a sign-in page is signed in again and carries on.
  await page.evaluate(() => { window.location.href = "/login?next=%2Fprojects"; });
  // Where it carries on to is the app's business: setup is not finished in
  // this run, so Projects hands over to it.
  await until("leaving the sign-in page", () => {
    const { pathname } = new URL(page.url());
    if (pathname === "/projects" || pathname.startsWith("/onboarding")) return true;
    throw new Error(`the page is at ${page.url()}`);
  }, 30_000);
  // Asked until the page has stopped moving between its own pages.
  await until("being signed in again", async () => (await status(page, "/api/auth/session")) === 200, 30_000);

  // 4. Only three services ran, and their logs say so.
  const logs = (await readdir(path.join(profile, "local", "logs"))).sort();
  assert.deepEqual(logs, ["backend.log", "frontend.log", "postgres.log"]);

  // 5. Quit and reopen: the same work, still without a question.
  await app.close();
  app = await launch();
  page = await until("the workspace reopening", () =>
    app.windows().find((candidate) => candidate.url().startsWith(`${ORIGIN}/`)));
  await until("the reopened page settling", async () => (await status(page, "/api/auth/session")) === 200);
  const projects = await page.evaluate(async () => (await fetch("/api/projects", { credentials: "include" })).json());
  assert.deepEqual(projects.map((project) => project.name), ["Lease review"]);
  await app.close();
  app = null;
  const postgresLog = await readFile(path.join(profile, "local", "logs", "postgres.log"), "utf8");
  assert.equal(postgresLog.match(/database system is shut down/g)?.length, 2, "Postgres was stopped cleanly on both quits");
  assert.doesNotMatch(postgresLog, /was not properly shut down|was interrupted/);

  console.log("Desktop services: started, signed in on their own, refused sharing and organizations, and reopened with the same work.");
} finally {
  await app?.close().catch(() => {});
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
