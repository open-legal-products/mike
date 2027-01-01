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
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const supervisor = require("../src/local/supervisor.js");
const { FRONTEND_URL, dataPaths } = require("../src/local/config.js");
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
    if (done(last)) {
      const took = Date.now() - started;
      console.log(`  ${what}: ${took} ms`);
      return last;
    }
    if (Date.now() - started > within) {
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

const inLibrary = (...parts) => path.join(mike, "Library", ...parts);
const listing = (dir) => fs.readdirSync(dir).sort();

// ---- the run -----------------------------------------------------------------

let failed = false;
try {
  console.log("Starting the local services…");
  await start();

  console.log("The Mike folder");
  assert.deepEqual(listing(mike), ["Exports", "Library", "Projects"]);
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
  state = await shown("replacement seen", library, (now) =>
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

  console.log("A file deleted in Finder takes its document with it");
  fs.rmSync(inLibrary("Leases", "Head lease.pdf"));
  state = await shown("removal seen", library, (now) => now.names.length === 0);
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
