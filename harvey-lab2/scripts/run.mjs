// Drive one LAB 2.0 sample task through Mike's HTTP API.
// Usage: node run.mjs <task-id> <model> <run-label>   (stage the task first with stage.py)
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, appendFileSync, existsSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const LAB = join(dirname(fileURLToPath(import.meta.url)), ".."); // harvey-lab2/
const REPO = join(LAB, "..");
const [taskId, model, label] = process.argv.slice(2);
const outDir = join(LAB, "results", `${taskId}__${label}`);
// A rerun into an old directory would mix its deliverables and scores with the new run's.
if (existsSync(outDir)) { console.error(`${outDir} exists: choose a new run label.`); process.exit(2); }
mkdirSync(outDir, { recursive: true });
const log = (...a) => { const l = `[${new Date().toISOString()}] ${a.join(" ")}`; console.log(l); appendFileSync(join(outDir, "run.log"), l + "\n"); };

const task = readFileSync(join(LAB, "data/train.jsonl"), "utf8").trim().split("\n").map(JSON.parse).find(t => t.id === taskId);
// Where Mike runs, and the account to run as: from the environment, or from
// the root .env that Compose uses.
const rootEnv = (() => {
  try { return Object.fromEntries(readFileSync(join(REPO, ".env"), "utf8").split("\n").map(l => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)).filter(Boolean).map(m => [m[1], m[2].replace(/^(["'])(.*)\1$/, "$2")])); }
  catch { return {}; }
})();
const setting = name => process.env[name]?.trim() || rootEnv[name]?.trim() || undefined;
const API = setting("MIKE_API_URL") ?? "http://localhost:3001";
// The backend accepts cookie-authenticated writes only from a trusted origin: the web app's.
const ORIGIN = setting("MIKE_ORIGIN") ?? setting("FRONTEND_URL") ?? "http://localhost:3000";
const EMAIL = setting("MIKE_EMAIL");
const PASSWORD = setting("MIKE_PASSWORD");
for (const [name, value] of [["MIKE_EMAIL", EMAIL], ["MIKE_PASSWORD", PASSWORD]])
  if (!value) { console.error(`Set ${name} (see harvey-lab2/README.md).`); process.exit(2); }

// Sign in the way the web app does: the backend sets the session cookies.
async function signIn() {
  const r = await fetch(`${API}/auth/login`, {
    method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }) });
  if (!r.ok) throw new Error(`sign-in -> ${r.status} ${(await r.text()).slice(0, 400)}`);
  return r.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
}
let cookie = await signIn();
const auth = () => ({ cookie, origin: ORIGIN });
const api = async (method, path, body) => {
  const r = await fetch(API + path, { method, headers: { ...auth(), "content-type": "application/json" }, body: body && JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok && r.status !== 202) throw new Error(`${method} ${path} -> ${r.status} ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : null;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 1. project
const project = await api("POST", "/projects", { name: `LAB 2.0 ${taskId} (${label})` });
const projectId = project.id ?? project.project?.id;
log("project", projectId);

// 2. upload in sessions of <= 40 files
const stageDir = join(LAB, "staged", taskId);
const files = readdirSync(stageDir).sort();
const docIds = [];
for (let i = 0; i < files.length; i += 40) {
  const batch = files.slice(i, i + 40);
  const sess = await api("POST", "/upload-sessions", {
    purpose: "document_create", destination: { scope: "project", project_id: projectId, folder_id: null },
    files: batch.map((f, j) => ({ client_id: `f${i + j}`, filename: f, size_bytes: statSync(join(stageDir, f)).size })) });
  const sid = sess.session.id;
  for (const f of sess.files) {
    const name = batch[Number(f.client_id.slice(1)) - i];
    const put = await fetch(f.upload.url, { method: "PUT", headers: f.upload.headers, body: readFileSync(join(stageDir, name)) });
    if (!put.ok) throw new Error(`PUT ${name} -> ${put.status}`);
    for (let k = 0; ; k++) {
      try { await api("POST", `/upload-sessions/${sid}/files/${f.id}/complete`, {}); break; }
      catch (e) { if (k > 10 || !String(e).includes("409")) throw e; await sleep(1000); }
    }
    docIds.push(f.resource_id);
  }
  for (;;) {
    const st = await api("GET", `/upload-sessions/${sid}`);
    const counts = {}; for (const f of st.files) counts[f.status] = (counts[f.status] ?? 0) + 1;
    log("session", sid.slice(0, 8), JSON.stringify(counts));
    if (st.files.every(f => ["completed", "error"].includes(f.status))) {
      const failed = st.files.filter(f => f.status === "error");
      for (const f of failed) log("UPLOAD ERROR", f.filename ?? f.client_id, f.error_code);
      if (failed.length) throw new Error(`${failed.length} matter file(s) failed processing`);
      break;
    }
    await sleep(3000);
  }
}
for (;;) {
  const st = await api("POST", "/single-documents/status", { document_ids: docIds });
  const list = st.documents ?? st;
  const counts = {}; for (const d of list) counts[d.status] = (counts[d.status] ?? 0) + 1;
  log("documents", JSON.stringify(counts));
  if (list.length === docIds.length && list.every(d => d.status !== "processing" && d.status !== "pending")) {
    if (list.some(d => d.status !== "ready")) throw new Error("some matter documents are not ready");
    break;
  }
  if (list.length < docIds.length && list.every(d => d.status === "ready")) throw new Error(`${docIds.length - list.length} matter document(s) missing`);
  await sleep(3000);
}

// 3. chat turn
const prompt = `${task.instructions}\n\nThe matter files are the documents in this project. Their original folder path is part of each filename, and emails were converted to Word files marked "(email)".`;
writeFileSync(join(outDir, "prompt.txt"), prompt);
cookie = await signIn();
const t0 = Date.now();
const res = await fetch(`${API}/projects/${projectId}/chat`, {
  method: "POST", headers: { ...auth(), "content-type": "application/json" },
  body: JSON.stringify({ messages: [{ role: "user", content: prompt }], model }) });
if (!res.ok) throw new Error(`chat -> ${res.status} ${await res.text()}`);
const events = [];
let text = "", buf = "", turnError = null;
const dec = new TextDecoder();
for await (const chunk of res.body) {
  buf += dec.decode(chunk, { stream: true });
  let idx;
  while ((idx = buf.indexOf("\n\n")) >= 0) {
    const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
    const data = frame.split("\n").filter(l => l.startsWith("data: ")).map(l => l.slice(6)).join("\n");
    if (!data || data === "[DONE]") continue;
    let ev; try { ev = JSON.parse(data); } catch { continue; }
    events.push({ t: Date.now() - t0, ...ev });
    if (ev.type === "content_delta") text += ev.text;
    else if (ev.type === "error") { turnError = ev; log("event error", JSON.stringify(ev).slice(0, 300)); }
    else if (ev.type !== "reasoning_delta") log("event", ev.type, JSON.stringify(ev).slice(0, 300));
  }
}
const secs = Math.round((Date.now() - t0) / 1000);
writeFileSync(join(outDir, "events.json"), JSON.stringify(events));
writeFileSync(join(outDir, "answer.md"), text);
log("turn finished in", secs, "s;", events.filter(e => e.type === "tool_call_start").length, "tool calls");
if (turnError) {
  writeFileSync(join(outDir, "meta.json"), JSON.stringify({ taskId, model, label, projectId, secs, error: turnError }, null, 1));
  console.error("The turn ended with an error; not downloading deliverables.");
  process.exit(1);
}

// 4. download generated documents
const created = events.filter(e => e.type === "doc_created");
// The latest document of a name keeps it, since the grader reads deliverables by name; earlier ones get their ID prefixed.
const savedIds = new Map();
for (const ev of created) {
  const id = ev.document_id ?? ev.documentId ?? ev.doc?.document_id ?? ev.result?.document_id;
  if (!id) { log("doc_created without id", JSON.stringify(ev).slice(0, 300)); continue; }
  const r = await fetch(`${API}/single-documents/${id}/file`, { headers: auth() });
  if (!r.ok) throw new Error(`download ${id} -> ${r.status} ${(await r.text()).slice(0, 300)}`);
  const base = ev.filename ?? ev.doc?.filename ?? `${id}.docx`;
  if (savedIds.has(base)) { renameSync(join(outDir, base), join(outDir, `${savedIds.get(base)}-${base}`)); log("kept earlier", `${savedIds.get(base)}-${base}`); }
  savedIds.set(base, id);
  writeFileSync(join(outDir, base), Buffer.from(await r.arrayBuffer()));
  log("downloaded", base, r.status);
}
writeFileSync(join(outDir, "meta.json"), JSON.stringify({ taskId, model, label, projectId, secs, created: created.length }, null, 1));
