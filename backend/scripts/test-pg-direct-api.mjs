// Drive the backend's HTTP API end to end on each database driver, and compare
// every answer: DB_DRIVER=postgres on a stack without PostgREST, then the
// default driver on a stack with it.
//
//   npm run test:pg-direct:api --prefix backend
//   ... -- --auth=builtin         compare the two sign-ins instead: GoTrue, then
//                                 the built-in one with only Postgres running
//   ... -- --driver=postgres      one driver only, no comparison
//   ... -- --verbose              print every request
//   ... -- --routes               print each route's result
//
// Builds nothing: run `npm run build --prefix backend` first. The API runs as a
// deployment runs it (scripts/run-role.sh, its workers in threads), signing in
// through GoTrue, with files on disk and a model provider on loopback. Starts
// its own stack on ports from PG_DIRECT_TEST_PORT_BASE (default 29830) and
// deletes it. Exits non-zero if a flow fails, the server answers 5xx, a log
// names PostgREST, or the two drivers answer differently.
//
// With --auth=builtin an operator creates the accounts of both runs, and both
// sign-ins mail their links to a catcher in this process, so that one flow can
// take each of them through a sign-up, a reset and a change of address by mail.
//
// What the built-in sign-in does differently, on purpose. ANSWERS_THAT_DIFFER
// allows the first three; the others are asserted where they happen, for each:
//   - its accounts say that a new password, address or authenticator takes the
//     current password: GoTrue asks for less (a recent login, or nothing);
//   - its list of authenticators leaves out the kinds that Mike does not offer;
//   - a request with a session that was ended has a `code` beside its 401;
//   - a mailed link carries a token that its page posts, to a route of its own,
//     together with the new password. GoTrue's is used up by opening it, by a
//     mail scanner too, and comes back as a code for the browser that asked;
//   - a reset signs nobody in. GoTrue signs in whoever opens the link and lets
//     them choose the password then;
//   - a change of address is confirmed at the new one only, by whoever is
//     logged in to the account; the old one is told. GoTrue has both confirm;
//   - that an address belongs to someone else is said to its mailbox, and not to
//     the account that asked for it. GoTrue answers email_exists;
//   - a sign-up may be asked for again at once, and so may a reset. GoTrue has
//     people wait a minute, and answers 429 only where there is an account;
//   - without a mail server it has none of the above: the flows that only it has
//     assert what it refuses. Google, SAML and the first-run setup are covered by
//     providers.pgdirect.test.ts.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { docx, NO_MAIL, openApp, sleep, suspiciousLines, until } from "./lib/pg-direct-app.mjs";
import { differences, Person, Recorder, registeredRoutes, startModelProvider, totp, unordered } from "./lib/pg-direct-client.mjs";
import { startSmtpSink } from "./lib/smtp-sink.mjs";

const flag = (name) => process.argv.includes(`--${name}`);
const only = process.argv.find((argument) => argument.startsWith("--driver="))?.slice(9);
const drivers = only ? [only] : ["postgres", "supabase"];
/** Accounts come from an operator, not from sign-up; and the two sign-ins are compared. */
const provisioned = flag("auth=builtin");
const variants = provisioned
  ? [{ driver: "postgres", auth: "supabase" }, { driver: "postgres", auth: "builtin" }]
  : drivers.map((driver) => ({ driver, auth: "supabase" }));
const label = ({ driver, auth }) => (provisioned ? `AUTH_DRIVER=${auth}` : driver);
/** Between GoTrue and the built-in sign-in, on purpose. */
const ANSWERS_THAT_DIFFER = [
  // Tells the screens to ask for it.
  /^\.body\.user\.currentPasswordRequired: absent \| true$/,
  // Empty lists of factors that Mike does not offer.
  /^\.body\.(?:phone|webauthn|recovery_code): \[\] \| absent$/,
  // Supabase's client answers as if there had been no session at all.
  /^\.body\.code: absent \| "session_expired"$/,
];
const portBase = Number(process.env.PG_DIRECT_TEST_PORT_BASE ?? 29830);
const PASSWORD = "pg-direct Passw0rd!";
const MODEL = "claude-sonnet-5-5";
const AWKWARD = "awkward input";
const PAST_THE_END = "a page past the end is not answered";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

// The same bytes on both drivers, so their hashes can be compared.
const files = {
  lease: await docx("Lease agreement", "The term is five years.", "Rent is payable monthly."),
  leaseTwo: await docx("Lease agreement", "The term is seven years.", "Rent is payable quarterly."),
  notes: await docx("Meeting notes", "The tenant asked for a break clause."),
  template: await docx("Engagement letter", "Dear client,"),
};

/** Everything a person can do over HTTP that does not need a live model. */
async function runFlows({ app, api, model, mail, recorder, failures }) {
  let awkwardLog = [0, 0];
  const { sql } = app;
  const person = (name) => new Person(name, app.apiUrl, recorder);
  const say = (line) => console.log(`  ${line}`);

  /** One feature. A failure is reported and the next feature still runs. */
  async function flow(name, body) {
    recorder.flow = name;
    const from = recorder.entries.length;
    try {
      await body();
      say(`ok   ${name} (${recorder.entries.length - from} requests)`);
    } catch (error) {
      failures.push(`${name}: ${error.message}`);
      const where = error.stack?.split("\n").find((line) => line.includes("test-pg-direct-api"))?.match(/:(\d+):\d+/)?.[1];
      say(`FAIL ${name}${where ? ` (line ${where})` : ""}\n         ${error.message.split("\n").slice(0, 8).join("\n         ")}`);
    }
  }

  const email = (name) => `${name}@example.com`;
  // Better Auth's column says it; the built-in sign-in's own follows.
  const setConfirmed = (id, confirmed) => sql(app.auth === "builtin"
    ? `update auth.users set email_verified = ${confirmed} where id = $1`
    : `update auth.users set email_confirmed_at = ${confirmed ? "now()" : "null"} where id = $1`, [id]);
  const grant = (address) => app.bearerToken({ email: address, password: PASSWORD });
  /** `someone`, for requests that only one of two sign-ins has: they are in no comparison. */
  const aside = (someone) => Object.assign(new Person(someone.name, app.apiUrl, new Recorder()), { cookies: someone.cookies, bearer: someone.bearer });

  /** Sign up in the browser: an address first, then a password. Or be given an account, and log in. */
  async function signUp(name) {
    const someone = person(name);
    if (provisioned) {
      someone.id = await app.createAccount({ email: email(name), password: PASSWORD });
      await someone.post("/auth/login", { json: { email: email(name), password: PASSWORD } });
      await someone.post("/user/security/password-set");
      return someone;
    }
    const answer = await someone.post("/auth/signup", { json: { email: email(name) }, expect: 201 });
    assert.equal(answer.requiresEmailConfirmation, false);
    await someone.patch("/auth/password", { json: { password: PASSWORD } });
    await someone.post("/user/security/password-set");
    someone.id = answer.user.id;
    return someone;
  }

  /** Upload as the browser does: a session, a PUT to a signed URL, completion, then the worker. */
  async function upload(someone, purpose, destination, filename, content, { mime = DOCX } = {}) {
    const session = await someone.post("/upload-sessions", {
      json: { purpose, destination, files: [{ client_id: "one", filename, size_bytes: content.length }] },
      expect: 201,
      keep: ({ files: [file], ...rest }) => ({ ...rest, files: [{ ...file, upload: { ...file.upload, url: "<signed>" } }] }),
    });
    const [file] = session.files;
    await someone.put(file.upload.url, { body: content, headers: file.upload.headers });
    await someone.post(`/upload-sessions/${session.id ?? session.session?.id}/files/${file.id}/complete`, {
      json: {},
      expect: [200, 202],
      // The worker may have picked it up before this is answered.
      keep: (body) => JSON.parse(JSON.stringify(body).replace(/"status":"(uploaded|processing)"/g, '"status":"<accepted>"')),
    });
    const id = session.id ?? session.session.id;
    // Polled quietly: how often is not the driver's business.
    const finished = await until(`${filename} to be processed`, async () => {
      const response = await fetch(`${app.apiUrl}/upload-sessions/${id}`, { headers: someone.headers() });
      const state = await response.json();
      const [uploaded] = state.files;
      if (["failed", "error"].includes(uploaded.status)) throw new Error(`upload of ${filename} ended ${uploaded.status}: ${uploaded.error_code}`);
      return ["completed", "complete", "ready", "done"].includes(uploaded.status) && uploaded;
    });
    await someone.get(`/upload-sessions/${id}`);
    return finished.resource_id;
  }

  /** The body of a chat turn; the model provider answers "Reply with exactly: X" with X. */
  const turn = (content, { file, ...extra } = {}) => ({
    messages: [{ role: "user", content, ...(file ? { files: [file] } : {}) }],
    model: MODEL,
    ...extra,
  });

  /** Wait, unrecorded, until a job has brought `url` to a state that passes. */
  const settled = (someone, url, what, passes) =>
    until(what, async () => {
      const response = await fetch(new URL(url, app.apiUrl), { headers: someone.headers() });
      return response.ok && passes(await response.json());
    });

  const world = {};

  await flow("first-run setup and browser sign-in", async () => {
    let ada = person("ada");
    await ada.get("/user/profile", { expect: 401 });
    if (provisioned) {
      ada = await signUp("ada");
    } else {
      const options = await ada.get("/auth/options");
      assert.equal(options.setupRequired, true);
      const { user } = await ada.post("/auth/setup", { json: { email: email("ada"), password: PASSWORD }, expect: 201 });
      ada.id = user.id;
      assert.ok(ada.cookies.size > 0, "setup signs the first account in with cookies");
      await person("late").post("/auth/setup", { json: { email: email("late"), password: PASSWORD }, expect: 409 });
      assert.equal((await ada.get("/auth/options")).setupRequired, false);
    }
    await ada.get("/auth/session");
    await ada.post("/auth/logout", { json: {}, expect: 204 });
    await ada.get("/auth/session", { expect: 401 });
    await ada.post("/auth/login", { json: { email: email("ada"), password: "not the password" }, expect: [400, 401] });
    await ada.post("/auth/login", { json: { email: email("ada"), password: PASSWORD } });
    await ada.get("/auth/session");
    const foreign = person("ada");
    foreign.cookies = ada.cookies;
    foreign.origin = "https://elsewhere.example";
    await foreign.post("/user/profile", { expect: 403 });
    world.ada = ada;
  });

  await flow("sign-up, profile and settings", async () => {
    world.ben = await signUp("ben");
    const { ben } = world;
    await ben.post("/user/profile");
    const profile = await ben.get("/user/profile");
    assert.equal(profile.passwordSet ?? profile.hasPassword ?? profile.password_set ?? true, true);
    await ben.patch("/user/profile", { json: { displayName: "Ben Barrister", organisation: "Barrister & Co", tabularModel: MODEL, darkMode: true } });
    await ben.patch("/user/profile", { json: { nonsense: 1 }, expect: 400 });
    await ben.post("/user/onboarding", { json: { jurisdiction: "England and Wales", practiceSetting: "private_practice", professionalTitle: "Associate", practiceAreas: ["Real estate"] } });
    await ben.get("/user/profile");
    await ben.put("/user/custom-instructions", { json: { content: "Cite the clause number.\r\nBe brief." } });
    await ben.get("/user/custom-instructions");
    await ben.get("/user/response-style");
    await ben.put("/user/response-style", { json: { language: "en-GB" }, expect: [200, 400] });
    await ben.get("/user/web-search");
    await ben.get("/user/lookup?email=ada%40example.com");
    await ben.get("/user/lookup?email=nobody%40example.com");
    await ben.get("/user/lookup", { expect: 400 });
    const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    await ben.put("/user/profile/photo", { json: { data_url: pixel }, expect: [200, 400] });
    await ben.delete("/user/profile/photo");
    await ben.post("/auth/password-reset", { json: { email: email("ben") }, expect: 204 });
  });

  await flow("bearer token, and the profile the sign-up trigger writes", async () => {
    const cyd = person("cyd");
    cyd.id = await app.createAccount({ email: email("cyd"), password: PASSWORD, name: "Cyd Counsel" });
    cyd.origin = null;
    cyd.bearer = await grant(email("cyd"));
    const profile = await cyd.get("/user/profile");
    assert.equal(profile.displayName, "Cyd Counsel", "raw_user_meta_data reached the profile");
    await cyd.get("/auth/session", { expect: 401 });
    const bad = person("cyd");
    bad.bearer = `${cyd.bearer.slice(0, -4)}AAAA`;
    await bad.get("/user/profile", { expect: 401 });
    world.cyd = cyd;
  });

  await flow("second factor", async () => {
    world.mia = await signUp("mia");
    const { mia } = world;
    await mia.get("/auth/mfa/factors");
    await mia.patch("/user/security/mfa-login", { json: { enabled: true }, expect: 400 });
    const factor = await mia.post("/auth/mfa/enroll", {
      // The built-in sign-in asks for it; GoTrue has no use for it.
      json: { friendlyName: "Phone", currentPassword: PASSWORD },
      expect: 201,
      keep: ({ totp: _secret, ...rest }) => rest,
    });
    const { secret } = factor.totp;
    const challenge = await mia.post("/auth/mfa/challenge", { json: { factorId: factor.id }, keep: ({ expires_at: _at, ...rest }) => rest });
    await mia.post("/auth/mfa/verify", { json: { factorId: factor.id, challengeId: challenge.id, code: "000000" }, expect: [400, 401, 422] });
    await mia.post("/auth/mfa/verify", { json: { factorId: factor.id, challengeId: challenge.id, code: totp(secret) } });
    const assurance = await mia.get("/auth/mfa/assurance", { keep: ({ currentLevel, nextLevel }) => ({ currentLevel, nextLevel }) });
    assert.equal(assurance.currentLevel, "aal2");
    await mia.patch("/user/security/mfa-login", { json: { enabled: true } });
    await mia.get("/projects");

    // A second session has the password only.
    const elsewhere = person("mia elsewhere");
    await elsewhere.post("/auth/login", { json: { email: email("mia"), password: PASSWORD } });
    await elsewhere.get("/user/profile");
    await elsewhere.get("/auth/session");
    const refused = await elsewhere.get("/projects", { expect: 403 });
    assert.equal(refused.code, "mfa_verification_required");
    await elsewhere.delete("/user/account", { expect: 403 });
    const bearer = person("mia bearer");
    bearer.bearer = await grant(email("mia"));
    await bearer.get("/projects", { expect: 403 });
    // A code is good once; wait for the next one.
    await sleep(30_100 - (Date.now() % 30_000));
    await elsewhere.post("/auth/mfa/challenge-and-verify", { json: { factorId: factor.id, code: totp(secret) } });
    await elsewhere.get("/projects");
    await elsewhere.patch("/user/security/mfa-login", { json: { enabled: false } });
    await elsewhere.delete(`/auth/mfa/factors/${factor.id}`);
  });

  await flow("projects, folders and access", async () => {
    const { ben, cyd, ada } = world;
    const project = await ben.post("/projects", { json: { name: "Harbour lease", cm_number: "CM-1", practice: "Real estate" }, expect: 201 });
    world.project = project.id;
    await ben.post("/projects", { json: { name: "  " }, expect: 400 });
    const second = await ben.post("/projects", { json: { name: "Archive 100% _done_" }, expect: 201 });
    await ben.get("/projects");
    await ben.get("/projects?include=documents");
    await ben.get("/projects?limit=1&offset=0&sort_key=name&sort_direction=asc");
    await ben.get("/projects?limit=1&offset=1&sort_key=created&sort_direction=desc&scope=owned");
    await ben.get(`/projects?search=${encodeURIComponent("100% _")}`);
    await ben.get("/projects?view=summary");
    await ben.get("/projects?view=directory-search&search=lease");
    await ben.get("/projects?participating=true&workspace=personal");
    await ben.get("/projects/ids?search=harbour");
    await ben.get("/projects/filter-options");
    await ben.get(`/projects/${project.id}`);
    await ben.patch(`/projects/${project.id}`, { json: { name: "Harbour lease (2026)" } });

    const folder = await ben.post(`/projects/${project.id}/folders`, { json: { name: "Drafts" }, expect: 201 });
    const child = await ben.post(`/projects/${project.id}/folders`, { json: { name: "Old", parent_folder_id: folder.id }, expect: 201 });
    world.folder = folder.id;
    await ben.patch(`/projects/${project.id}/folders/${child.id}`, { json: { name: "Older" } });
    await ben.patch(`/projects/${project.id}/folders/${folder.id}`, { json: { parent_folder_id: child.id }, expect: 400 });
    await ben.post(`/projects/${project.id}/folder-paths/resolve`, { json: { base_folder_id: folder.id, segments: ["Scans", "2026"] } });
    await ben.get(`/projects/${project.id}/directory`);
    await ben.get(`/projects/${project.id}/directory?parent_folder_id=${folder.id}`);
    await ben.patch(`/projects/${project.id}/folders/${child.id}`, { json: { parent_folder_id: null } });
    await ben.delete(`/projects/${project.id}/folders/${child.id}`, { expect: 204 });
    await ben.delete(`/projects/${project.id}/folders/${child.id}`, { expect: 404 });

    // Nobody else sees it, until it is shared; then exactly as far as the role goes.
    await cyd.get(`/projects/${project.id}`, { expect: 404 });
    await cyd.patch(`/projects/${project.id}`, { json: { name: "Mine" }, expect: [403, 404] });
    await ben.post(`/projects/${project.id}/access`, { json: { email: email("cyd").toUpperCase(), role: "viewer" }, expect: 201 });
    await cyd.get(`/projects/${project.id}`, { keep: unordered });
    await cyd.get("/projects?scope=shared&limit=10");
    await cyd.post(`/projects/${project.id}/folders`, { json: { name: "Not allowed" }, expect: 403 });
    await cyd.get(`/projects/${project.id}/access`, { expect: 403 });
    await ada.get(`/projects/${project.id}`, { expect: 404 });
    await ben.post(`/projects/${project.id}/access`, { json: { email: email("cyd"), role: "editor" }, expect: 201 });
    await cyd.post(`/projects/${project.id}/folders`, { json: { name: "From Cyd" }, expect: 201 });
    await ben.get(`/projects/${project.id}/access`);
    await ben.get(`/projects/${project.id}/people`);
    await ben.delete(`/projects/${second.id}`, { expect: 204 });
    await ben.get(`/projects/${second.id}`, { expect: 404 });
  });

  await flow("documents: upload, versions, download, move, rename, delete", async () => {
    const { ben, cyd, ada, project, folder } = world;
    const lease = await upload(ben, "document_create", { scope: "project", project_id: project, folder_id: folder }, "lease.docx", files.lease);
    world.lease = lease;
    await ben.post("/single-documents/status", { json: { document_ids: [lease] }, expect: [200, 400] });
    await ben.get(`/single-documents/${lease}`);
    await ben.get(`/projects/${project}/documents`);
    const listed = await ben.get(`/single-documents/${lease}/versions`);
    const [first] = listed.versions ?? listed;
    const link = await ben.get(`/single-documents/${lease}/url`, { keep: ({ url: _url, ...rest }) => rest });
    // The signed link carries its own permission: no cookie, no token.
    const anyone = person("anyone");
    const downloaded = await anyone.get(link.url);
    assert.ok(downloaded.equals(files.lease), "the signed link serves the uploaded bytes");
    await anyone.get(`${link.url.slice(0, -3)}abc`, { expect: [400, 403, 404] });
    await ben.get(`/single-documents/${lease}/file`);
    await ben.get(`/single-documents/${lease}/display`, { expect: [200, 404], keep: (body) => (Buffer.isBuffer(body) ? "<file>" : body) });

    // Another version, by upload and by copying another document.
    await upload(ben, "document_version_create", { document_id: lease, filename: "lease v2.docx" }, "lease v2.docx", files.leaseTwo);
    const notes = await upload(ben, "document_create", { scope: "standalone" }, "notes.docx", files.notes);
    await ben.post(`/single-documents/${lease}/versions/from-document`, { json: { source_document_id: notes, filename: "from notes.docx" }, expect: 201 });
    const versions = await ben.get(`/single-documents/${lease}/versions`);
    assert.equal((versions.versions ?? versions).length, 3);
    await ben.patch(`/single-documents/${lease}/versions/${first.id}`, { json: { filename: "original.docx" } });
    await ben.delete(`/single-documents/${lease}/versions/${first.id}`, { expect: [200, 204] });
    await upload(ben, "document_version_replace", { document_id: lease, version_id: (versions.versions ?? versions).find((version) => version.id !== first.id).id }, "replaced.docx", files.template);

    await ben.patch(`/projects/${project}/documents/${lease}`, { json: { filename: "Harbour lease.docx" } });
    await ben.patch(`/projects/${project}/documents/${lease}/folder`, { json: { folder_id: null } });
    await ben.patch(`/projects/${project}/documents/${lease}/folder`, { json: { folder_id: folder } });
    await ben.patch(`/projects/${project}/documents/${lease}/folder`, { json: { folder_id: randomUUID() }, expect: 404 });
    await ben.post(`/projects/${project}/documents/${notes}`, { json: {}, expect: [200, 201] });
    await ben.post("/single-documents/download-zip", { json: { document_ids: [lease, notes] }, expect: [200, 202, 410], keep: (body) => (Buffer.isBuffer(body) ? "<zip>" : body) });
    await ben.get(`/projects/${project}/export`, { keep: ({ digest: _digest, manifest_sha256: _sha, ...rest }) => Object.keys(rest).sort() });

    // The boundaries, both ways.
    await cyd.get(`/single-documents/${lease}`);
    await ada.get(`/single-documents/${lease}`, { expect: [403, 404] });
    await ada.get(`/single-documents/${lease}/url`, { expect: 404 });
    await ada.delete(`/single-documents/${lease}`, { expect: [403, 404] });
    await ben.delete(`/projects/${project}/access/${encodeURIComponent(email("cyd"))}`, { expect: 204 });
    await cyd.get(`/single-documents/${lease}`, { expect: [403, 404] });
    await cyd.get(`/projects/${project}`, { expect: 404 });

    const doomed = await upload(ben, "document_create", { scope: "standalone" }, "doomed.docx", files.notes);
    const [{ storage_path: stored }] = await sql("select storage_path from public.document_versions where document_id = $1", [doomed]);
    assert.ok(existsSync(path.join(app.storage, stored)));
    await ben.delete(`/single-documents/${doomed}`, { expect: 204 });
    await ben.get(`/single-documents/${doomed}`, { expect: 404 });
    await until("the cleanup job to delete the file", () => !existsSync(path.join(app.storage, stored)));

    // A cancelled upload.
    const cancelled = await ben.post("/upload-sessions", {
      json: { purpose: "document_create", destination: { scope: "standalone" }, files: [{ client_id: "one", filename: "never.docx", size_bytes: 10 }] },
      expect: 201,
      keep: () => "<session>",
    });
    const id = cancelled.id ?? cancelled.session.id;
    await ben.post(`/upload-sessions/${id}/urls`, { json: {}, keep: () => "<urls>" });
    await ben.delete(`/upload-sessions/${id}`, { expect: 204 });
  });

  await flow("organizations: members, settings and invitations", async () => {
    const { ada, ben, cyd } = world;
    const org = await ada.post("/orgs", { json: { name: "Harbour Chambers" }, expect: 201 });
    world.org = org.id;
    await ada.post("/orgs", { json: { name: "" }, expect: 400 });
    await ada.get("/orgs");
    await ada.get(`/orgs/${org.id}`);
    await ada.patch(`/orgs/${org.id}`, { json: { name: "Harbour Chambers LLP" } });
    await ada.get(`/orgs/${org.id}/preferences`);
    await ada.patch(`/orgs/${org.id}/preferences`, { json: { quick_actions_visible: false, tabular_model: MODEL } });
    await ada.put(`/orgs/${org.id}/member-data-policy`, { json: { allow_member_exports: true, allow_member_deletes: false } });
    await ada.get(`/orgs/${org.id}/api-keys`);
    await ada.put(`/orgs/${org.id}/api-keys/claude`, { json: { api_key: "sk-ant-pg-direct-local" } });
    await ada.put(`/orgs/${org.id}/api-keys/openrouter/models`, { json: { model_ids: ["stub/one", "stub/two"] } });
    await ada.patch(`/orgs/${org.id}/api-keys/claude`, { json: { enabled: false } });
    await ada.put(`/orgs/${org.id}/api-keys/claude`, { json: { api_key: null } });
    const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    await ada.put(`/orgs/${org.id}/logo`, { json: { data_url: pixel } });
    await ada.get(`/orgs/${org.id}/logo`);
    await ada.delete(`/orgs/${org.id}/logo`);

    // An outsider sees nothing until the invitation is accepted.
    await cyd.get(`/orgs/${org.id}`, { expect: 404 });
    const invitation = await ada.post(`/orgs/${org.id}/invitations`, { json: { email: "Cyd@Example.com", role: "member" }, expect: 201 });
    await ada.post(`/orgs/${org.id}/invitations`, { json: { email: email("nobody"), role: "member" }, expect: 201 });
    const pending = await ada.get(`/orgs/${org.id}/invitations`);
    const nobody = pending.find((item) => item.email === email("nobody"));
    await ada.post(`/orgs/${org.id}/invitations/${nobody.id}/resend`);
    await ada.delete(`/orgs/${org.id}/invitations/${nobody.id}`, { expect: 204 });
    const forBen = await ada.post(`/orgs/${org.id}/invitations`, { json: { email: email("ben"), role: "admin" }, expect: 201 });
    await ben.get("/user/invitations");
    await ben.post(`/user/invitations/${invitation.id}/accept`, { expect: [403, 404] });
    await ben.post(`/user/invitations/${forBen.id}/decline`, { expect: [200, 204] });
    await cyd.get("/user/invitations");
    await cyd.post(`/user/invitations/${invitation.id}/accept`, { expect: [200, 201] });
    await cyd.post(`/user/invitations/${invitation.id}/accept`, { expect: [400, 404, 409] });
    await cyd.get(`/orgs/${org.id}`);
    await ada.get(`/orgs/${org.id}/members`);
    await cyd.patch(`/orgs/${org.id}`, { json: { name: "Mine now" }, expect: 403 });
    await cyd.post(`/orgs/${org.id}/invitations`, { json: { email: email("ben"), role: "member" }, expect: 403 });
    await ada.patch(`/orgs/${org.id}/members/${cyd.id}`, { json: { role: "admin" } });
    await ada.put(`/orgs/${org.id}/members/${cyd.id}/private-content-permission`, { json: { enabled: true }, expect: 204 });
    await ada.patch(`/orgs/${org.id}/members/${cyd.id}`, { json: { role: "member" } });
    await ada.patch(`/orgs/${org.id}/members/${ada.id}`, { json: { role: "member" }, expect: [400, 409] });
  });

  await flow("an unconfirmed address is granted nothing by email", async () => {
    const { ada, org, ben, project } = world;
    const una = await signUp("una");
    await ada.post(`/orgs/${org}/invitations`, { json: { email: email("una"), role: "member" }, expect: 201 });
    await ben.post(`/projects/${project}/access`, { json: { email: email("una"), role: "viewer" }, expect: 201 });
    await setConfirmed(una.id, false);
    assert.deepEqual(await una.get("/user/invitations"), []);
    const [{ id }] = await sql("select id from public.org_invitations where email = $1", [email("una")]);
    await una.post(`/user/invitations/${id}/accept`, { expect: [403, 404] });
    await una.get(`/projects/${project}`, { expect: 404 });
    assert.deepEqual(await una.get("/projects"), []);
    await setConfirmed(una.id, true);
    assert.equal((await una.get("/user/invitations")).length, 1);
    await una.get(`/projects/${project}`, { keep: unordered });
    world.una = una;
  });

  await flow("organization work: visibility, deletion and restoration", async () => {
    const { ada, cyd, org } = world;
    const open = await ada.post("/projects", { json: { name: "Open matter", org_id: org, visibility: "organization" }, expect: 201 });
    const closed = await ada.post("/projects", { json: { name: "Closed matter", org_id: org }, expect: 201 });
    world.openMatter = open.id;
    await cyd.get(`/projects/${open.id}`);
    await cyd.get(`/projects/${closed.id}`, { expect: 404 });
    await cyd.get(`/projects?workspace=${org}&limit=10`);
    await cyd.get(`/orgs/${org}/resources`, { expect: [200, 403] });
    await ada.get(`/orgs/${org}/resources`);

    // What an owner may do about a member's private work, and only with permission.
    const secret = await cyd.post("/projects", { json: { name: "Cyd's own", org_id: org }, expect: 201 });
    await ada.get(`/orgs/${org}/private-content`, { expect: [200, 403] });
    await ada.put(`/orgs/${org}/members/${ada.id}/private-content-permission`, { json: { enabled: true }, expect: 400 });
    await ada.get(`/orgs/${org}/private-content?limit=5&search=own`);
    await ada.post(`/orgs/${org}/private-content/project/${secret.id}/open`, { expect: 204 });
    await ada.get(`/projects/${secret.id}`);
    await cyd.post(`/orgs/${org}/private-content/project/${closed.id}/open`, { expect: 403 });
    await ada.delete(`/orgs/${org}/private-content/project/${secret.id}`, { expect: 204 });
    await ada.get(`/projects/${secret.id}`, { expect: 404 });

    // Deleting an organization takes everyone's access at once; restoring gives it back.
    const chat = await cyd.post("/chat/create", { json: { project_id: open.id }, expect: [200, 201] });
    await cyd.stream(`/projects/${open.id}/chat`, turn("Reply with exactly: For the organization", { chat_id: chat.id }));
    await cyd.delete(`/orgs/${org}`, { expect: 403 });
    await ada.delete(`/orgs/${org}`, { expect: 204 });
    await cyd.get(`/orgs/${org}`, { expect: 404 });
    assert.ok(!(await cyd.get("/orgs")).some((item) => item.id === org), "the deleted organization is still listed");
    await cyd.get(`/projects/${open.id}`, { expect: 404 });
    await cyd.get(`/projects/${secret.id}`, { expect: 404 });
    await cyd.get(`/chat/${chat.id}`, { expect: 404 });
    await cyd.get(`/projects?workspace=${org}&limit=10`, { expect: [400, 403, 404] });
    await ada.get(`/projects/${open.id}`, { expect: 404 });
    await cyd.get("/orgs/deleted");
    await ada.get("/orgs/deleted");
    await cyd.post(`/orgs/${org}/restore`, { expect: [403, 404] });
    await ada.post(`/orgs/${org}/restore`, { expect: [200, 204] });
    await cyd.get(`/projects/${open.id}`);
    await cyd.get(`/chat/${chat.id}`);
    world.cydSecret = secret.id;
  });

  await flow("a member leaves: handover, archive and recovery", async () => {
    const { ada, una, cyd, org } = world;
    const [{ id }] = await sql("select id from public.org_invitations where email = $1", [email("una")]);
    await una.post(`/user/invitations/${id}/accept`, { expect: [200, 201] });
    const matters = [];
    for (const name of ["First", "Second", "Third"]) {
      matters.push(await una.post("/projects", { json: { name: `${name} matter of Una`, org_id: org }, expect: 201 }));
    }
    await ada.get(`/orgs/${org}/members/${una.id}/handover`);
    await cyd.get(`/orgs/${org}/members/${una.id}/handover`, { expect: 403 });
    await ada.delete(`/orgs/${org}/members/${una.id}`, { expect: [200, 204] });
    await una.get(`/projects/${matters[0].id}`, { expect: 404 });
    await una.get(`/orgs/${org}`, { expect: 404 });
    // Everything one departure archived shares its times, so ids settle the order.
    const byTitle = (items) => [...items].sort((a, b) => a.title.localeCompare(b.title));
    await ada.get(`/orgs/${org}/departures`, { keep: ({ departures, ...rest }) => ({ ...rest, departures: departures.map((departure) => ({ ...departure, items: byTitle(departure.items) })) }) });
    await ada.get(`/orgs/${org}/archives?limit=10`, { keep: ({ items, ...rest }) => ({ ...rest, items: byTitle(items) }) });
    const archiveOf = async (matter) =>
      (await sql("select id from public.org_departure_archives where org_id = $1 and item_id = $2", [org, matter.id]))[0]?.id;
    await ada.post(`/orgs/${org}/archives/${await archiveOf(matters[0])}/recover`, { json: { assign_to: cyd.id }, expect: [200, 204] });
    await cyd.get(`/projects/${matters[0].id}`);
    await ada.post(`/orgs/${org}/archives/recover`, { json: { archive_ids: [await archiveOf(matters[1])], assign_to: ada.id } });
    await ada.delete(`/orgs/${org}/archives/${await archiveOf(matters[2])}`, { expect: 204 });
    await ada.post(`/orgs/${org}/archives/delete`, { json: { archive_ids: [randomUUID()] }, expect: [200, 404, 409] });
  });

  await flow("chats", async () => {
    const { ben, cyd, project, lease } = world;
    const first = await ben.post("/chat/create", { json: {}, expect: [200, 201] });
    const hello = await ben.stream("/chat", turn("Reply with exactly: Hello from the stub", { chat_id: first.id }));
    assert.match(hello.text, /Hello from the stub/);
    const read = await ben.get(`/chat/${first.id}`);
    assert.equal((read.messages ?? []).length, 2);
    await ben.stream("/chat", turn("Reply with exactly: A second chat"));
    await ben.stream(`/projects/${project}/chat`, turn("Reply with exactly: A project chat"));
    await ben.stream("/chat", turn("Reply with exactly: With a document", { project_id: project, file: { filename: "Harbour lease.docx", document_id: lease } }));
    await ben.get("/chat");
    const page = await ben.get("/chat?limit=1");
    const last = (page.items ?? page.chats ?? page)[0];
    await ben.get(`/chat?limit=2&before_updated_at=${encodeURIComponent(last.updated_at)}&before_id=${last.id}`);
    await ben.get("/chat?limit=2&offset=1&workspace=personal");
    await ben.get(`/projects/${project}/chats`);
    await ben.patch(`/chat/${first.id}`, { json: { title: "Renamed chat" } });
    await ben.patch(`/chat/${first.id}`, { json: { title: {} }, expect: 400 });
    await ben.patch(`/chat/${first.id}`, { json: { model: MODEL, reasoningLevel: "low" } });
    await cyd.get(`/chat/${first.id}`, { expect: 404 });
    await ben.post(`/chat/${first.id}/access`, { json: { email: email("cyd"), role: "viewer" }, expect: [200, 201] });
    await cyd.get(`/chat/${first.id}`);
    await cyd.patch(`/chat/${first.id}`, { json: { title: "Not mine" }, expect: [403, 404] });
    await ben.get(`/chat/${first.id}/access`);
    await ben.get(`/chat/${first.id}/people`);
    await cyd.post(`/chat/${first.id}/leave`, { expect: [200, 204] });
    await cyd.get(`/chat/${first.id}`, { expect: 404 });
    await ben.post(`/chat/${first.id}/access`, { json: { email: email("cyd"), role: "editor" }, expect: [200, 201] });
    await ben.delete(`/chat/${first.id}/access/${encodeURIComponent(email("cyd"))}`, { expect: [200, 204] });
    await cyd.get(`/chat/${first.id}`, { expect: 404 });
    await ben.get(`/chat/${first.id}/turn/${randomUUID()}/stream`, { expect: [204, 404] });
    await ben.post(`/chat/${first.id}/turn/${randomUUID()}/stop`, { expect: [204, 404] });
    await ben.delete(`/chat/${first.id}`, { expect: 204 });
    await ben.get(`/chat/${first.id}`, { expect: 404 });
  });

  await flow("tabular reviews", async () => {
    const { ben, cyd, ada, project, lease } = world;
    const columns = [
      { index: 0, name: "Term", prompt: "What is the term?" },
      { index: 1, name: "Rent", prompt: "How is rent paid?" },
    ];
    await ben.post("/tabular-review", { json: { title: "No model", document_ids: [lease], columns_config: columns }, expect: 400 });
    const review = await ben.post("/tabular-review", {
      json: { title: "Lease review", document_ids: [lease], columns_config: columns, project_id: project, model: MODEL },
      expect: 201,
    });
    const alone = await ben.post("/tabular-review", { json: { title: "Unfiled 50%_", document_ids: [], columns_config: [], model: MODEL }, expect: 201 });
    await ben.get("/tabular-review");
    await ben.get("/tabular-review?limit=1&offset=0&sort_key=title&sort_direction=asc");
    await ben.get(`/tabular-review?limit=5&search=${encodeURIComponent("50%_")}`);
    await ben.get(`/tabular-review?limit=5&project_id=${project}`);
    await ben.get("/tabular-review/ids?search=lease");
    await ben.get(`/tabular-review/creators?project_id=${project}`);
    await ben.get(`/tabular-review/history-status?ids=${review.id},${alone.id}`);
    await ben.post("/tabular-review/prompt", { json: { title: "Governing law", format: "text", tags: ["law"] } });

    const before = await ben.get(`/tabular-review/${review.id}`, { keep: unordered });
    const row = before.rows[0];
    await ben.post(`/tabular-review/${review.id}/generate`, { json: { expected_updated_at: "yesterday" }, expect: 400 });
    await ben.post(`/tabular-review/${review.id}/generate`, { json: { expected_updated_at: "2020-01-01T00:00:00Z" }, expect: 409 });
    await ben.stream(`/tabular-review/${review.id}/generate`, { expected_updated_at: before.review.updated_at });
    const after = await ben.get(`/tabular-review/${review.id}`, { keep: unordered });
    assert.deepEqual(after.cells.map((cell) => cell.status), ["done", "done"]);
    await ben.get(`/tabular-review/${review.id}?cell_revision=${encodeURIComponent(after.cell_revision ?? "0")}`);
    await ben.post(`/tabular-review/${review.id}/regenerate-cell`, { json: { row_id: row.id, column_index: 0 } });
    await ben.post(`/tabular-review/${review.id}/generate/stop`, { json: {}, expect: [200, 204, 404] });
    await ben.get(`/tabular-review/${review.id}/generate/stream`, { keep: () => "<events>" });
    await ben.stream(`/tabular-review/${review.id}/chat`, { messages: [{ role: "user", content: "Reply with exactly: Two columns" }], model: MODEL });
    const chats = await ben.get(`/tabular-review/${review.id}/chats`);
    const chat = (chats.items ?? chats.chats ?? chats)[0];
    await ben.get(`/tabular-review/${review.id}/chats/${chat.id}/messages`);
    await ben.patch(`/tabular-review/${review.id}/chats/${chat.id}`, { json: { title: "About columns" } });
    await ben.get(`/tabular-review/${review.id}/chats/${chat.id}/turn/${randomUUID()}/stream`, { expect: [204, 404] });
    await ben.post(`/tabular-review/${review.id}/chats/${chat.id}/turn/${randomUUID()}/stop`, { expect: [204, 404] });
    await ben.delete(`/tabular-review/${review.id}/chats/${chat.id}`, { expect: 204 });
    await ben.post(`/tabular-review/${review.id}/clear-cells`, { json: { row_ids: [row.id] }, expect: 204 });
    await ben.get(`/tabular-review/${review.id}`, { keep: unordered });

    // A project's review follows the project; one on its own is shared by itself.
    await cyd.get(`/tabular-review/${review.id}`, { expect: 404 });
    await ben.post(`/tabular-review/${review.id}/access`, { json: { email: email("cyd"), role: "viewer" }, expect: 409 });
    await ben.post(`/tabular-review/${alone.id}/access`, { json: { email: email("cyd"), role: "viewer" }, expect: 201 });
    await cyd.get(`/tabular-review/${alone.id}`);
    await cyd.patch(`/tabular-review/${alone.id}`, { json: { title: "Not mine" }, expect: 403 });
    await ada.get(`/tabular-review/${alone.id}`, { expect: 404 });
    await ben.get(`/tabular-review/${alone.id}/access`);
    await ben.get(`/tabular-review/${alone.id}/people`);
    await ben.delete(`/tabular-review/${alone.id}/access/${encodeURIComponent(email("cyd"))}`, { expect: 204 });
    await cyd.get(`/tabular-review/${alone.id}`, { expect: 404 });
    await ben.patch(`/tabular-review/${review.id}`, { json: { title: "Lease review (final)", columns_config: columns.slice(0, 1) } });
    await ben.delete(`/tabular-review/${alone.id}`, { expect: 204 });
    await ben.get(`/tabular-review/${alone.id}`, { expect: 404 });
    world.review = review.id;
  });

  await flow("library", async () => {
    const { ben, cyd } = world;
    const folder = await ben.post("/library/files/folders", { json: { name: "Precedents" }, expect: 201 });
    const child = await ben.post("/library/files/folders", { json: { name: "Old", parent_folder_id: folder.id }, expect: 201 });
    await ben.post("/library/nonsense/folders", { json: { name: "Nowhere" }, expect: [400, 404] });
    const kept = await upload(ben, "document_create", { scope: "library", library_kind: "file", folder_id: folder.id }, "precedent.docx", files.lease);
    const other = await upload(ben, "document_create", { scope: "library", library_kind: "template" }, "letter.docx", files.template);
    const spare = await upload(ben, "document_create", { scope: "library", library_kind: "file" }, "spare.docx", files.notes);
    await ben.get("/library/files?limit=10");
    await ben.get(`/library/files?limit=10&parent_folder_id=${folder.id}`);
    await ben.get("/library/files?view=search&search=preced&file_type=docx&sort_key=name&sort_direction=asc&limit=5");
    await ben.get("/library/files?view=search&limit=1&offset=1&sort_key=size");
    await ben.get("/library/templates?workspace=personal&limit=10");
    await ben.post("/library/files/levels", { json: { levels: [{ parentId: null, limit: 10 }, { parentId: folder.id, limit: 10 }] } });
    await ben.get("/library/files/filter-options");
    await ben.get("/library/files/ids?search=spare");
    await ben.get(`/library/files/folders/${folder.id}`);
    await ben.post("/library/files/folder-paths/resolve", { json: { base_folder_id: null, segments: ["Precedents", "New"] } });
    await ben.patch(`/library/files/folders/${child.id}`, { json: { name: "Older", parent_folder_id: null } });
    await ben.patch(`/library/files/documents/${kept}`, { json: { filename: "Lease precedent.docx" } });
    await ben.patch(`/library/files/documents/${kept}/folder`, { json: { folder_id: child.id } });
    await cyd.get(`/library/files/folders/${folder.id}`, { expect: 404 });
    await cyd.patch(`/library/files/documents/${kept}`, { json: { filename: "stolen.docx" }, expect: 404 });
    await ben.delete(`/library/files/folders/${folder.id}`, { expect: 204 });
    await ben.post("/library/files/documents/bulk-delete", { json: { ids: [spare] }, expect: [200, 204] });
    await ben.get("/library/files?view=search&limit=10");
    world.precedent = kept;
    world.letter = other;
  });

  await flow("skills, add-ons and quick actions", async () => {
    const { ben, cyd, org, lease } = world;
    const skill = await ben.post("/skills", {
      json: { metadata: { title: "Summarise a lease", type: "assistant", practice: "Real estate", language: "English" }, skill_md: "Summarise the lease." },
      expect: 201,
    });
    const tabular = await ben.post("/skills", {
      json: { metadata: { title: "Lease columns", type: "tabular" }, columns_config: [{ index: 0, name: "Term", prompt: "Term?" }] },
      expect: 201,
    });
    const team = await cyd.post("/skills", { json: { metadata: { title: "House style", type: "assistant" }, skill_md: "Be plain.", org_id: org, visibility: "organization" }, expect: 201 });
    await ben.post("/skills", { json: { metadata: { title: "Untyped" } }, expect: 400 });
    await ben.get("/skills");
    await ben.get("/skills?type=assistant");
    await ben.get("/skills?limit=1&offset=0&sort_key=name&sort_direction=asc&search=lease");
    await ben.get("/skills?limit=5&scope=owned&practice=Real%20estate&language=English");
    await cyd.get(`/skills?limit=5&scope=collaborative&workspace=${org}`);
    await ben.get("/skills/system");
    await ben.get("/skills/filter-options?type=assistant");
    await ben.get("/skills/ids?type=assistant&scope=owned");
    await ben.get(`/skills/${skill.id}`);
    await ben.patch(`/skills/${skill.id}`, { json: { metadata: { title: "Summarise any lease" }, skill_md: "Summarise the lease in five lines." } });
    await cyd.get(`/skills/${skill.id}`, { expect: 404 });
    await ben.post(`/skills/${skill.id}/share`, { json: { emails: [email("cyd")], role: "viewer" }, expect: 204 });
    await cyd.get(`/skills/${skill.id}`);
    await cyd.patch(`/skills/${skill.id}`, { json: { skill_md: "Mine" }, expect: [403, 404] });
    await ben.get(`/skills/${skill.id}/people`);
    const shares = await ben.get(`/skills/${skill.id}/shares`);
    const assets = await ben.post(`/skills/${skill.id}/assets/from-documents`, { json: { document_ids: [lease] }, expect: 201 });
    await ben.get(`/skills/${skill.id}/assets`);
    await ben.delete(`/skills/${skill.id}/assets/${(assets.items ?? assets)[0].id}`, { expect: 204 });
    await ben.post(`/skills/${skill.id}/open-source`, { json: {}, expect: 404 });

    const action = await ben.post("/quick-actions", { json: { skill_id: skill.id, surface: "app", name: "Summarise", prompt: "Go", sort_order: 1 }, expect: 201 });
    await ben.post("/quick-actions", { json: { skill_id: skill.id, surface: "fax", name: "No" }, expect: 400 });
    await ben.get("/quick-actions?surface=app&workspace=personal");
    await ben.patch(`/quick-actions/${action.id}`, { json: { enabled: false, sort_order: 2 } });
    await cyd.patch(`/quick-actions/${action.id}`, { json: { enabled: true }, expect: 404 });
    await ben.delete(`/quick-actions/${action.id}`, { expect: 204 });

    await ben.delete(`/skills/${skill.id}/shares/${(shares.items ?? shares.shares ?? shares)[0].id}`, { expect: 204 });
    await cyd.get(`/skills/${skill.id}`, { expect: 404 });
    await ben.delete(`/skills/${tabular.id}`, { expect: 204 });
    await cyd.delete(`/skills/${team.id}`, { expect: 204 });
    await ben.get("/skill-addons");
    await ben.get(`/skill-addons/${randomUUID()}`, { expect: 404 });
    await ben.post(`/skill-addons/${randomUUID()}/import`, { expect: 404 });
    await ben.get(`/skill-addons/${randomUUID()}/assets/${randomUUID()}/display`, { expect: 404 });
  });

  await flow("tracked changes the assistant proposes", async () => {
    const { ben, cyd, project } = world;
    const contract = await upload(ben, "document_create", { scope: "project", project_id: project }, "contract.docx", files.lease);
    const answer = await ben.stream(`/projects/${project}/chat`, turn("Change five to six and monthly to weekly in the attached contract", { file: { filename: "contract.docx", document_id: contract } }));
    assert.match(answer.text, /Changed\./);
    const edits = await sql("select id from public.document_edits where document_id = $1 order by deleted_text", [contract]);
    assert.equal(edits.length, 2, "both changes were recorded");
    const [first, second] = edits;
    await cyd.post(`/single-documents/${contract}/edits/${first.id}/accept`, { expect: 404 });
    const accepted = await ben.post(`/single-documents/${contract}/edits/${first.id}/accept`);
    await ben.get(accepted.download_url, { keep: () => "<file>" });
    await cyd.get(accepted.download_url, { expect: 404 });
    await ben.post(`/single-documents/${contract}/edits/${second.id}/reject`);
    await ben.get("/download/nonsense", { expect: [400, 404] });
    await ben.post(`/single-documents/${contract}/edits/${randomUUID()}/reject`, { expect: 404 });
    await ben.get(`/single-documents/${contract}/versions`);
    const [{ statuses }] = await sql("select array_agg(status order by status) as statuses from public.document_edits where document_id = $1", [contract]);
    assert.deepEqual(statuses, ["accepted", "rejected"]);
  });

  await flow("playbooks", async () => {
    const { ben, cyd, project } = world;
    const contract = (await sql("select d.id from public.documents d join public.document_versions v on v.document_id = d.id where v.filename = 'contract.docx' limit 1"))[0].id;
    await ben.get("/playbooks/configuration");
    const playbook = await ben.post("/playbooks", { json: { name: "Lease playbook", representedParty: "Tenant" }, expect: 201 });
    await ben.get("/playbooks");
    await ben.get(`/playbooks/${playbook.id}`);
    const rule = { id: "rule-1", name: "Term", concept: "The term of the lease", standard: { name: "Standard", criteria: "Three years or less", sampleClauses: [] } };
    await ben.put(`/playbooks/${playbook.id}`, { json: { content: { name: "Lease playbook", representedParty: "Tenant", topics: [{ id: "topic-1", name: "Term", rules: [rule] }] } } });
    await ben.put(`/playbooks/${playbook.id}`, { json: { content: { name: 5 } }, expect: 400 });
    await cyd.get(`/playbooks/${playbook.id}`, { expect: 404 });
    await ben.post(`/playbooks/${playbook.id}/share`, { json: { emails: [email("cyd")], role: "viewer" }, expect: 204 });
    await cyd.get(`/playbooks/${playbook.id}`);
    await ben.get(`/playbooks/${playbook.id}/people`);
    const shares = await ben.get(`/playbooks/${playbook.id}/shares`);
    await ben.delete(`/playbooks/${playbook.id}/shares/${(shares.shares ?? shares)[0].id}`, { expect: 204 });

    // A supporting document, by upload and as a copy.
    const staged = await ben.post(`/playbooks/${playbook.id}/sources/upload-url`, { json: { filename: "policy.docx", sizeBytes: files.notes.length }, expect: 201, keep: ({ contentType }) => ({ contentType }) });
    await ben.put(staged.uploadUrl, { body: files.notes, headers: { "Content-Type": staged.contentType } });
    const source = await ben.post(`/playbooks/${playbook.id}/sources`, { json: { storageKey: staged.storageKey, filename: "policy.docx" }, expect: 201 });
    await ben.post(`/playbooks/${playbook.id}/sources`, { json: { documentId: contract }, expect: 201 });
    await ben.get(`/playbooks/${playbook.id}/sources`);
    await ben.get(`/playbooks/${playbook.id}/sources/${source.id}/file`);
    await ben.delete(`/playbooks/${playbook.id}/sources/${source.id}`, { expect: 204 });

    // An imported playbook is compiled by a job.
    const upload = await ben.post("/playbooks/import/upload-url", { json: { filename: "house.docx", sizeBytes: files.lease.length }, expect: 201, keep: ({ contentType }) => ({ contentType }) });
    await ben.put(upload.uploadUrl, { body: files.lease, headers: { "Content-Type": upload.contentType } });
    const attempt = await ben.post("/playbooks/import", { json: { storageKey: upload.storageKey, filename: "house.docx", model: MODEL, name: "House" }, expect: 202 });
    await settled(ben, `/playbooks/imports/${attempt.id}`, "the playbook to be compiled", (state) => {
      if (state.status === "failed") throw new Error(`the import failed: ${JSON.stringify(state)}`);
      return !["pending", "queued", "running", "processing"].includes(state.status);
    });
    const imported = await ben.get(`/playbooks/imports/${attempt.id}`);
    await ben.get("/playbooks/imports");
    const importedId = imported.playbookId ?? imported.playbook?.id;
    await ben.get(`/playbooks/${importedId}/source`);
    await ben.get(`/playbooks/${importedId}`);

    // As is a review, whose findings become comments and tracked changes.
    const run = await ben.post(`/playbooks/${playbook.id}/review`, { json: { documentId: contract, model: MODEL, reviewScope: "issues" }, expect: 202 });
    await ben.post(`/playbooks/${playbook.id}/review`, { json: { documentId: "nope", model: MODEL }, expect: 400 });
    await until("the review to finish", async () => {
      const response = await fetch(`${app.apiUrl}/playbooks/runs/status?ids=${run.id}`, { headers: ben.headers() });
      const [state] = [await response.json()].flat().flatMap((body) => body.runs ?? body.items ?? body);
      if (state?.status === "failed") throw new Error(`the review failed: ${JSON.stringify(state)}`);
      return state?.status && !["pending", "queued", "running", "processing"].includes(state.status);
    });
    await ben.get(`/playbooks/runs/status?ids=${run.id}`);
    await ben.get(`/playbooks/${playbook.id}/runs`);
    await ben.get("/playbooks/runs");
    await ben.get("/playbooks/runs/history?limit=5");
    await ben.get(`/playbooks/runs/history?limit=5&before=${encodeURIComponent("2020-01-01T00:00:00.000001+00:00")}`);
    await cyd.delete(`/playbooks/runs/${run.id}`, { expect: 404 });
    await ben.delete(`/playbooks/runs/${run.id}`, { expect: 204 });
    await ben.delete(`/playbooks/${importedId}`, { expect: 204 });
    await ben.get(`/playbooks/${importedId}`, { expect: 404 });
    world.playbook = playbook.id;
    world.contract = contract;
    assert.ok(project);
  });

  await flow("Word chats", async () => {
    const { ben, cyd } = world;
    const documentId = randomUUID();
    const query = `document_id=${documentId}`;
    const answer = await ben.stream("/word-chat", turn("Reply with exactly: From Word", { document_id: documentId, document_name: "Letter.docx" }));
    assert.match(answer.text, /From Word/);
    await ben.post("/word-chat", { json: turn("Hello", { document_id: "not a uuid" }), expect: 400 });
    const list = await ben.get(`/word-chat?${query}`);
    const chat = (list.items ?? list.chats ?? list)[0];
    const read = await ben.get(`/word-chat/${chat.id}?${query}`);
    const reply = read.messages.find((message) => message.role === "assistant");
    await cyd.get(`/word-chat/${chat.id}?${query}`, { expect: 404 });
    await ben.patch(`/word-chat/${chat.id}/model?${query}`, { json: { model: MODEL }, expect: [200, 204] });
    await ben.patch(`/word-chat/${chat.id}/reasoning?${query}`, { json: { reasoningLevel: "low" }, expect: [200, 204] });
    await ben.put(`/word-chat/messages/${reply.id}/edits/0?${query}`, { json: { original_text: "Dear Sir", replacement_text: "Dear Madam", formats: ["bold"], apply_mode: "approval" } });
    await ben.patch(`/word-chat/messages/${reply.id}/edits/0?${query}`, { json: { apply_status: "applied", matched_occurrences: 1, applied_occurrences: 1 } });
    await ben.patch(`/word-chat/messages/${reply.id}/edits/0?${query}`, { json: { resolution_status: "accepted" } });
    await cyd.patch(`/word-chat/messages/${reply.id}/edits/0?${query}`, { json: { resolution_status: "rejected" }, expect: 404 });
    await ben.get(`/word-chat/${chat.id}?${query}`);
    await ben.get(`/word-chat/${chat.id}/turn/${randomUUID()}/stream?${query}`, { expect: 404 });
    await ben.post(`/word-chat/${chat.id}/turn/${randomUUID()}/stop?${query}`, { expect: 404 });
    await ben.post("/word-chat/tool-result", { json: { tool_call_id: randomUUID(), result: {} }, expect: 404 });
  });

  await flow("memory", async () => {
    const { ben, cyd, org, project, openMatter, ada } = world;
    // Whether the last conversation is still waiting to be read, or was, is a matter of timing.
    const untimed = { keep: ({ status: _, ...memory }) => memory };
    const start = await ben.get("/user/memory", untimed);
    const saved = await ben.put("/user/memory", { json: { content: "- Likes tables.\n", expected_revision: start.revision } });
    await ben.put("/user/memory", { json: { content: "- Stale.\n", expected_revision: start.revision }, expect: 409 });
    await ben.put("/user/memory", { json: { content: "- x\n" }, expect: 400 });
    await cyd.get(`/user/memory?workspace=${org}`);
    await ben.get(`/user/memory?workspace=${org}`, { expect: [400, 403, 404] });
    // What the earlier project chats left behind is still being curated.
    await ben.get(`/projects/${project}/memory`, { keep: (memory) => Object.keys(memory).sort() });
    const shared = await ada.get(`/projects/${openMatter}/memory`, untimed);
    await ada.put(`/projects/${openMatter}/memory`, { json: { content: "- The tenant is Harbour Ltd.\n", expected_revision: shared.revision } });
    await cyd.get(`/projects/${openMatter}/memory`, untimed);
    await cyd.put(`/projects/${openMatter}/memory`, { json: { content: "- Mine\n", expected_revision: shared.revision + 1 }, expect: [200, 403, 404] });
    await ada.patch(`/projects/${openMatter}/memory/settings`, { json: { enabled: false } });
    await ada.put(`/projects/${openMatter}/memory`, { json: { content: "- Off\n", expected_revision: 1 }, expect: 409 });
    await ada.patch(`/projects/${openMatter}/memory/settings`, { json: { enabled: true } });

    // A conversation that has gone quiet is curated by a job.
    await ben.stream("/chat", turn("Reply with exactly: Noted. I prefer short answers."));
    await settled(ben, "/user/memory", "the conversation to be remembered", (memory) => memory.revision > saved.revision);
    const learned = await ben.get("/user/memory", untimed);
    assert.match(learned.content, /Prefers short answers/);

    // Forgetting: what was said before it is not learned again, to the microsecond.
    await ben.delete("/user/memory");
    const forgotten = await ben.get("/user/memory", untimed);
    assert.equal(forgotten.content, "");
    await ben.patch("/user/memory/settings", { json: { enabled: false } });
    await ben.patch("/user/memory/settings", { json: { enabled: true } });
  });

  await flow("connectors and integrations", async () => {
    const { ben, cyd, ada } = world;
    await ben.get("/user/api-keys");
    await ben.put("/user/api-keys/openrouter", { json: { api_key: "sk-or-pg-direct-local" } });
    await ben.get("/user/api-keys");
    await ben.get("/models/openrouter");
    await ben.patch("/user/api-keys/openrouter", { json: { enabled: false } });
    await ben.put("/user/api-keys/openrouter", { json: { api_key: null } });
    for (const provider of ["openrouter", "vercel", "opencode-go", "bedrock", "xai", "custom"]) await ben.get(`/models/${provider}`, { expect: 422 });
    await ben.get("/models/ollama");
    await ben.get("/models/configured");

    // Adding one connects to it, and addresses on this machine are refused, so
    // the rows are written here and everything else goes over HTTP.
    await ben.post("/user/mcp-connectors", { json: { name: "Local", serverUrl: "https://127.0.0.1/mcp" }, expect: 400 });
    const own = {};
    for (const someone of [ben, cyd]) {
      const [{ id }] = await sql(
        `insert into public.user_mcp_connectors (user_id, name, transport, server_url, auth_type, enabled, tool_policy)
         values ($1, $2, 'streamable_http', 'https://mcp.invalid/mcp', 'none', true, '{}') returning id`,
        [someone.id, `${someone.name}'s connector`],
      );
      const [{ id: tool }] = await sql(
        `insert into public.user_mcp_connector_tools (connector_id, tool_name, openai_tool_name, description, input_schema)
         values ($1, 'search', $2, 'Search', '{"type":"object"}') returning id`,
        [id, `mcp_${someone.name}_search`],
      );
      own[someone.name] = { id, tool };
    }
    for (const [someone, other] of [[ben, cyd], [cyd, ben]]) {
      const { id, tool } = own[someone.name];
      const theirs = own[other.name];
      const listed = await someone.get("/user/mcp-connectors");
      assert.deepEqual((listed.connectors ?? listed).map((connector) => connector.id), [id]);
      await someone.get(`/user/mcp-connectors/${id}`);
      await someone.get(`/user/mcp-connectors/${theirs.id}`, { expect: 404 });
      await someone.patch(`/user/mcp-connectors/${theirs.id}`, { json: { name: "Taken" }, expect: [400, 404] });
      await someone.patch(`/user/mcp-connectors/${id}/tools/${tool}`, { json: { enabled: false } });
      await someone.patch(`/user/mcp-connectors/${theirs.id}/tools/${theirs.tool}`, { json: { enabled: false }, expect: [400, 404] });
    }
    await ben.patch(`/user/mcp-connectors/${own.ben.id}`, { json: { name: "Renamed", readOnly: true, bearerToken: "local-token" } });
    await ben.delete(`/user/mcp-connectors/${own.cyd.id}`, { expect: [204, 404] });
    await cyd.get(`/user/mcp-connectors/${own.cyd.id}`);
    await ben.delete(`/user/mcp-connectors/${own.ben.id}`, { expect: 204 });

    const state = "A".repeat(32);
    for (const provider of ["google-drive", "gmail", "google-calendar"]) {
      await ben.get(`/user/integrations/${provider}`);
      await ben.patch(`/user/integrations/${provider}`, { json: { enabled: "yes" }, expect: 400 });
      await ben.post(`/user/integrations/${provider}/oauth/cancel`, { json: { state }, expect: [204, 404, 503] });
      await ben.delete(`/user/integrations/${provider}`, { expect: [200, 204] });
    }
    await ben.get("/user/integrations/courtlistener");
    await ben.put("/user/integrations/courtlistener/token", { json: { token: "local-token" }, expect: [200, 204] });
    await ben.patch("/user/integrations/courtlistener", { json: { enabled: true } });
    await ben.delete("/user/integrations/courtlistener/token", { expect: [200, 204] });
    await ada.get(`/documents/${randomUUID()}`, { expect: [400, 404] });
  });

  await flow("audit history and usage", async () => {
    const { ada, ben, cyd, org } = world;
    // Two projects archived together differ by nothing but their ids.
    const history = { keep: (page, names) => unordered(JSON.parse(JSON.stringify(page).replace(/"item_id":"[^"]*"/g, '"item_id":"<item>"')), names) };
    await ben.get("/audit?page=1", history);
    for (const sort of ["created_at", "user_email", "title", "model"]) {
      await ben.get(`/audit?page=1&sort_by=${sort}&sort_dir=asc`, history);
      await ada.get(`/audit?page=1&org_id=${org}&sort_by=${sort}&sort_dir=desc`, history);
    }
    await ben.get("/audit?sort_by=password", { expect: 400 });
    await ben.get(`/audit?q=${encodeURIComponent("100%_lease")}&from=2020-01-01&to=2099-12-31&status=success&surface=assistant`);
    // The application does not answer a page past the end; it is the same on
    // both drivers and not theirs to change.
    await ben.get("/audit?page=9000", { expect: 500, note: PAST_THE_END });
    await ada.get(`/audit?org_id=${org}&username=cyd`, history);
    await ada.get(`/audit?org_id=${org}&actor_user_id=${cyd.id}`, history);
    await ada.get(`/audit/actors?org_id=${org}`);
    await cyd.get(`/audit?org_id=${org}`, { expect: 403 });
    // How often a job asked the model depends on how the jobs fell; what they cost is added up the same way.
    // Counts are written in batches, five seconds apart.
    await sleep(6_000);
    const figures = { keep: (usage) => JSON.parse(JSON.stringify(usage).replace(/":\d+/g, '":0')) };
    await ben.get("/usage", figures);
    await ben.get("/usage?from=2020-01-01&to=2020-02-01");
    await ben.get("/usage?from=2020-01-01&to=2030-02-01", { expect: 400 });
    await ada.get(`/usage?org_id=${org}`, figures);
    await cyd.get(`/usage?org_id=${org}`, figures);
    await ben.get(`/usage?org_id=${org}`, { expect: [403, 404] });
  });

  await flow("exports", async () => {
    const { ben, cyd, ada, org, contract } = world;
    const contents = ({ api_key_usage: usage, ...rest }, names) => ({ ...unordered(rest, names), ...(usage ? { api_key_usage: [...new Set(usage.map((row) => row.surface))].sort() } : {}) });
    const build = async (someone, type, params) => {
      const { export_id: id } = await someone.post("/user/exports", { json: { type, params }, expect: 202 });
      await settled(someone, `/user/exports/${id}`, `the ${type} export`, (state) => {
        if (state.status === "failed") throw new Error(`the ${type} export failed: ${JSON.stringify(state)}`);
        return state.status === "done";
      });
      await someone.get(`/user/exports/${id}`, { keep: ({ status, parts }) => ({ status, parts: parts?.length }) });
      return { id, body: await someone.get(`/user/exports/${id}/download`, { keep: (body) => (Buffer.isBuffer(body) ? "<archive>" : typeof body === "string" ? body.split("\n").length : contents(body)) }) };
    };
    for (const type of ["account", "chats", "tabular-reviews", "projects", "library", "playbooks", "skills", "memory-zip"]) await build(ben, type, {});
    const everything = await build(ben, "everything-zip", {});
    await build(ben, "documents-zip", { document_ids: [contract] });
    for (const sort_by of ["created_at", "model"]) await build(ben, "audit-csv", { sort_by, sort_dir: "asc" });
    await build(ada, "audit-csv", { org_id: org, sort_by: "user_email" });
    await cyd.post("/user/exports", { json: { type: "audit-csv", params: { org_id: org } }, expect: 403 });
    await build(cyd, "chats", { workspace: org });
    await ben.post("/user/exports", { json: { type: "secrets" }, expect: 400 });
    await cyd.get(`/user/exports/${everything.id}`, { expect: 404 });
    await cyd.get(`/user/exports/${everything.id}/download`, { expect: 404 });
  });

  // Whatever these are answered, both drivers have to answer it alike: an
  // empty id in a list, a page size that is no number, a NUL character, and
  // characters that mean something in a PostgREST URL.
  await flow(AWKWARD, async () => {
    const quietUntil = api.text().length;
    const { ben, ada, cyd, org, project, review } = world;
    const any = { expect: Array.from({ length: 400 }, (_, index) => 200 + index), keep: unordered };
    const lists = (value) => [
      ["get", `/tabular-review/history-status?ids=${value}`],
      ["get", `/playbooks/runs/status?ids=${value}`],
      ["get", `/orgs/${org}/members/${cyd.id}/handover?departing_user_ids=${value}`],
      ["post", "/single-documents/status", { document_ids: value.split(",") }],
      ["post", "/single-documents/download-zip", { document_ids: value.split(","), folder_ids: value.split(",") }],
      ["post", "/library/files/documents/bulk-delete", { ids: value.split(",") }],
      ["post", `/tabular-review/${review}/clear-cells`, { row_ids: value.split(",") }],
      ["post", "/tabular-review", { title: "Awkward", document_ids: value.split(","), columns_config: [], model: MODEL }],
      ["post", "/library/files/levels", { levels: [{ parentId: value, limit: "x" }] }],
    ];
    const as = async (someone, requests) => {
      for (const [method, url, json] of requests) await someone[method](url, { ...any, json, note: JSON.stringify(json) });
    };
    for (const value of ["", ",", "not-a-uuid"]) await as(ben, lists(value));
    await as(ada, [["get", `/orgs/${org}/members/${cyd.id}/handover?departing_user_ids=`]]);
    await as(ada, [["post", `/orgs/${org}/archives/recover`, { archive_ids: [""], assign_to: "" }]]);

    const pages = "limit=many&offset=few&page=x";
    await as(ben, ["/projects", "/projects?view=summary", "/tabular-review", "/skills", "/library/files", "/library/files?view=search", "/chat", "/audit", "/playbooks/runs/history", `/word-chat?document_id=${randomUUID()}`].map((url) => ["get", `${url}${url.includes("?") ? "&" : "?"}${pages}`]));
    await as(ada, [["get", `/orgs/${org}/archives?${pages}`], ["get", `/orgs/${org}/private-content?${pages}`]]);
    await as(ben, ["-1", "0", "1e9", "99999999999999999999"].map((offset) => ["get", `/projects?limit=5&offset=${offset}`]));

    const skill = await ben.post("/skills", { json: { metadata: { title: "Awkward", type: "assistant" }, skill_md: "Read it." }, expect: 201 });
    for (const text of ["\u0000", "a\u0000b", "*", "a,b", '(")', "\\", "%_", "'; --", "é\u{1F600}"]) {
      const q = encodeURIComponent(text);
      await as(ben, [
        ["get", `/user/lookup?email=${q}@example.com`],
        ["get", `/projects?limit=5&search=${q}`],
        ["get", `/projects/ids?search=${q}`],
        ["get", `/projects?view=directory-search&search=${q}`],
        ["get", `/tabular-review?limit=5&search=${q}`],
        ["get", `/skills?limit=5&search=${q}&practice=${q}`],
        ["get", `/library/files?view=search&search=${q}&file_type=${q}`],
        ["get", `/audit?q=${q}&action=${q}`],
        ["get", `/chat/${q}`],
        ["get", `/projects/${q}`],
        ["get", `/single-documents/${q}`],
        ["post", `/projects/${project}/folders`, { name: text }],
        ["post", `/projects/${project}/access`, { email: `${text}@example.com`, role: "viewer" }],
        ["post", `/playbooks/${world.playbook}/share`, { emails: [`${text}@example.com`], role: "viewer" }],
        ["post", `/skills/${skill.id}/share`, { emails: [`${text}@example.com`], role: "viewer" }],
        ["patch", "/user/profile", { displayName: text }],
        ["put", "/user/custom-instructions", { content: text }],
      ]);
      await as(ada, [["get", `/audit?org_id=${org}&username=${q}`]]);
    }
    awkwardLog = [quietUntil, api.text().length];
  });

  await flow("remaining account routes", async () => {
    const { ben, cyd } = world;
    const fay = await signUp("fay");
    if (!provisioned) await fay.patch("/auth/email", { json: { email: "Fay.New@example.com" } });
    // There is no mail to follow a link in, so the change is confirmed here.
    if (app.auth === "builtin") await app.authAdmin(["set-email", email("fay"), "Fay.New@example.com", "--confirmed"]);
    else await app.gotrue(`/admin/users/${fay.id}`, { method: "PUT", json: { email: "fay.new@example.com", email_confirm: true } });
    const [{ email: address }] = await sql("select email from public.user_profiles where user_id = $1", [fay.id]);
    assert.equal(address, "fay.new@example.com", "the profile follows a changed address");
    await fay.get("/auth/session");
    await fay.patch("/auth/password", { json: { password: "short" }, expect: [400, 422] });
    if (!provisioned) {
      await fay.post("/auth/oauth", { json: { provider: "carrier pigeon" }, expect: 400 });
      await fay.post("/auth/exchange", { json: { code: "not-a-code" }, expect: 404 });
      const addin = person("Word add-in");
      addin.origin = "https://localhost:3200";
      await addin.post("/auth/handoff", { json: { ticket: "A".repeat(43), requestId: randomUUID() }, expect: 400 });
    }
    await fay.put("/user/web-search", { json: { enabled: true, claude: "provider", openai: "provider", other: "off" } });
    await fay.get("/user/web-search");
    await fay.get("/health");
    await fay.get("/manifest-signing-key", { expect: [200, 404], keep: () => "<key>" });

    // Consent screens belong to other companies: only the refusals are ours.
    await ben.get("/user/mcp-connectors/oauth/callback?state=x&error=access_denied", { expect: 303 });
    await ben.get("/user/mcp-connectors/oauth/finish?state=x&error=access_denied", { expect: [200, 303, 400] });
    await ben.post(`/user/mcp-connectors/${randomUUID()}/oauth/start`, { expect: [400, 404] });
    await ben.post(`/user/mcp-connectors/${randomUUID()}/refresh-tools`, { expect: [400, 404] });
    for (const provider of ["google-drive", "gmail", "google-calendar"]) {
      await ben.get(`/user/integrations/${provider}/oauth/callback?state=x&error=access_denied`, { expect: 303 });
      await ben.get(`/user/integrations/${provider}/oauth/finish?state=x&error=access_denied`, { expect: [200, 303, 400] });
      await ben.post(`/user/integrations/${provider}/oauth/start`, { json: {}, expect: [400, 409, 503] });
      await ben.patch(`/user/integrations/${provider}/tools/search`, { json: { enabled: "yes" }, expect: 400 });
    }
    await ben.post("/user/integrations/google-drive/picker-session", { json: {}, expect: [400, 404, 409, 503] });
    assert.ok(cyd);
  });

  await flow("deleting everything of one kind", async () => {
    const { ada, org } = world;
    const dot = await signUp("dot");
    const fill = async (workspace) => {
      const inside = workspace ? { org_id: workspace } : {};
      await dot.post("/chat/create", { json: inside, expect: [200, 201] });
      await dot.post("/projects", { json: { name: "Doomed", ...inside }, expect: 201 });
      await dot.post("/tabular-review", { json: { title: "Doomed", document_ids: [], columns_config: [], model: MODEL, ...inside }, expect: 201 });
      await dot.post("/skills", { json: { metadata: { title: "Doomed", type: "assistant" }, skill_md: "x", ...inside }, expect: 201 });
      await dot.post("/playbooks", { json: { name: "Doomed", ...(workspace ? { workspace } : {}) }, expect: 201 });
    };
    await fill();
    await upload(dot, "document_create", { scope: "library", library_kind: "file" }, "doomed.docx", files.notes);
    for (const kind of ["chats", "tabular-reviews", "projects", "library", "playbooks", "skills"]) await dot.delete(`/user/${kind}`);
    await dot.delete("/user/memories", { expect: 204 });
    for (const url of ["/chat", "/projects", "/tabular-review", "/playbooks", "/library/files?view=search&limit=5", "/skills?limit=5&scope=owned"]) await dot.get(url);
    await fill();
    await dot.delete("/user/data");
    await dot.get("/projects");

    // In an organization: a member only if its owners allow it, an owner for everyone.
    const invitation = await ada.post(`/orgs/${org}/invitations`, { json: { email: email("dot"), role: "member" }, expect: 201 });
    await dot.post(`/user/invitations/${invitation.id}/accept`, { expect: [200, 201] });
    await fill(org);
    await dot.delete(`/user/chats?workspace=${org}`, { expect: 403 });
    await dot.delete(`/orgs/${org}/data/chats`, { expect: 403 });
    for (const kind of ["chats", "tabular-reviews", "projects", "memories", "playbooks"]) await ada.delete(`/orgs/${org}/data/${kind}`, { expect: 204 });
    await ada.delete(`/orgs/${org}/data/nonsense`, { expect: 404 });
    await dot.get(`/projects?workspace=${org}&limit=5`);
    world.dot = dot;
  });

  await flow("deleting an account", async () => {
    const { ben, ada, org } = world;
    const eve = await signUp("eve");
    const invitation = await ada.post(`/orgs/${org}/invitations`, { json: { email: email("eve"), role: "member" }, expect: 201 });
    await eve.post(`/user/invitations/${invitation.id}/accept`, { expect: [200, 201] });
    const project = await eve.post("/projects", { json: { name: "Eve's matter" }, expect: 201 });
    await eve.post(`/projects/${project.id}/access`, { json: { email: email("ben"), role: "editor" }, expect: 201 });
    await ben.post(`/projects/${world.project}/access`, { json: { email: email("eve"), role: "editor" }, expect: 201 });
    const document = await upload(eve, "document_create", { scope: "project", project_id: project.id }, "eve.docx", files.notes);
    await eve.stream("/chat", turn("Reply with exactly: Goodbye"));
    await eve.post("/skills", { json: { metadata: { title: "Eve's skill", type: "assistant" }, skill_md: "x" }, expect: 201 });
    const stored = (await sql("select storage_path from public.document_versions where document_id = $1", [document])).map((row) => row.storage_path);

    // Someone who is an organization's only owner has to hand it over first.
    const blocked = await ada.delete("/user/account", { expect: 409 });
    assert.equal(blocked.code, "org_successor_required");
    await eve.delete("/user/account", { expect: 204 });
    await until("the account to be gone", async () => (await sql("select 1 from auth.users where id = $1", [eve.id])).length === 0);
    await until("its files to be gone", () => stored.every((file) => !existsSync(path.join(app.storage, file))));
    await eve.get("/projects", { expect: 401 });
    await ben.get(`/projects/${project.id}`, { expect: 404 });
    await ben.get(`/projects/${world.project}/access`);
    await person("eve").post("/auth/login", { json: { email: email("eve"), password: PASSWORD }, expect: [400, 401] });

    // Nothing in the database still names the person, but for the records kept on purpose.
    const columns = await sql(
      `select table_name, column_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
       where table_schema = 'public' and table_type = 'BASE TABLE' and c.data_type in ('uuid', 'text') order by 1, 2`,
    );
    const left = [];
    for (const { table_name: table, column_name: column } of columns) {
      const [{ count }] = await sql(`select count(*)::int as count from public."${table}" where "${column}"::text = any($1)`, [[eve.id, email("eve")]]);
      if (count > 0) left.push(`${table}.${column}: ${count}`);
    }
    recorder.add({ who: "database", method: "ROWS", url: "/of-a-deleted-account", status: 0, type: "sql", body: left });
    say(`     rows that still name a deleted account: ${left.join(", ") || "none"}`);
  });

  if (provisioned) {
    /**
     * Open a mailed link as the browser that asked for it does. GoTrue uses it
     * up when it is opened and hands the web app a code, or, for the first of
     * the two that a change of address takes, a sentence.
     */
    const openGotrueLink = async (someone, { link }) => {
      // The stack's gateway wants a key of everybody.
      const opened = await fetch(link, { redirect: "manual", headers: { apikey: app.settings.SUPABASE_PUBLISHABLE_KEY } });
      await opened.body?.cancel();
      assert.equal(opened.status, 303, "GoTrue's link opens the web app");
      const code = new URL(opened.headers.get("location")).searchParams.get("code");
      if (code) await aside(someone).post("/auth/exchange", { json: { code } });
    };
    const builtin = app.auth === "builtin";

    await flow("a sign-up, a reset and a new address, by mail", async () => {
      const { ada, org } = world;
      const noa = person("noa");
      const elsewhere = person("noa elsewhere");
      const password = "another Passw0rd!";
      const login = (someone, address, its, expect = 200) => someone.post("/auth/login", { json: { email: address, password: its }, expect });
      await noa.get("/auth/options");
      const { id: invitation } = await ada.post(`/orgs/${org}/invitations`, { json: { email: email("noa"), role: "member" }, expect: 201 });

      // The same answer for an address nobody has and for one of an account.
      for (const address of [email("noa"), email("ada")]) {
        const { user, ...answer } = await person("stranger").post("/auth/signup", {
          json: { email: address },
          expect: 201,
          // The account's own from GoTrue where it has just made one; otherwise nobody's.
          keep: ({ user: { id: _id, ...its }, ...rest }) => ({ ...rest, user: its }),
        });
        assert.deepEqual([answer, user.email], [{ requiresEmailConfirmation: true }, address]);
      }
      await noa.post("/auth/signup", { json: { email: "noa@mailinator.com" }, expect: 400 });
      await login(noa, email("noa"), PASSWORD, 400);
      assert.equal((await sql("select email_confirmed_at from auth.users where email = $1", [email("noa")]))[0].email_confirmed_at, null);

      if (builtin) {
        const { token } = await mail.waitFor(email("noa"));
        await aside(noa).post("/auth/signup/confirm", { json: { token, password: PASSWORD } });
        assert.match((await mail.waitFor(email("ada"))).subject, /already have/);
      } else {
        // Its link works only in the browser that asked, and it lets that ask again after a minute.
        await sql("update auth.users set confirmation_sent_at = now() - interval '2 minutes' where email = $1", [email("noa")]);
        const after = mail.messages.length;
        await aside(noa).post("/auth/signup", { json: { email: email("noa") }, expect: 201 });
        await openGotrueLink(noa, await mail.waitFor(email("noa"), "", { after }));
        await aside(noa).patch("/auth/password", { json: { password: PASSWORD } });
      }
      await noa.get("/auth/session");
      await noa.post("/user/security/password-set");
      await noa.get("/user/profile");
      // Confirmed by the mailbox, so what was sent to the address is there.
      assert.deepEqual((await noa.get("/user/invitations")).map(({ id }) => id), [invitation]);
      await noa.post(`/user/invitations/${invitation}/accept`, { expect: [200, 201] });

      await login(elsewhere, email("noa"), PASSWORD);
      await person("stranger").post("/auth/password-reset", { json: { email: email("nobody") }, expect: 204 });
      let after = mail.messages.length;
      await noa.post("/auth/password-reset", { json: { email: email("noa") }, expect: 204 });
      const reset = await mail.waitFor(email("noa"), "", { after });
      if (builtin) {
        await aside(noa).post("/auth/password-reset/confirm", { json: { token: reset.token, password }, expect: 204 });
      } else {
        await openGotrueLink(noa, reset);
        await aside(noa).patch("/auth/password", { json: { password, signOut: true } });
      }
      await elsewhere.get("/user/profile", { expect: 401 });
      await login(noa, email("noa"), PASSWORD, 400);
      await login(noa, email("noa"), password);

      after = mail.messages.length;
      const { user: asked } = await noa.patch("/auth/email", { json: { email: email("noa.new"), currentPassword: password } });
      assert.deepEqual([asked.email, asked.pendingEmail], [email("noa"), email("noa.new")]);
      await noa.get("/auth/session");
      await login(elsewhere, email("noa.new"), password, 400);
      const messages = await Promise.all([email("noa"), email("noa.new")].map((address) => mail.waitFor(address, "", { after })));
      if (builtin) {
        assert.equal(messages[0].token, null, "the old address is told, and given nothing to use");
        await aside(noa).post("/auth/email/confirm", { json: { token: messages[1].token } });
      } else {
        for (const message of messages) await openGotrueLink(noa, message);
      }
      const { user: changed } = await noa.get("/auth/session");
      assert.deepEqual([changed.email, changed.pendingEmail], [email("noa.new"), null]);
      await login(elsewhere, email("noa"), password, 400);
      await login(elsewhere, email("noa.new"), password);
      await elsewhere.get(`/orgs/${org}`);

      // An address that is somebody else's.
      const taken = { email: email("ada"), currentPassword: password };
      if (!builtin) assert.equal((await aside(noa).patch("/auth/email", { json: taken, expect: 422 })).code, "email_exists");
      else {
        after = mail.messages.length;
        assert.equal((await aside(noa).patch("/auth/email", { json: taken })).user.pendingEmail, email("ada"));
        assert.equal((await mail.waitFor(email("ada"), "", { after })).token, null);
      }
    });
  }

  // Last, so that every flow above meets the same database in both runs.
  if (app.auth === "builtin") {
    await flow("what a link of the built-in sign-in does not do", async () => {
      const { ada } = world;
      const nia = person("nia");
      const [address, password] = [email("nia"), "another Passw0rd!"];
      const spent = async (someone, url, json) => assert.equal((await someone.post(url, { json, expect: 403 })).code, "otp_expired", url);
      const next = async (someone, method, url, json, status, to, subject) => {
        const after = mail.messages.length;
        await someone[method](url, { json, expect: status });
        return mail.waitFor(to, subject, { after });
      };

      // The operator made it, with a password but no proof of the address. It is
      // somebody's, who may not read that mailbox: the operator says, not a link.
      const olga = person("olga");
      const made = { email: email("olga"), password: PASSWORD };
      await app.createAccount({ ...made, confirmed: false });
      assert.equal((await olga.post("/auth/login", { json: made, expect: 403 })).code, "account_not_confirmed");
      for (const [url, status] of [["/auth/signup", 201], ["/auth/password-reset", 204]]) {
        const notice = await next(olga, "post", url, { email: made.email }, status, made.email);
        assert.deepEqual([notice.token, notice.link], [null, null], `${url} mails it no link`);
      }
      assert.match(await app.authAdmin(["list", "--unconfirmed"]), new RegExp(`\\t${made.email}\\tunconfirmed\\t`));
      await app.authAdmin(["confirm", made.email]);
      await olga.post("/auth/login", { json: made });

      const first = await next(nia, "post", "/auth/signup", { email: address }, 201, address);
      assert.match(await app.authAdmin(["list"]), new RegExp(`\\t${address}\\tsigning up\\t`));
      const { token, link } = await next(nia, "post", "/auth/signup", { email: address }, 201, address);
      assert.ok(link.startsWith("http://localhost:3000/signup/password#token="), "it opens the configured web app");
      await spent(nia, "/auth/signup/confirm", { token: first.token, password });
      await spent(ada, "/auth/email/confirm", { token });
      // Opening it asks the server nothing it would be used up by.
      await nia.get(`/auth/signup/confirm?token=${token}`, { expect: 404 });
      assert.equal((await nia.post("/auth/signup/confirm", { json: { token, password: "short" }, expect: 400 })).code, "password_too_short");
      const answers = await Promise.all(Array.from({ length: 5 }, () =>
        person("nia many").request("POST", "/auth/signup/confirm", { json: { token, password }, expect: [200, 403] })));
      assert.equal(answers.filter(({ user }) => user).length, 1, "used once, whoever is first");
      await nia.post("/auth/login", { json: { email: address, password: PASSWORD }, expect: 400 });
      await nia.post("/auth/login", { json: { email: address, password } });

      // With an authenticator, a reset is no way around it, and no end of it.
      const factor = await nia.post("/auth/mfa/enroll", { json: { friendlyName: "Phone", currentPassword: password }, expect: 201 });
      await nia.post("/auth/mfa/challenge-and-verify", { json: { factorId: factor.id, code: totp(factor.totp.secret) } });
      await nia.patch("/user/security/mfa-login", { json: { enabled: true } });
      const bearer = Object.assign(person("nia bearer"), { bearer: await app.bearerToken({ email: address, password }) });
      const change = await next(nia, "patch", "/auth/email", { email: email("nia.new"), currentPassword: password }, 200, email("nia.new"));
      const forgotten = await next(person("anyone"), "post", "/auth/password-reset", { email: address }, 204, address);
      await spent(ada, "/auth/email/confirm", { token: change.token });
      await nia.post("/auth/password-reset/confirm", { json: { token: forgotten.token, password: PASSWORD }, expect: 204 });
      await spent(nia, "/auth/password-reset/confirm", { token: forgotten.token, password: PASSWORD });
      for (const someone of [nia, bearer]) await someone.get("/user/profile", { expect: 401 });
      await nia.post("/auth/login", { json: { email: address, password: PASSWORD } });
      assert.equal((await nia.get("/projects", { expect: 403 })).code, "mfa_verification_required");
      assert.deepEqual((await nia.get("/auth/mfa/factors")).totp.map(({ id }) => id), [factor.id]);
      await nia.post("/auth/email/confirm", { json: { token: change.token }, expect: 403 });
      assert.equal((await nia.get("/auth/session")).user.pendingEmail, null, "and the change that was under way is off");
      const [{ n }] = await sql("select count(*)::int as n from auth.verifications v join auth.users u on starts_with(v.value, u.id::text) where u.email = $1", [address]);
      assert.equal(n, 0);
    });

    await flow("what the built-in sign-in refuses, with no mail server", async () => {
      const without = await app.startApi({ PORT: String(portBase + 6), ...NO_MAIL }, "api-no-mail");
      const there = (someone) => Object.assign(new Person(someone.name, `http://localhost:${portBase + 6}`, recorder), { cookies: someone.cookies });
      const ada = there(world.ada);
      const nobody = there(person("nobody"));
      const accounts = async () => (await sql("select count(*)::int as n from auth.users"))[0].n;
      const before = await accounts();
      // Although this run asks for first-run setup and says that mail is configured.
      const options = await nobody.get("/auth/options");
      assert.deepEqual(options, { google: false, sso: false, setupRequired: false, signup: false, emailLinks: false });
      const refused = async (someone, method, url, json, code) => {
        const answer = await someone[method](url, { json, expect: 403 });
        assert.equal(answer.code, code, url);
        assert.ok(answer.detail.length > 20, "and says why");
      };
      assert.equal((await nobody.post("/auth/setup", { json: { email: email("late"), password: PASSWORD }, expect: 409 })).code, "setup_complete");
      await refused(nobody, "post", "/auth/signup", { email: email("late") }, "signup_disabled");
      await refused(nobody, "post", "/auth/oauth", { provider: "google" }, "provider_disabled");
      await refused(nobody, "post", "/auth/exchange", { code: "not-a-code" }, "bad_oauth_state");
      await refused(nobody, "post", "/auth/handoff", { ticket: "A".repeat(43), requestId: randomUUID() }, "word_handoff_origin_required");
      await refused(nobody, "post", "/auth/password-reset", { email: email("ada") }, "email_links_unavailable");
      await refused(ada, "patch", "/auth/email", { email: email("ada.new"), currentPassword: PASSWORD }, "email_links_unavailable");
      const link = { token: "A".repeat(43), password: PASSWORD };
      await refused(nobody, "post", "/auth/signup/confirm", link, "email_links_unavailable");
      await refused(nobody, "post", "/auth/password-reset/confirm", link, "email_links_unavailable");
      await refused(ada, "post", "/auth/email/confirm", link, "email_links_unavailable");
      assert.equal(await accounts(), before, "and none of it made an account");
      assert.equal((await ada.get("/auth/session")).user.emailLinks, false, "which the screens are told");
      // An address nobody has proved signs in there: only the operator could confirm it.
      await app.createAccount({ email: email("ivy"), password: PASSWORD, confirmed: false });
      const ivy = there(person("ivy"));
      await ivy.post("/auth/login", { json: { email: email("ivy"), password: PASSWORD } });
      await ivy.get("/projects");
      await app.stop(without);

      // With one, a provider that is not set up is refused as well, and the first-run setup is over.
      const visitor = person("visitor");
      assert.deepEqual(await visitor.get("/auth/options"), { google: false, sso: false, setupRequired: false, signup: true });
      assert.equal((await visitor.post("/auth/setup", { json: { email: email("late"), password: PASSWORD }, expect: 409 })).code, "setup_complete");
      await refused(visitor, "post", "/auth/oauth", { provider: "google" }, "provider_disabled");
      await refused(visitor, "post", "/auth/exchange", { code: "not-a-code" }, "bad_oauth_state");
      await refused(visitor, "post", "/auth/handoff", { ticket: "A".repeat(43), requestId: randomUUID() }, "word_handoff_origin_required");
    });

    await flow("a session alone does not change how an account signs in", async () => {
      const kai = await signUp("kai");
      const password = "another Passw0rd!";
      for (const [currentPassword, code] of [[undefined, "current_password_required"], ["not the password", "current_password_incorrect"]]) {
        for (const answer of [
          await kai.patch("/auth/password", { json: { password, currentPassword }, expect: 400 }),
          await kai.post("/auth/mfa/enroll", { json: { friendlyName: "Phone", currentPassword }, expect: 400 }),
        ]) assert.equal(answer.code, code);
      }
      await kai.patch("/auth/password", { json: { password, currentPassword: PASSWORD } });
      await kai.get("/user/profile");
      await person("kai").post("/auth/login", { json: { email: email("kai"), password } });
    });

    await flow("an operator locks an account out", async () => {
      const zoe = await signUp("zoe");
      const bearer = person("zoe bearer");
      bearer.bearer = await grant(email("zoe"));
      await app.authAdmin(["set-password", email("zoe")], "another Passw0rd!");
      // At once: no token outlives its session.
      await zoe.get("/user/profile", { expect: 401 });
      await bearer.get("/user/profile", { expect: 401 });
      await zoe.post("/auth/login", { json: { email: email("zoe"), password: PASSWORD }, expect: 400 });
      await zoe.post("/auth/login", { json: { email: email("zoe"), password: "another Passw0rd!" } });
      await app.authAdmin(["sign-out", email("zoe")]);
      // What it does not reach is said when it is done, not only in the docs.
      const unconfirmed = await app.authAdmin(["unconfirm", email("zoe")]);
      assert.match(unconfirmed, /is now unconfirmed\n/);
      assert.match(unconfirmed, /already asked for[^]*export[^]*24 hours/);
      assert.doesNotMatch(await app.authAdmin(["confirm", email("zoe")]), /already asked for/);
      await zoe.get("/user/profile", { expect: 401 });
    });
  }

  return awkwardLog;
}

/** What run-role.sh lets the API see, and which role it is in the database. */
async function checkProcess(app, api) {
  const direct = app.driver === "postgres";
  const names = await app.environmentOf(api);
  for (const name of ["DATABASE_URL", "SUPABASE_TEST_DB_URL"]) assert.ok(!names.has(name), `the API was given ${name}`);
  // Neither is left to backend/.env.
  for (const name of ["DB_DRIVER", "AUTH_DRIVER"]) assert.ok(names.has(name), `the API was not told ${name}`);
  assert.equal(names.has("MIKE_DATABASE_URL"), direct);
  const supabase = [...names].filter((name) => name.startsWith("SUPABASE"));
  if (app.auth === "builtin") assert.deepEqual(supabase, [], "Supabase settings the API was given");
  for (const name of ["AUTH_SESSION_SECRET", "MIKE_AUTH_DATABASE_URL", "MIKE_ACCOUNTS_DATABASE_URL"]) {
    assert.equal(names.has(name), app.auth === "builtin", name);
  }
  assert.match(api.text(), /\[sentry\] disabled/);
  const sessions = await app.sql("select distinct usename, application_name from pg_stat_activity where application_name = 'mike-backend'");
  // The sign-in's own logins are there when they have been used lately.
  const logins = sessions.map((session) => session.usename).filter((name) => app.auth !== "builtin" || !["mike_auth", "mike_accounts"].includes(name));
  assert.deepEqual(logins, direct ? ["mike_app"] : []);
  if (direct) {
    await refusesToStart(app, "api-superuser", { MIKE_DATABASE_URL: app.ownerUrl });
  }
  console.log(`  ok   the API's environment${direct ? ", its role in the database, and its refusal to run as a superuser" : ""}`);
  if (!provisioned) return;
  // Neither sign-in may be pointed at the other's accounts.
  if (app.auth === "builtin") {
    await refusesToStart(app, "api-other-auth", { AUTH_DRIVER: "supabase", SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_SECRET_KEY: "unused", SUPABASE_PUBLISHABLE_KEY: "unused" }, /AUTH_DRIVER=builtin/);
    await refusesToStart(app, "api-no-secret", { AUTH_SESSION_SECRET: "" }, /AUTH_SESSION_SECRET/);
    await refusesToStart(app, "api-weak-secret", { AUTH_SESSION_SECRET: "a".repeat(64) }, /AUTH_SESSION_SECRET/);
    await refusesToStart(app, "api-no-proxy-count", { TRUST_PROXY_HOPS: "" }, /TRUST_PROXY_HOPS is required/);
    await refusesToStart(app, "api-no-auth-login", { MIKE_AUTH_DATABASE_URL: "" }, /MIKE_AUTH_DATABASE_URL/);
    for (const [name, settings, reason] of HALF_A_MAIL_SETTING) await refusesToStart(app, `api-mail-${name}`, settings, reason);
    await refusesToStart(app, "api-wrong-auth-login", { MIKE_AUTH_DATABASE_URL: app.settings.MIKE_DATABASE_URL }, /The database role in MIKE_AUTH_DATABASE_URL cannot run the backend/);
  } else {
    await refusesToStart(app, "api-other-auth", {
      AUTH_DRIVER: "builtin", AUTH_SESSION_SECRET: "0123456789abcdef0123456789abcdef", TRUST_PROXY_HOPS: "0", // gitleaks:allow
      MIKE_AUTH_DATABASE_URL: app.settings.MIKE_DATABASE_URL, MIKE_ACCOUNTS_DATABASE_URL: app.settings.MIKE_DATABASE_URL,
    }, /builtin-auth\.sql/);
  }
  console.log("  ok   its refusal to serve the other sign-in's database, or to run without a proper secret or with half a mail setting");
}

/** What was left out or got wrong, and the variable that the refusal names. */
const HALF_A_MAIL_SETTING = [
  ["no-host", { SMTP_HOST: "" }, /SMTP_HOST is required when SMTP_PORT or SMTP_FROM or SMTP_TLS is set/],
  ["no-sender", { SMTP_FROM: "" }, /SMTP_FROM is required/],
  ["no-password", { SMTP_TLS: "starttls", SMTP_USER: "mike" }, /SMTP_PASSWORD is required/],
  ["password-in-clear", { SMTP_USER: "mike", SMTP_PASSWORD: "unused" }, /SMTP_TLS must not be none/],
  ["no-web-app", { FRONTEND_URL: "" }, /FRONTEND_URL is required/],
];

async function refusesToStart(app, name, env, reason = /./) {
  const refused = await app.startApi({ PORT: String(portBase + 6), ...env }, name).then(() => null, (error) => error);
  assert.match(refused?.message ?? "it started", /exited with code 1/, name);
  assert.match(readFileSync(path.join(app.logs, `${name}.log`), "utf8"), reason, `why ${name} did not start`);
}

async function runDriver({ driver, auth }) {
  console.log(`DB_DRIVER=${driver}${provisioned ? ` AUTH_DRIVER=${auth}` : ""}`);
  const model = await startModelProvider(portBase + 5);
  // Only where two sign-ins are compared: the drivers' accounts need no mailbox.
  const mail = provisioned ? await startSmtpSink() : null;
  const recorder = new Recorder();
  const failures = [];
  const limits = [
    "GENERAL", "CHAT", "CHAT_CREATE", "TOOL_RESULT", "UPLOAD", "BLOB_UPLOAD", "EXPORT", "DATA_DELETE",
    "AUTH_LOGIN", "AUTH_ACCOUNT", "AUTH_EMAIL", "AUTH_FLOW", "AUTH_MFA", "AUTH_MFA_USER", "UPLOAD_SESSION_MUTATION", "UPLOAD_SESSION_POLL",
  ];
  const app = await openApp({
    driver,
    auth,
    portBase,
    smtpPort: mail?.port,
    extraEnv: {
      ...Object.fromEntries(limits.map((name) => [`RATE_LIMIT_${name}_MAX`, "100000"])),
      RATE_LIMIT_UPLOAD_SESSION_CREATE_MAX_PER_HOUR: "100000",
      RATE_LIMIT_AUTH_MAIL_RECIPIENT_MAX_PER_HOUR: "100000",
      DB_JOBS_POLL_MS: "250",
      MIKE_FIRST_RUN_SETUP: "true",
      MIKE_SIGNUP_EMAIL_CONFIGURED: "true",
      ANTHROPIC_API_KEY: "pg-direct-local-key",
      ANTHROPIC_BASE_URL: model.url,
      // So that no provider's catalog is ever asked for over the network.
      OPENROUTER_BASE_URL: model.url,
      VERCEL_AI_GATEWAY_BASE_URL: model.url,
      OPENCODE_GO_BASE_URL: model.url,
      OLLAMA_BASE_URL: model.url,
      MEMORY_INACTIVITY_SECONDS: "1",
    },
  });
  try {
    await app.assertDriver();
    const api = await app.startApi();
    await checkProcess(app, api);
    const awkwardLog = await runFlows({ app, api, model, mail, recorder, failures });
    await app.assertDriver();
    await app.stop(api);
    for (const entry of recorder.entries.filter(({ status, note, flow }) => status >= 500 && note !== PAST_THE_END && flow !== AWKWARD)) {
      failures.push(`${entry.flow}: ${entry.method} ${entry.url} answered ${entry.status}`);
    }
    const awkward = recorder.entries.filter(({ status, flow }) => status >= 500 && flow === AWKWARD);
    if (awkward.length > 0) console.log(`  Awkward input that is answered with a 5xx:\n${awkward.map(({ method, url, status, note }) => `    ${status} ${method} ${url} ${note ?? ""}`).join("\n")}`);
    const log = api.text();
    // PGRST116 is how either driver says that `.single()` found no row; the
    // connector routes log it when one person asks for another's connector.
    const lines = suspiciousLines(log.slice(0, awkwardLog[0]) + log.slice(awkwardLog[1])).filter((line) => !/code: 'PGRST116'|PGRST103/.test(line));
    if (lines.length > 0) failures.push(`${lines.length} suspicious log lines, first: ${lines[0].slice(0, 200)}`);
    // Nobody's password, address, access token, refresh token or mailed link (whichever sign-in made it).
    const mailed = mail?.messages.flatMap(({ token }) => token ?? []) ?? [];
    const personal = log.split("\n").filter((line) =>
      line.includes(PASSWORD) || /@example\.com|eyJ[\w-]+\.[\w-]+\.|~[\w-]{43}|token=/i.test(line) || mailed.some((token) => line.includes(token)));
    if (personal.length > 0) failures.push(`${personal.length} log lines hold a password, an address or a token`);
  } catch (error) {
    failures.push(error.stack);
  } finally {
    await model.close();
    await mail?.close();
    const kept = await app.close({ keep: failures.length > 0 || flag("keep") });
    if (kept) console.log(`  Logs are in ${kept}`);
  }
  if (flag("verbose")) {
    for (const { who, method, url, status, body } of recorder.entries) {
      console.log(`    ${status} ${who} ${method} ${url} ${JSON.stringify(body)?.slice(0, 400)}`);
    }
  }
  return { driver: label({ driver, auth }), entries: recorder.entries, failures };
}

const runs = [];
for (const variant of variants) runs.push(await runDriver(variant));

/** Which routes the flows reached, and what each answered. */
function coverage(entries) {
  const routes = registeredRoutes().map((route) => ({ ...route, statuses: new Set() }));
  for (const { method, url, status } of entries) {
    const pathname = new URL(url.replace(/<[^>]*>/g, "x"), "http://localhost").pathname;
    routes.find((route) => route.method === method && route.pattern.test(pathname))?.statuses.add(status);
  }
  return routes;
}

console.log("Routes reached, by module");
// The last run is the one with the extra flows, where there are any.
const routes = coverage((provisioned ? runs.at(-1) : runs[0]).entries);
for (const module of [...new Set(routes.map((route) => route.module))].sort()) {
  const own = routes.filter((route) => route.module === module);
  const reached = own.filter((route) => route.statuses.size > 0);
  const missed = own.filter((route) => route.statuses.size === 0);
  console.log(`  ${module.padEnd(17)} ${reached.length}/${own.length}${missed.length ? `  not reached: ${missed.map((route) => `${route.method} ${route.path}`).join(", ")}` : ""}`);
  if (flag("routes")) for (const route of reached) console.log(`      ${route.method} ${route.path}: ${[...route.statuses].sort().join(", ")}`);
}

let differing = 0;
let expected = 0;
if (runs.length === 2) {
  const [left, right] = runs.map((run) => run.entries.filter(({ flow }) => !provisioned || runs.every((other) => other.entries.some((entry) => entry.flow === flow))));
  console.log(`Answers compared: ${Math.min(left.length, right.length)} (${variants.map(label).join(" | ")})`);
  if (left.length !== right.length) {
    differing += 1;
    console.log(`  DIFF ${left.length} | ${right.length} requests`);
  }
  for (const [index, entry] of left.entries()) {
    const other = right[index];
    if (!other) break;
    const found = differences(
      { url: entry.url, status: entry.status, type: entry.type, body: entry.body },
      { url: other.url, status: other.status, type: other.type, body: other.body },
    ).filter((line) => !(provisioned && ANSWERS_THAT_DIFFER.some((known) => known.test(line)) && (expected += 1)));
    if (found.length === 0) continue;
    differing += 1;
    console.log(`  DIFF ${entry.flow}: ${entry.who} ${entry.method} ${entry.url}`);
    for (const line of found.slice(0, 6)) console.log(`         ${line}`);
  }
  if (differing === 0) console.log(expected ? `  no differences but ${expected} on purpose` : "  no differences");
}

const failed = runs.flatMap((run) => run.failures.map((failure) => `${run.driver}: ${failure}`));
for (const failure of failed) console.log(`FAIL ${failure.split("\n")[0]}`);
const passed = failed.length === 0 && differing === 0;
console.log(passed ? "All API flows passed" : "FAILED");
process.exit(passed ? 0 : 1);
