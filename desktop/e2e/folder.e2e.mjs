// The Mike folder, end to end, without a window: the three local services
// are started the way the app starts them, and the test plays the person —
// dropping, editing, renaming and deleting files in Finder — and the app,
// through the same requests its pages make.
//
//   npm run build --prefix ../backend     (once; the services run the build)
//   node e2e/folder.e2e.mjs
//
// It needs the bundled Postgres (scripts/fetch-local-stack.sh) and a built
// frontend, as `npm run e2e:services` does. Nothing here needs Electron, so
// the same file runs on macOS, Windows and Linux.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const supervisor = require("../src/local/supervisor.js");
const { FRONTEND_URL, PORTS, dataPaths } = require("../src/local/config.js");
const here = path.dirname(fileURLToPath(import.meta.url));
const { loadOrCreateSecrets } = require("../src/local/secrets.js");
const { signInLocally } = require("../src/local/account.js");
const { ensureMikeFolder } = require("../src/local/mike-folder.js");

const base = fs.mkdtempSync(path.join(process.env.MIKE_E2E_TMP || os.tmpdir(), "mike-folder-e2e-"));
const userData = path.join(base, "data");
const mike = path.join(base, "home", "Mike");
fs.mkdirSync(userData, { recursive: true });
const app = { isPackaged: false, getPath: () => userData };
const shellToken = "t".repeat(64);

// A change on disk must show in the app within this long while it is open.
const SHOWN_WITHIN_MS = 5_000;

// ---- a session, as the window's would be -----------------------------------

let cookie = "";
async function request(url, init = {}) {
  const response = await fetch(url, {
    ...init,
    headers: { ...(init.headers ?? {}), ...(cookie ? { cookie } : {}) },
  });
  const set = response.headers.getSetCookie?.() ?? [];
  if (set.length) cookie = set.map((entry) => entry.split(";")[0]).join("; ");
  return response;
}
async function api(method, pathname, body, headers = {}) {
  const response = await request(`${FRONTEND_URL}/api${pathname}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...(method === "GET" ? {} : { origin: FRONTEND_URL }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  return { status: response.status, body: json, text };
}

async function start() {
  await supervisor.startLocalStack(app, () => {}, { mikeFolder: ensureMikeFolder(mike), shellToken });
  const secrets = loadOrCreateSecrets(dataPaths(app).secretsFile);
  cookie = "";
  await signInLocally(request, {
    origin: FRONTEND_URL,
    email: secrets.accountEmail,
    password: secrets.accountPassword,
  });
}

// ---- what the app shows ------------------------------------------------------

/** Every document in the library, by name, folders followed. */
/** As the folder picker does: the app tells the backend which folder the person chose. */
function picked(folder) {
  assert.equal(supervisor.noteChosenFolder(folder), true, "the backend can be told of a chosen folder");
  return folder;
}

async function library() {
  const documents = [];
  const folders = [];
  const visit = async (parent, trail) => {
    const query = parent ? `?parent_folder_id=${parent}` : "";
    const { status, body } = await api("GET", `/library/file${query}`);
    assert.equal(status, 200, `library list answered ${status}`);
    for (const document of body.documents ?? []) {
      documents.push({ ...document, where: [...trail, document.filename].join("/") });
    }
    for (const folder of body.folders ?? []) {
      folders.push({ ...folder, where: [...trail, folder.name].join("/") });
      await visit(folder.id, [...trail, folder.name]);
    }
  };
  await visit(null, []);
  return { documents, folders, names: documents.map((document) => document.where).sort() };
}

async function projectDocuments(projectId) {
  const { status, body } = await api("GET", `/projects/${projectId}/documents`);
  assert.equal(status, 200, `project documents answered ${status}`);
  return (Array.isArray(body) ? body : (body.documents ?? [])).map((document) => document.filename).sort();
}

/** Wait until `read` gives something `done` accepts; say how long it took. */
async function shown(what, read, done, within = SHOWN_WITHIN_MS) {
  const started = Date.now();
  let last;
  for (;;) {
    last = await read();
    // Timed after the read: one that answers late has not kept the promise.
    const took = Date.now() - started;
    if (took <= within && done(last)) {
      console.log(`  ${what}: ${took} ms`);
      return last;
    }
    if (took > within) {
      assert.fail(`${what} did not happen within ${within} ms; last seen ${JSON.stringify(last?.names ?? last)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

// ---- files -------------------------------------------------------------------

/** A small PDF that really says `text`, so that reading it finds the words. */
function pdf(text) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    null,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const stream = `BT /F1 18 Tf 72 720 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET`;
  objects[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let out = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((object, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
/** Add a file the way the Add button does: an upload session, start to finish. */
async function addInMike(file, destination) {
  const bytes = fs.readFileSync(file);
  const session = await api("POST", "/upload-sessions", {
    purpose: "document_create",
    destination,
    files: [{ client_id: "one", filename: path.basename(file), size_bytes: bytes.length }],
  });
  assert.equal(session.status, 201, session.text);
  const target = session.body.files[0];
  const put = await fetch(target.upload.url, {
    method: target.upload.method,
    headers: target.upload.headers,
    body: bytes,
  });
  assert.ok(put.ok, `upload answered ${put.status}`);
  const sessionId = session.body.session.id;
  const done = await api("POST", `/upload-sessions/${sessionId}/files/${target.id}/complete`, { failed: false });
  assert.ok(done.status < 300, done.text);
  await shown(
    "added",
    () => api("GET", `/upload-sessions/${sessionId}`),
    (polled) => {
      const status = polled.body?.files?.[0]?.status;
      if (status === "failed" || status === "rejected") assert.fail(`upload ${status}: ${polled.text}`);
      return status === "completed";
    },
    30_000,
  );
}

// ---- the assistant, without a model ------------------------------------------

/** Runs e2e/propose-edit.cjs with the environment the backend has. */
function assistant(...args) {
  const secrets = loadOrCreateSecrets(dataPaths(app).secretsFile);
  const result = spawnSync(process.execPath, [path.join(here, "propose-edit.cjs"), ...args], {
    cwd: path.join(here, "..", "..", "backend"),
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_ENV: "development",
      DB_DRIVER: "postgres",
      MIKE_DATABASE_URL: `postgres://mike_app:${encodeURIComponent(secrets.dbAppPassword)}@127.0.0.1:${PORTS.postgres}/postgres`,
      STORAGE_DRIVER: "fs",
      STORAGE_FS_ROOT: dataPaths(app).storage,
      MIKE_LOCAL_FILES: "1",
      MIKE_FOLDER: mike,
      MIKE_DESKTOP_BACKEND: "1",
      DOWNLOAD_SIGNING_SECRET: secrets.downloadSigningSecret,
      BACKEND_PUBLIC_URL: FRONTEND_URL,
      API_PUBLIC_URL: `${FRONTEND_URL}/api`,
      SENTRY_DISABLED: "true",
    },
  });
  assert.equal(result.status, 0, `propose-edit ${args[0]} failed:\n${result.stderr}`);
  const line = result.stdout.trim().split("\n").pop();
  return line ? JSON.parse(line) : null;
}

/** Word's XML with its tracked deletions taken out, however they are nested. */
function withoutDeletions(xml) {
  let kept = xml;
  for (;;) {
    const next = kept.replace(/<w:del\b[\s\S]*?<\/w:del>/g, "");
    if (next === kept) return kept;
    kept = next;
  }
}

/** The words of a Word document, tracked deletions left out. */
function wordsOf(file) {
  const JSZip = require(require.resolve("jszip", { paths: [path.join(here, "..", "..", "backend")] }));
  return JSZip.loadAsync(fs.readFileSync(file))
    .then((zip) => zip.file("word/document.xml").async("string"))
    .then((xml) => ({
      text: withoutDeletions(xml)
        .split("</w:p>")
        .map((paragraph) =>
          [...paragraph.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map((run) => run[1]).join(""),
        )
        .join("\n")
        .trim(),
      tracked: /<w:(ins|del)\b/.test(xml),
    }));
}

const inLibrary = (...parts) => path.join(mike, "Library", ...parts);
const listing = (dir) => fs.readdirSync(dir).sort();

// ---- the run -----------------------------------------------------------------

let failed = false;
try {
  console.log("Starting the local services…");
  await start();

  console.log("The Mike folder");
  // The shell makes Projects and Exports before the services start; the
  // backend makes the Library on its first look, once it knows that nothing
  // is recorded in one. That look is a moment after the start.
  const parts = await shown(
    "the folder's three parts",
    async () => listing(mike),
    (names) => names.join() === "Exports,Library,Projects",
    15_000,
  );
  assert.deepEqual(parts, ["Exports", "Library", "Projects"]);
  const { status: foldersStatus, body: folders } = await api("GET", "/local-files");
  assert.equal(foldersStatus, 200);
  assert.equal(folders.folder, mike);
  assert.deepEqual((await library()).names, []);

  console.log("A file put in the folder is a document");
  fs.writeFileSync(inLibrary("Lease.pdf"), pdf("Rent is due on the first of each month."));
  fs.writeFileSync(inLibrary("holiday.jpg"), "not a document");
  fs.writeFileSync(inLibrary(".DS_Store"), "hidden");
  let state = await shown("listed", library, (now) => now.names.includes("Lease.pdf"));
  assert.deepEqual(state.names, ["Lease.pdf"]);
  const lease = state.documents[0];
  const versionsOf = async (id) => {
    const { status, body } = await api("GET", `/single-documents/${id}/versions`);
    assert.equal(status, 200, `versions answered ${status}`);
    // As the app lists them: a version that was removed is not one.
    return (Array.isArray(body) ? body : (body.versions ?? [])).filter((version) => !version.deleted_at);
  };
  assert.equal((await versionsOf(lease.id)).length, 1);
  const where = await api("GET", `/local-files/documents/${lease.id}`);
  assert.equal(where.body.path, inLibrary("Lease.pdf"));

  console.log("An edit is the same document, with no new version and no copy");
  fs.writeFileSync(inLibrary("Lease.pdf"), pdf("Rent is due on the fifth of each month, in advance."));
  const edited = fs.statSync(inLibrary("Lease.pdf")).size;
  state = await shown("edit seen", library, (now) =>
    now.documents.some((document) => document.id === lease.id && Number(document.size_bytes) === edited),
  );
  assert.deepEqual(state.names, ["Lease.pdf"]);
  assert.equal((await versionsOf(lease.id)).length, 1);
  assert.deepEqual(listing(inLibrary()), [".DS_Store", "Lease.pdf", "holiday.jpg"]);

  console.log("A program that saves by replacing the file does not lose the document");
  fs.writeFileSync(inLibrary(".Lease.pdf.swap"), pdf("Rent is due on the tenth."));
  fs.rmSync(inLibrary("Lease.pdf"));
  await new Promise((resolve) => setTimeout(resolve, 700));
  fs.renameSync(inLibrary(".Lease.pdf.swap"), inLibrary("Lease.pdf"));
  const replaced = fs.statSync(inLibrary("Lease.pdf")).size;
  await shown("replacement seen", library, (now) =>
    now.documents.some((document) => document.id === lease.id && Number(document.size_bytes) === replaced),
  );
  assert.equal((await versionsOf(lease.id)).length, 1);

  console.log("A rename in Finder keeps the document");
  fs.renameSync(inLibrary("Lease.pdf"), inLibrary("Lease - 12 High Street.pdf"));
  state = await shown("rename seen", library, (now) => now.names.includes("Lease - 12 High Street.pdf"));
  assert.deepEqual(state.names, ["Lease - 12 High Street.pdf"]);
  assert.equal(state.documents[0].id, lease.id);

  console.log("A move into a new folder keeps the document, and the folder shows");
  fs.mkdirSync(inLibrary("Leases"));
  fs.renameSync(inLibrary("Lease - 12 High Street.pdf"), inLibrary("Leases", "Lease - 12 High Street.pdf"));
  state = await shown("move seen", library, (now) => now.names.includes("Leases/Lease - 12 High Street.pdf"));
  assert.equal(state.documents[0].id, lease.id);
  assert.deepEqual(state.folders.map((folder) => folder.where), ["Leases"]);

  console.log("A rename in Mike renames the file");
  const renamed = await api("PATCH", `/library/file/documents/${lease.id}`, { filename: "Head lease.pdf" });
  assert.equal(renamed.status, 200, renamed.text);
  await shown(
    "file renamed",
    async () => listing(inLibrary("Leases")),
    (names) => names.includes("Head lease.pdf"),
  );
  assert.deepEqual(listing(inLibrary("Leases")), ["Head lease.pdf"]);
  assert.equal((await library()).documents[0].id, lease.id);

  console.log("A folder made in Mike is made on disk");
  const made = await api("POST", "/library/file/folders", { name: "Board papers" });
  assert.ok(made.status === 200 || made.status === 201, made.text);
  await shown("folder made", async () => listing(inLibrary()), (names) => names.includes("Board papers"));

  console.log("A folder deleted in Mike goes with its files, once the window has moved it to the Trash");
  const scratch = await api("POST", "/library/file/folders", { name: "Scratch" });
  const scratchId = scratch.body.id ?? scratch.body.folder?.id;
  await shown("folder made", async () => listing(inLibrary()), (names) => names.includes("Scratch"));
  fs.writeFileSync(inLibrary("Scratch", "Draft.pdf"), pdf("A draft."));
  await shown("draft listed", library, (now) => now.names.includes("Scratch/Draft.pdf"));
  const scratchPlace = await shown(
    "folder's place known",
    () => api("GET", `/local-files/folders/library/${scratchId}`),
    (answer) => answer.body?.path === inLibrary("Scratch"),
  );
  assert.equal(scratchPlace.status, 200);
  assert.equal((await api("GET", `/local-files/folders/project/${scratchId}`)).status, 404);
  // What the window does with that answer: the folder leaves for the Trash.
  fs.mkdirSync(path.join(base, "Trash"), { recursive: true });
  fs.renameSync(inLibrary("Scratch"), path.join(base, "Trash", "Scratch"));
  const folderDeleted = await api("DELETE", `/library/file/folders/${scratchId}`);
  assert.ok(folderDeleted.status === 200 || folderDeleted.status === 204, folderDeleted.text);
  await new Promise((resolve) => setTimeout(resolve, 4_000));
  state = await library();
  assert.equal(state.folders.some((folder) => folder.name === "Scratch"), false);
  assert.equal(state.names.includes("Scratch/Draft.pdf"), false);
  assert.equal(fs.existsSync(inLibrary("Scratch")), false);

  console.log("A document added in Mike is put in the folder under its own name");
  const original = path.join(base, "Downloads", "Side letter.pdf");
  fs.mkdirSync(path.dirname(original), { recursive: true });
  fs.writeFileSync(original, pdf("Side letter to the head lease."));
  await addInMike(original, { scope: "library", library_kind: "file" });
  await shown(
    "file in the folder",
    async () => listing(inLibrary()),
    (names) => names.includes("Side letter.pdf"),
    20_000,
  );
  assert.deepEqual(fs.readFileSync(inLibrary("Side letter.pdf")), fs.readFileSync(original));
  // The original is untouched, and the app shows one document, not two.
  assert.ok(fs.existsSync(original));
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  state = await library();
  assert.deepEqual(state.names.filter((name) => name.startsWith("Side letter")), ["Side letter.pdf"]);

  console.log("A second document of the same name is numbered");
  fs.writeFileSync(original, pdf("A different side letter."));
  await addInMike(original, { scope: "library", library_kind: "file" });
  await shown(
    "numbered file in the folder",
    async () => listing(inLibrary()),
    (names) => names.includes("Side letter (2).pdf"),
    20_000,
  );
  state = await shown("numbered in the app", library, (now) => now.names.includes("Side letter (2).pdf"));
  assert.deepEqual(state.names.filter((name) => name.startsWith("Side letter")), [
    "Side letter (2).pdf",
    "Side letter.pdf",
  ]);
  assert.deepEqual(fs.readFileSync(inLibrary("Side letter (2).pdf")), fs.readFileSync(original));
  fs.rmSync(inLibrary("Side letter.pdf"));
  fs.rmSync(inLibrary("Side letter (2).pdf"));
  await shown("removals seen", library, (now) => !now.names.some((name) => name.startsWith("Side letter")));

  console.log("A project has a folder of its own");
  const created = await api("POST", "/projects", { name: "Acme / Globex merger" });
  assert.equal(created.status, 201, created.text);
  const project = created.body;
  const projects = path.join(mike, "Projects");
  await shown("project folder made", async () => listing(projects), (names) => names.length === 1);
  assert.deepEqual(listing(projects), ["Acme - Globex merger"]);
  fs.mkdirSync(path.join(projects, "Acme - Globex merger", "Diligence"));
  fs.writeFileSync(path.join(projects, "Acme - Globex merger", "Diligence", "SPA.pdf"), pdf("Share purchase agreement."));
  await shown("project document listed", () => projectDocuments(project.id), (names) => names.includes("SPA.pdf"));
  const folder = await api("GET", `/local-files/projects/${project.id}`);
  assert.equal(folder.body.kind, "new");
  assert.equal(folder.body.missing, false);
  assert.equal(folder.body.folder, path.join(projects, "Acme - Globex merger"));

  console.log("Its documents are read");
  await shown(
    "read",
    () => api("GET", `/local-files/projects/${project.id}`),
    (reading) => reading.body?.documents === 1 && reading.body?.read === 1,
    60_000,
  );
  assert.equal((await api("GET", `/local-files/projects/${project.id}`)).body.unreadable, 0);

  console.log("Renaming the project renames its folder, documents and all");
  const patched = await api("PATCH", `/projects/${project.id}`, { name: "Acme merger" });
  assert.equal(patched.status, 200, patched.text);
  await shown("project folder renamed", async () => listing(projects), (names) => names.includes("Acme merger"));
  assert.deepEqual(listing(projects), ["Acme merger"]);
  assert.deepEqual(listing(path.join(projects, "Acme merger", "Diligence")), ["SPA.pdf"]);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  assert.deepEqual(await projectDocuments(project.id), ["SPA.pdf"]);

  console.log("A folder the person already has: what it holds is counted before anything is made");
  const matter = path.join(base, "home", "Documents", "Initech matter");
  const DOCUMENTS = 200;
  for (let n = 0; n < DOCUMENTS; n += 1) {
    const dir = path.join(matter, `Bundle ${String(n % 8).padStart(2, "0")}`, n % 3 === 0 ? "Signed" : "");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `Document ${String(n).padStart(3, "0")}.pdf`), pdf(`Initech document number ${n}.`));
  }
  fs.writeFileSync(path.join(matter, "notes.txt"), "not a document");
  fs.writeFileSync(path.join(matter, "Bundle 00", "scan.jpg"), "not a document");
  fs.writeFileSync(path.join(matter, ".hidden.pdf"), pdf("hidden"));
  fs.mkdirSync(path.join(matter, "Tool.app"));
  fs.writeFileSync(path.join(matter, "Tool.app", "Inside.pdf"), pdf("inside an application"));
  fs.mkdirSync(path.join(base, "outside"));
  fs.writeFileSync(path.join(base, "outside", "Elsewhere.pdf"), pdf("not in the folder"));
  try {
    fs.symlinkSync(path.join(base, "outside"), path.join(matter, "Link out"), "dir");
  } catch {
    /* links need a privilege on Windows; the rule is covered where they can be made */
  }
  const snapshot = (dir) => {
    const out = [];
    const walk = (at) => {
      for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
        const full = path.join(at, entry.name);
        if (entry.isSymbolicLink()) out.push(`${path.relative(dir, full)} -> link`);
        else if (entry.isDirectory()) {
          out.push(`${path.relative(dir, full)}/`);
          walk(full);
        } else {
          const info = fs.statSync(full);
          out.push(`${path.relative(dir, full)} ${info.size} ${info.mtimeMs}`);
        }
      }
    };
    walk(dir);
    return out.sort();
  };
  const before = snapshot(matter);

  // Until the person has chosen it, the folder is not looked at.
  const notYetChosen = await api("POST", "/local-files/folder", { path: matter });
  assert.deepEqual(notYetChosen.body, { ok: false, refusal: { reason: "not_found" } });
  const unchosenProject = await api("POST", "/projects", { name: "Initech", folder: matter });
  assert.equal(unchosenProject.status, 400, unchosenProject.text);
  assert.equal(unchosenProject.body.refusal?.reason, "not_found");
  const summary = await api("POST", "/local-files/folder", { path: picked(matter) });
  assert.equal(summary.status, 200, summary.text);
  assert.deepEqual(
    { ok: summary.body.ok, name: summary.body.name, documents: summary.body.documents, otherFiles: summary.body.otherFiles },
    { ok: true, name: "Initech matter", documents: DOCUMENTS, otherFiles: 2 },
  );
  assert.equal(summary.body.folders, 16);
  for (const [refusedFolder, reason] of [
    [mike, "mike_folder"],
    [path.join(mike, "Library"), "mike_folder"],
    [path.join(projects, "Acme merger"), "mike_folder"],
    [path.parse(base).root, "disk"],
  ]) {
    const answer = await api("POST", "/local-files/folder", { path: picked(refusedFolder) });
    assert.equal(answer.body.ok, false, `${refusedFolder} should be refused`);
    assert.equal(answer.body.refusal.reason, reason);
  }

  console.log("It becomes a project with nothing in it changed");
  const startedAt = Date.now();
  const fromFolder = await api("POST", "/projects", { name: "Initech", folder: matter });
  assert.equal(fromFolder.status, 201, fromFolder.text);
  assert.equal(fromFolder.body.local_folder, matter);
  console.log(`  project made: ${Date.now() - startedAt} ms`);
  const initech = fromFolder.body;
  await shown(
    `all ${DOCUMENTS} documents listed`,
    () => projectDocuments(initech.id),
    (names) => names.length === DOCUMENTS,
    60_000,
  );
  const reading = await shown(
    "reading under way",
    () => api("GET", `/local-files/projects/${initech.id}`),
    (answer) => answer.body?.documents === DOCUMENTS && answer.body?.read > 0,
    60_000,
  );
  assert.equal(reading.body.kind, "existing");
  assert.equal(reading.body.missing, false);
  await shown(
    "every document read",
    () => api("GET", `/local-files/projects/${initech.id}`),
    (answer) => answer.body?.read === DOCUMENTS,
    300_000,
  );
  assert.deepEqual(snapshot(matter), before);

  console.log("A folder inside it, or holding it, cannot be another project");
  for (const [other, reason] of [
    [path.join(matter, "Bundle 01"), "inside_project"],
    [path.dirname(matter), "contains_project"],
  ]) {
    const answer = await api("POST", "/local-files/folder", { path: picked(other) });
    assert.equal(answer.body.refusal?.reason, reason);
    assert.equal(answer.body.refusal.projectId, initech.id);
    assert.equal(answer.body.refusal.projectName, "Initech");
  }
  const again = await api("POST", "/projects", { name: "Initech again", folder: picked(path.join(matter, "Bundle 01")) });
  assert.equal(again.status, 400);
  assert.equal(again.body.code, "folder_refused");

  console.log("A document added to the project is copied into the person's folder");
  const extra = path.join(base, "Downloads", "Engagement letter.pdf");
  fs.writeFileSync(extra, pdf("Engagement letter."));
  await addInMike(extra, { scope: "project", project_id: initech.id });
  await shown(
    "file in the folder",
    async () => listing(matter),
    (names) => names.includes("Engagement letter.pdf"),
    20_000,
  );
  fs.rmSync(path.join(matter, "Engagement letter.pdf"));
  await shown("removal seen", () => projectDocuments(initech.id), (names) => names.length === DOCUMENTS);

  console.log("If the folder is moved, the project stays and asks where it went");
  const idsBefore = (await api("GET", `/projects/${initech.id}/documents`)).body;
  const movedMatter = path.join(base, "home", "Documents", "Initech (archived)");
  fs.renameSync(matter, movedMatter);
  await shown(
    "folder reported missing",
    () => api("GET", `/local-files/projects/${initech.id}`),
    (answer) => answer.body?.missing === true,
    10_000,
  );
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  assert.equal((await projectDocuments(initech.id)).length, DOCUMENTS);
  // Put back where it was (a drive connected again), it is found without
  // being asked for, and a file added to it shows as any other would.
  fs.renameSync(movedMatter, matter);
  await shown(
    "folder back, found on its own",
    () => api("GET", `/local-files/projects/${initech.id}`),
    (answer) => answer.body?.missing === false,
  );
  fs.writeFileSync(path.join(matter, "Added after the return.pdf"), pdf("Added after the folder came back."));
  await shown("a new file seen after the return", () => projectDocuments(initech.id), (names) => names.includes("Added after the return.pdf"));
  fs.rmSync(path.join(matter, "Added after the return.pdf"));
  await shown("and its removal", () => projectDocuments(initech.id), (names) => names.length === DOCUMENTS);
  fs.renameSync(matter, movedMatter);
  await shown(
    "folder reported missing again",
    () => api("GET", `/local-files/projects/${initech.id}`),
    (answer) => answer.body?.missing === true,
    10_000,
  );
  const elsewhereUnchosen = await api("POST", `/local-files/projects/${initech.id}/locate`, { path: movedMatter });
  assert.equal(elsewhereUnchosen.status, 400, elsewhereUnchosen.text);
  assert.equal(elsewhereUnchosen.body.refusal?.reason, "not_found");
  // Another matter's folder, with files of the same names: the person is
  // asked whether it is the one, and until they say so it is not taken.
  const lookalike = path.join(base, "home", "Documents", "Another matter");
  for (const entry of fs.readdirSync(movedMatter, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const at = path.join(lookalike, path.relative(movedMatter, path.join(entry.parentPath, entry.name)));
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, "Another matter's file of the same name.");
  }
  const unsure = await api("POST", `/local-files/projects/${initech.id}/locate`, { path: picked(lookalike) });
  assert.equal(unsure.status, 200, unsure.text);
  assert.deepEqual(unsure.body, { ok: false, folder: lookalike, reason: "only_names" });
  assert.equal((await api("GET", `/local-files/projects/${initech.id}`)).body?.missing, true);
  fs.rmSync(lookalike, { recursive: true });
  const located = await api("POST", `/local-files/projects/${initech.id}/locate`, { path: picked(movedMatter) });
  assert.equal(located.status, 200, located.text);
  assert.equal(located.body.ok, true, located.text);
  await shown(
    "folder found again",
    () => api("GET", `/local-files/projects/${initech.id}`),
    (answer) => answer.body?.missing === false && answer.body?.folder === movedMatter,
    10_000,
  );
  await new Promise((resolve) => setTimeout(resolve, 4_000));
  const idsAfter = (await api("GET", `/projects/${initech.id}/documents`)).body;
  const ids = (list) => (Array.isArray(list) ? list : list.documents).map((document) => document.id).sort();
  assert.deepEqual(ids(idsAfter), ids(idsBefore));

  console.log("Deleting the project leaves the folder and every file in it");
  const untouched = snapshot(movedMatter);
  const deleted = await api("DELETE", `/projects/${initech.id}`);
  assert.ok(deleted.status === 200 || deleted.status === 204, deleted.text);
  // Long enough for the cleanup that follows a deletion to have run.
  await new Promise((resolve) => setTimeout(resolve, 12_000));
  assert.deepEqual(snapshot(movedMatter), untouched);
  assert.equal((await api("GET", `/projects/${initech.id}`)).status, 404);

  console.log("The assistant's edit is a proposal: the file is not touched until it is accepted");
  {
  const draft = inLibrary("Engagement terms.docx");
  assistant("make", draft, "The Supplier shall deliver the goods.", "Payment is due within 30 days.", "This agreement is governed by English law.");
  state = await shown("Word document listed", library, (now) => now.names.includes("Engagement terms.docx"));
  const terms = state.documents.find((document) => document.filename === "Engagement terms.docx");
  assert.equal((await versionsOf(terms.id)).length, 1);
  const untouched = fs.readFileSync(draft);
  const untouchedAt = fs.statSync(draft).mtimeMs;

  const proposal = assistant("propose", terms.id, JSON.stringify([
    { find: "the goods", replace: "the services", context_before: "shall deliver ", context_after: ".", reason: "Scope" },
    { find: "30 days", replace: "14 days", context_before: "due within ", context_after: ".", reason: "Cash flow" },
  ]));
  assert.equal(proposal.ok, true, JSON.stringify(proposal));
  assert.equal(proposal.annotations.length, 2);
  const [scope, cash] = proposal.annotations;
  assert.deepEqual(fs.readFileSync(draft), untouched);
  assert.equal(fs.statSync(draft).mtimeMs, untouchedAt);
  assert.deepEqual(listing(inLibrary()).filter((name) => name.startsWith("Engagement")), ["Engagement terms.docx"]);

  console.log("Accepting a change writes it into the same file, and nothing still proposed");
  const accepted = await api("POST", `/single-documents/${terms.id}/edits/${scope.edit_id}/accept`);
  assert.equal(accepted.status, 200, accepted.text);
  let words = await wordsOf(draft);
  assert.match(words.text, /shall deliver the services\./);
  assert.match(words.text, /due within 30 days\./);
  assert.equal(words.tracked, false, "the file holds no tracked changes");
  assert.deepEqual(listing(inLibrary()).filter((name) => name.startsWith("Engagement")), ["Engagement terms.docx"]);

  console.log("Rejecting the other leaves the file as it is, and no version behind");
  const fileAfterAccept = fs.readFileSync(draft);
  const rejected = await api("POST", `/single-documents/${terms.id}/edits/${cash.edit_id}/reject`);
  assert.equal(rejected.status, 200, rejected.text);
  assert.deepEqual(fs.readFileSync(draft), fileAfterAccept);
  const after = await versionsOf(terms.id);
  assert.equal(after.length, 1, `one version, the file: ${JSON.stringify(after.map((version) => version.source))}`);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  state = await library();
  assert.equal(state.documents.filter((document) => document.filename.startsWith("Engagement")).length, 1);
  assert.equal(state.documents.find((document) => document.filename === "Engagement terms.docx").id, terms.id);
  assert.equal((await versionsOf(terms.id)).length, 1);

  console.log("A file changed in another app since the proposal is not overwritten");
  const second = assistant("propose", terms.id, JSON.stringify([
    { find: "English law", replace: "Scots law", context_before: "governed by ", context_after: ".", reason: "Seat" },
  ]));
  assert.equal(second.ok, true, JSON.stringify(second));
  assistant("make", draft, "The Supplier shall deliver the services.", "Payment is due within 30 days.", "This agreement is governed by English law.", "Added in Word.");
  const editedInWord = fs.readFileSync(draft);
  const refusedAccept = await api("POST", `/single-documents/${terms.id}/edits/${second.annotations[0].edit_id}/accept`);
  assert.equal(refusedAccept.status, 409, refusedAccept.text);
  assert.equal(refusedAccept.body.code, "file_changed_on_disk");
  assert.deepEqual(fs.readFileSync(draft), editedInWord);

  console.log("Save as a copy keeps the proposal beside the original");
  const copied = await api("POST", `/single-documents/${terms.id}/edits/save-copy`);
  assert.equal(copied.status, 200, copied.text);
  assert.equal(copied.body.filename, "Engagement terms (Mike's edits).docx");
  assert.deepEqual(fs.readFileSync(draft), editedInWord);
  words = await wordsOf(inLibrary("Engagement terms (Mike's edits).docx"));
  assert.match(words.text, /governed by Scots law\./);
  await shown(
    "copy listed",
    library,
    (now) => now.names.includes("Engagement terms (Mike's edits).docx"),
  );
  assert.equal((await versionsOf(terms.id)).length, 1);
  words = await wordsOf(draft);
  assert.match(words.text, /Added in Word\./);
  for (const name of ["Engagement terms.docx", "Engagement terms (Mike's edits).docx"]) fs.rmSync(inLibrary(name));
  await shown("both removed", library, (now) => !now.names.some((name) => name.startsWith("Engagement")));
  }

  console.log("A file deleted in Finder takes its document with it");
  fs.rmSync(inLibrary("Leases", "Head lease.pdf"));
  await shown("removal seen", library, (now) => now.names.length === 0);
  const gone = await api("GET", `/single-documents/${lease.id}`);
  assert.equal(gone.status, 404);

  console.log("Changes made while Mike is closed show at the next launch");
  fs.writeFileSync(inLibrary("Kept.pdf"), pdf("Kept across a restart."));
  state = await shown("listed", library, (now) => now.names.includes("Kept.pdf"));
  const kept = state.documents.find((document) => document.filename === "Kept.pdf");
  await supervisor.stopLocalStack();
  fs.renameSync(inLibrary("Kept.pdf"), inLibrary("Kept (renamed while closed).pdf"));
  fs.writeFileSync(inLibrary("Added while closed.pdf"), pdf("Added while Mike was closed."));
  await start();
  state = await shown(
    "caught up",
    library,
    (now) => now.names.includes("Added while closed.pdf") && now.names.includes("Kept (renamed while closed).pdf"),
    15_000,
  );
  assert.deepEqual(state.names, ["Added while closed.pdf", "Kept (renamed while closed).pdf"]);
  assert.equal(
    state.documents.find((document) => document.filename === "Kept (renamed while closed).pdf").id,
    kept.id,
  );

  console.log("A page is told that a folder changed, not what changed");
  const marks = (await api("GET", "/local-files/revisions")).body;
  assert.equal(typeof marks.library, "string");
  fs.writeFileSync(inLibrary("Another.pdf"), pdf("Another document."));
  await shown(
    "library marked as changed",
    () => api("GET", "/local-files/revisions"),
    (answer) => answer.body?.library && answer.body.library !== marks.library,
  );
  assert.deepEqual(Object.keys((await api("GET", "/local-files/revisions")).body).sort(), ["library", "projects"]);
  fs.rmSync(inLibrary("Another.pdf"));
  await shown("removal seen", library, (now) => !now.names.includes("Another.pdf"));

  console.log("Only the shell can move the Mike folder, and only to a folder the person chose");
  const elsewhere = path.join(base, "elsewhere");
  fs.mkdirSync(elsewhere);
  const refused = await api("POST", "/local-files/move", { parent: elsewhere });
  assert.equal(refused.status, 404);
  // The shell's token, but a folder nobody picked in the folder picker.
  const unchosen = await api("POST", "/local-files/move", { parent: elsewhere }, { "x-mike-shell-token": shellToken });
  assert.equal(unchosen.status, 409, unchosen.text);
  assert.equal(unchosen.body.reason, "not_chosen");
  assert.equal(fs.existsSync(mike), true);
  // A file that has the folder's name there stops the move, and is kept.
  fs.writeFileSync(path.join(elsewhere, "Mike"), "not a folder");
  assert.equal(supervisor.noteChosenFolder(elsewhere), true);
  const blocked = await api("POST", "/local-files/move", { parent: elsewhere }, { "x-mike-shell-token": shellToken });
  assert.equal(blocked.status, 409, blocked.text);
  assert.equal(blocked.body.reason, "not_empty");
  assert.equal(fs.readFileSync(path.join(elsewhere, "Mike"), "utf8"), "not a folder");
  assert.equal(fs.existsSync(mike), true);
  fs.rmSync(path.join(elsewhere, "Mike"));
  const moved = await api("POST", "/local-files/move", { parent: elsewhere }, { "x-mike-shell-token": shellToken });
  assert.equal(moved.status, 200, moved.text);
  assert.equal(moved.body.folder, path.join(elsewhere, "Mike"));
  assert.equal(fs.existsSync(mike), false);
  assert.deepEqual(listing(path.join(elsewhere, "Mike", "Library")).filter((name) => name.endsWith(".pdf")), [
    "Added while closed.pdf",
    "Kept (renamed while closed).pdf",
  ]);
  await new Promise((resolve) => setTimeout(resolve, 3_500));
  state = await library();
  assert.deepEqual(state.names, ["Added while closed.pdf", "Kept (renamed while closed).pdf"]);
  assert.equal(
    state.documents.find((document) => document.filename === "Kept (renamed while closed).pdf").id,
    kept.id,
  );
  const after = await api("GET", `/local-files/documents/${kept.id}`);
  assert.equal(after.body.path, path.join(elsewhere, "Mike", "Library", "Kept (renamed while closed).pdf"));

  console.log("The Mike folder: files and the app stayed in step, in both directions.");
} catch (error) {
  failed = true;
  console.error(error);
  for (const name of ["backend.log"]) {
    try {
      const log = fs.readFileSync(path.join(dataPaths(app).logs, name), "utf8");
      console.error(`---- ${name} (end) ----\n${log.slice(-4000)}`);
    } catch {
      /* no log */
    }
  }
} finally {
  await supervisor.stopLocalStack().catch(() => {});
  if (!failed || !process.env.MIKE_E2E_KEEP) fs.rmSync(base, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
