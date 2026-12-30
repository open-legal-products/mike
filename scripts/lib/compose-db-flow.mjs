// What a person does first on a Compose install, over the API, for
// scripts/compose-db.test.sh. No packages needed.
//
//   node scripts/lib/compose-db-flow.mjs create   # sign up through the mailed link, and make some data
//   node scripts/lib/compose-db-flow.mjs check    # log in again, and find it
//   node scripts/lib/compose-db-flow.mjs ended    # the session it kept is over, as an expired one is
//   node scripts/lib/compose-db-flow.mjs delete   # log in and ask for the account's deletion
//
// Environment: API_URL, MAIL_URL (Mailpit), SIGN_IN (builtin or supabase: whose
// link the mail has), and STATE, a file that carries the made-up account and its
// session from one run to the next.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const { API_URL, MAIL_URL, SIGN_IN, STATE } = process.env;
const ORIGIN = process.env.WEB_URL ?? "http://localhost:3000";
const cookies = new Map();

/** One request as the web app sends it. Answers with the parsed body. */
async function api(method, path, { json, expect = 200 } = {}) {
  const response = await fetch(new URL(path, API_URL), {
    method,
    headers: {
      Origin: ORIGIN,
      ...(cookies.size ? { Cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; ") } : {}),
      ...(json ? { "Content-Type": "application/json" } : {}),
    },
    body: json && JSON.stringify(json),
  });
  for (const line of response.headers.getSetCookie()) {
    const [, name, value] = line.match(/^([^=]+)=([^;]*)/);
    if (/max-age=0/i.test(line)) cookies.delete(name);
    else cookies.set(name, value);
  }
  const text = await response.text();
  assert.ok([expect].flat().includes(response.status), `${method} ${path} answered ${response.status}: ${text.slice(0, 300)}`);
  return text && (response.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : text;
}

async function until(what, check) {
  for (const end = Date.now() + 90_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 500))) {
    const found = await check();
    if (found) return found;
  }
  throw new Error(`gave up waiting for ${what}`);
}

const done = (what) => console.log(`  ok  ${what}`);

async function signUp({ email, password }) {
  await api("GET", "/projects", { expect: 401 });
  const { requiresEmailConfirmation } = await api("POST", "/auth/signup", { json: { email }, expect: 201 });
  assert.equal(requiresEmailConfirmation, true);
  const link = await until("the confirmation mail", async () => {
    const { messages } = await (await fetch(new URL(`/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`, MAIL_URL))).json();
    if (!messages?.length) return null;
    const mail = await (await fetch(new URL(`/api/v1/message/${messages[0].ID}`, MAIL_URL))).json();
    return mail.Text.match(SIGN_IN === "builtin" ? /https?:\/\/\S+#token=\S+/ : /https?:\/\/\S+\/auth\/v1\/verify\S+/)?.[0];
  });
  if (SIGN_IN === "builtin") {
    const token = new URLSearchParams(new URL(link).hash.slice(1)).get("token");
    await api("POST", "/auth/signup/confirm", { json: { token, password } });
  } else await exchange(link, password);
  await api("POST", "/auth/logout", { json: {}, expect: [200, 204] });
  cookies.clear();
  done("signed up, opened the mailed link, chose a password");
}

async function exchange(link, password) {
  const opened = await fetch(link, { redirect: "manual" });
  const code = new URL(opened.headers.get("location")).searchParams.get("code");
  assert.ok(code, `the mailed link led to ${opened.status} without a code`);
  await api("POST", "/auth/exchange", { json: { code } });
  await api("PATCH", "/auth/password", { json: { password } });
}

/** Several people open a fresh install's /setup at once: one of them gets the first account. */
async function setUp() {
  assert.equal((await api("GET", "/auth/options")).setupRequired, true);
  const answers = await Promise.all(Array.from({ length: 6 }, async (_, n) => {
    const response = await fetch(new URL("/auth/setup", API_URL), {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ email: `first-${n}@mike.local`, password: `Pw1!${randomBytes(12).toString("hex")}` }),
    });
    return response.ok ? "made" : response.status;
  }));
  assert.deepEqual(answers.sort(), [409, 409, 409, 409, 409, "made"]);
  assert.equal((await api("GET", "/auth/options")).setupRequired, false);
  done("made the first account on /setup, once, for six who tried together");
}

async function logIn({ email, password }) {
  await api("POST", "/auth/login", { json: { email, password: `${password}x` }, expect: [400, 401] });
  await api("POST", "/auth/login", { json: { email, password } });
  assert.equal((await api("GET", "/auth/session")).user.email, email);
  done("logged in");
}

/** A background job from the request to the file it leaves in storage. */
async function exportAccount(project) {
  const { export_id: id } = await api("POST", "/user/exports", { json: { type: "projects", params: {} }, expect: 202 });
  await until("the export job", async () => {
    const { status } = await api("GET", `/user/exports/${id}`);
    assert.notEqual(status, "failed", "the export job failed");
    return status === "done";
  });
  assert.ok(id && project);
  done("a worker ran a job (an export)");
}

const names = (body, key) => (Array.isArray(body) ? body : body[key]).map((row) => row.name ?? row.title);

const command = process.argv[2];
if (command === "create") {
  const state = { email: `compose-${randomBytes(4).toString("hex")}@mike.local`, password: `Pw1!${randomBytes(12).toString("hex")}` };
  if (SIGN_IN === "builtin") await setUp();
  await signUp(state);
  await logIn(state);
  state.project = await api("POST", "/projects", { json: { name: "Harbour lease" }, expect: 201 });
  state.chat = await api("POST", "/chat/create", { json: { project_id: state.project.id }, expect: [200, 201] });
  done("created a project and a chat in it");
  await exportAccount(state.project);
  writeFileSync(STATE, JSON.stringify({ ...state, cookies: [...cookies] }), { mode: 0o600 });
} else if (command === "check") {
  const state = JSON.parse(readFileSync(STATE, "utf8"));
  for (const [name, value] of state.cookies) cookies.set(name, value);
  assert.equal((await api("GET", "/auth/session")).user.email, state.email);
  done("still logged in from before");
  cookies.clear();
  await logIn(state);
  assert.equal((await api("GET", `/projects/${state.project.id}`)).name, "Harbour lease");
  await api("GET", `/chat/${state.chat.id}`);
  done("found the project and the chat");
  const extra = `Added ${new Date().toISOString()}`;
  await api("POST", "/projects", { json: { name: extra }, expect: 201 });
  assert.ok(names(await api("GET", "/projects"), "projects").includes(extra));
  done("wrote another project and read it back");
  await exportAccount(state.project);
  writeFileSync(STATE, JSON.stringify({ ...state, cookies: [...cookies] }), { mode: 0o600 });
} else if (command === "ended") {
  const state = JSON.parse(readFileSync(STATE, "utf8"));
  const response = await fetch(new URL("/projects", API_URL), {
    headers: { Origin: ORIGIN, Cookie: state.cookies.map(([name, value]) => `${name}=${value}`).join("; ") },
  });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, "session_expired");
  done("the session it had is over: 401, session_expired");
} else if (command === "delete") {
  const state = JSON.parse(readFileSync(STATE, "utf8"));
  await logIn(state);
  await api("DELETE", "/user/account", { expect: 204 });
  await api("GET", "/projects", { expect: [401, 403] });
  done("asked for the account's deletion, and reads nothing any more");
} else {
  throw new Error("say create, check, ended or delete");
}
