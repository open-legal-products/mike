// The local services, as a process tree: Postgres, the backend and the web
// server, so the app runs the whole product on one computer with nothing
// else installed.
//
// It starts them in order: Postgres, then the roles, the sign-in tables and
// the product schema (./schema.js), then the backend, which connects to
// Postgres itself and handles sign-in itself, then the web server. All ports
// are loopback-only. Every child's stdout/stderr goes to a log file under
// userData/local/logs.
//
// The backend runs as a new self-hosted install does (docker-compose.yml is
// the reference for its settings), with MIKE_DESKTOP_BACKEND=1, which leaves
// out sharing and organizations.

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const http = require("http");
const net = require("net");
const {
  PORTS,
  FRONTEND_URL,
  BACKEND_URL,
  stackPaths,
  pgProgram,
  dataPaths,
} = require("./config");
const { loadOrCreateSecrets } = require("./secrets");
const { localEnvironment } = require("./environment");
const { installBundledSkills } = require("./skills");
const { startPostgres, stopPostgresAndWait, postmasterPid, postmasterStarted, processAlive } = require("./postgres");
const { listenerPids, processBegan, BEGAN_SLACK_MS } = require("./processes");

const children = []; // [{name, proc}] in boot order
// The cluster the running Postgres serves, for stopping it cleanly.
let postgresStop = null;
let running = false;
// A boot in flight, and whether a stop has asked it to give up. Quitting
// during the first-run boot (about a minute) must still stop every child,
// and must stop the boot from spawning more after the stop has run.
let booting = false;
let aborted = false;

function throwIfAborted() {
  if (aborted) throw new Error("local stack stopped during boot");
}

function log(dirs, name) {
  const file = fs.openSync(path.join(dirs.logs, `${name}.log`), "a");
  return file;
}

// A child that handled SIGTERM and returned exits with a code; a child the
// signal simply killed (anything the system terminates) exits with
// `exitCode === null` and `signalCode` set. Both are "gone". Testing only
// exitCode makes stopLocalStack wait its full deadline for a child that is
// already dead, and lets waitFor keep polling a signal-killed child for the
// whole boot timeout instead of failing fast.
function hasExited(proc) {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function spawnService(name, bin, args, { env, cwd, dirs, channel = false }) {
  throwIfAborted();
  const out = log(dirs, name);
  const proc = spawn(bin, args, {
    env: localEnvironment(env),
    cwd,
    // `channel` is a way to tell the service things that no request can.
    stdio: channel ? ["ignore", out, out, "ipc"] : ["ignore", out, out],
    windowsHide: true,
  });
  // A service that has gone takes its channel with it; that is not an error.
  if (channel) proc.on("error", () => {});
  // The child holds its own copy of the log's handle.
  fs.closeSync(out);
  children.push({ name, proc });
  noteService(dirs, name, proc.pid);
  return proc;
}

// The backend and the web server outlive an app that crashed or was forced
// to quit, and would keep the ports the next start needs. Which processes
// they were is written down as they start, with the time, and forgotten at a
// clean stop. The time is what later tells the service from another program
// given its process id: that one can only have begun after it.
let servicesNote = null;
function noteService(dirs, name, pid) {
  if (!Number.isInteger(pid) || !PORTS[name]) return;
  servicesNote = path.join(dirs.root, "services.json");
  let noted = [];
  try { noted = JSON.parse(fs.readFileSync(servicesNote, "utf8")); } catch { /* none yet */ }
  if (!Array.isArray(noted)) noted = [];
  try {
    fs.writeFileSync(servicesNote, JSON.stringify([...noted, { name, pid, port: PORTS[name], at: Date.now() }]));
  } catch { /* the start goes on without the note */ }
}
function forgetServices() {
  if (servicesNote) fs.rmSync(servicesNote, { force: true });
  servicesNote = null;
}

// A service noted by a start that never stopped cleanly is ended, when it is
// still there: the system says the noted process is the one listening on the
// service's own port, and that it began no later than it was noted. A live
// process and an answering port are not enough, since a process id is in
// time given to another program, and the port may by then be something
// else's, or that program's own. A process that cannot be told to be the
// service is left alone, and the check of the ports that follows names what
// is in the way.
async function stopServicesLeftBehind(dirs) {
  const file = path.join(dirs.root, "services.json");
  let noted;
  try { noted = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return; }
  for (const { pid, port, at } of Array.isArray(noted) ? noted : []) {
    if (!Number.isInteger(pid) || !Object.values(PORTS).includes(port)) continue;
    if (!processAlive(pid) || !(await portTaken(port))) continue;
    if (!listenerPids(port)?.has(pid)) continue;
    const began = processBegan(pid);
    if (began === null || !Number.isFinite(at) || began > at + BEGAN_SLACK_MS) continue;
    try { process.kill(pid, "SIGTERM"); } catch { continue; }
    const deadline = Date.now() + 5_000;
    while (processAlive(pid) && Date.now() < deadline) await sleep(100);
    // One that would not go is ended outright, if it is still the process
    // that was asked.
    const still = processAlive(pid) ? processBegan(pid) : null;
    if (still !== null && Math.abs(still - began) <= BEGAN_SLACK_MS) {
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      await sleep(200);
    }
    // Windows reports a process gone a moment before it gives the port
    // back, and the start that follows needs the port.
    const freed = Date.now() + 5_000;
    while (Date.now() < freed && (await portTaken(port))) await sleep(100);
  }
  fs.rmSync(file, { force: true });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(name, probe, { timeoutMs = 60_000, intervalMs = 400 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    throwIfAborted();
    try {
      if (await probe()) return;
    } catch (err) {
      lastErr = err;
    }
    // A crashed child never becomes healthy — fail fast with its name so the
    // error page can point at the right log file.
    const dead = children.find((c) => hasExited(c.proc));
    if (dead) {
      const how = dead.proc.signalCode ? `on ${dead.proc.signalCode}` : `with code ${dead.proc.exitCode}`;
      throw new Error(`${dead.name} exited ${how} while waiting for ${name}`);
    }
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${name}${lastErr ? `: ${lastErr.message}` : ""}`);
}

// Whether something already answers on a local port. Each service is found
// by its port alone, so a program already on it (a copy of Mike that did not
// stop, say) would be taken for the service just started and answer in its
// place. Starting is refused instead, with the port named.
function portTaken(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    const done = (taken) => {
      socket.destroy();
      resolve(taken);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(1000, () => done(false));
  });
}

async function requireFreePorts() {
  for (const [name, port] of Object.entries(PORTS)) {
    if (await portTaken(port)) {
      throw new Error(`port ${port} (${name}) is in use by another program`);
    }
  }
}

function httpOk(url, allow = [200]) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume();
      resolve(allow.includes(res.statusCode));
    });
    req.on("error", () => resolve(false));
    req.setTimeout(2000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

// --- Postgres helpers -------------------------------------------------------
// The bundled zonky Postgres ships only initdb/pg_ctl/postgres — no psql, no
// pg_isready — so all SQL goes through the pure-JS `pg` client instead.
// Schema bootstrap and the migration ledger live in ./schema.js, bound here
// to the running local Postgres through `withPg`, as the owner of the
// schema; upgrade.test.js binds the same functions to a throwaway cluster so
// CI upgrades an old schema through exactly this code path.

const { Client } = require("pg");
const schema = require("./schema");

async function withPg(secrets, fn) {
  const client = new Client({
    host: "127.0.0.1",
    port: PORTS.postgres,
    user: "postgres",
    password: secrets.dbOwnerPassword,
    database: "postgres",
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function pgReachable(secrets) {
  try {
    await withPg(secrets, (client) => client.query("select 1"));
    return true;
  } catch {
    return false;
  }
}

// The pg dist relies on version-name library symlinks (libzstd.1.dylib →
// libzstd.1.5.7.dylib). npm tarballs can't carry symlinks (the fetch script
// hydrates them from pg-symlinks.json) and packaging can drop them again —
// so hydrate idempotently at boot from the same manifest the npm package
// ships. Skips silently when the links already exist; the Windows build has
// none.
function hydratePgSymlinks(paths) {
  const pgRoot = path.dirname(paths.pgBin);
  const manifest = path.join(pgRoot, "pg-symlinks.json");
  if (!fs.existsSync(manifest)) return;
  for (const link of JSON.parse(fs.readFileSync(manifest, "utf8"))) {
    const src = link.source.replace(/^native\//, "");
    const dst = path.join(pgRoot, link.target.replace(/^native\//, ""));
    if (fs.existsSync(dst)) continue;
    try {
      fs.symlinkSync(
        path.relative(path.dirname(dst), path.join(pgRoot, src)),
        dst,
      );
    } catch { /* read-only resources with links intact, or a race — fine */ }
  }
}

function initdbIfNeeded(paths, dirs, secrets, status) {
  if (fs.existsSync(path.join(dirs.pgdata, "PG_VERSION"))) return;
  status("Setting up Mike…");
  // A first run that was cut short leaves a directory initdb will not use.
  fs.rmSync(dirs.pgdata, { recursive: true, force: true });
  const pwfile = path.join(dirs.root, ".pgpw");
  fs.writeFileSync(pwfile, secrets.dbOwnerPassword + "\n", { mode: 0o600 });
  try {
    const res = spawnSync(
      pgProgram(paths, "initdb"),
      ["-D", dirs.pgdata, "-U", "postgres", "-E", "UTF8",
       "--auth=scram-sha-256", `--pwfile=${pwfile}`],
      { encoding: "utf8", env: localEnvironment(), windowsHide: true },
    );
    if (res.status !== 0) {
      throw new Error(`initdb failed: ${(res.stderr || String(res.error || "")).slice(0, 2000)}`);
    }
  } finally {
    fs.rmSync(pwfile, { force: true });
  }
}

// LibreOffice converts Word documents for display, where it is installed.
function sofficeCandidates(platform = process.platform, env = process.env) {
  if (platform === "darwin") return ["/Applications/LibreOffice.app/Contents/MacOS/soffice"];
  if (platform === "win32") {
    return [env.ProgramFiles ?? env.PROGRAMFILES, env["ProgramFiles(x86)"] ?? env["PROGRAMFILES(X86)"]]
      .filter(Boolean)
      .map((folder) => path.win32.join(folder, "LibreOffice", "program", "soffice.exe"));
  }
  return ["/usr/bin/soffice", "/usr/local/bin/soffice"];
}

function findSoffice() {
  return sofficeCandidates().find((candidate) => fs.existsSync(candidate)) ?? null;
}

// Postgres ends cleanly on a "fast" stop: transactions are rolled back and
// the files are closed. pg_ctl asks for one the same way on every system;
// Windows has no signal that does.
function stopPostgres(proc) {
  if (!postgresStop) return false;
  const { program, pgdata } = postgresStop;
  postgresStop = null;
  try {
    const stopping = spawn(program, ["stop", "-D", pgdata, "-m", "fast", "-W"], {
      env: localEnvironment(),
      stdio: "ignore",
      windowsHide: true,
    });
    stopping.on("error", () => {
      if (!hasExited(proc)) proc.kill("SIGINT");
    });
    return true;
  } catch {
    return false;
  }
}

// Only one copy of the app runs, so a Postgres still serving this
// installation's data when the app starts is one a crash or a forced quit
// left behind: it is asked to stop, and the start goes on. A pid file alone,
// with nothing behind it, would only block the start, and is removed.
// pg_ctl signals whatever process the file names, so it is asked only when
// that process is the server that wrote the file: the one the system names
// as the port's listener, begun no later than the file says its server
// started. An unrelated program which has since been given the same process
// id is left alone, and the check of the ports says what is in the way.
async function stopPostgresLeftBehind(paths, dirs) {
  const pid = postmasterPid(dirs.pgdata);
  if (pid === null) return;
  if (!processAlive(pid)) {
    fs.rmSync(path.join(dirs.pgdata, "postmaster.pid"), { force: true });
    return;
  }
  if (!(await portTaken(PORTS.postgres))) return;
  if (!listenerPids(PORTS.postgres)?.has(pid)) return;
  const began = processBegan(pid);
  const started = postmasterStarted(dirs.pgdata);
  // The file keeps whole seconds.
  if (began === null || started === null || began > started + 1_000 + BEGAN_SLACK_MS) return;
  stopPostgresAndWait({
    pgCtl: pgProgram(paths, "pg_ctl"),
    pgdata: dirs.pgdata,
    env: localEnvironment(),
  });
}

// --- The boot sequence ------------------------------------------------------

/**
 * The backend runs on Electron's bundled Node (ELECTRON_RUN_AS_NODE), not on
 * a Node the user installs, so its engines floor is checked against that
 * Node before the backend is spawned. Without this, an Electron downgrade or
 * major change below backend/package.json's floor would crash the backend at boot
 * inside undici (MIKE-BACKEND-3R). The backend's own check script (staged
 * next to its package.json) runs on the same binary and flags the backend
 * will get, so the rule lives in one place and the Node checked is the Node
 * the backend runs on. It runs as a child process rather than a require():
 * its path is only known at run time (repo checkout or app bundle).
 * `env` is merged over process.env (tests use it to fake the version).
 */
function assertBackendNodeSupported(backendDir, env = {}) {
  const check = spawnSync(
    process.execPath,
    [path.join(backendDir, "scripts", "check-node-version.cjs")],
    { cwd: backendDir, env: { ...process.env, ...env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8" },
  );
  if (check.status !== 0) {
    const problem = (check.stderr || "").trim() || String(check.error || `exit ${check.status}`);
    throw new Error(`This build runs the backend on Electron's Node. ${problem}`);
  }
}

function localModelPort() {
  const port = Number(process.env.MIKE_E2E_OLLAMA_PORT);
  return process.env.MIKE_USER_DATA_DIR && Number.isInteger(port) && port > 0 && port <= 65535
    ? port : 11434;
}

// `files` is where the person's documents are kept and the token only the
// shell knows: { mikeFolder, shellToken } (see ./mike-folder.js).
async function startLocalStack(app, status = () => {}, files = {}) {
  if (running) return { frontendUrl: FRONTEND_URL };
  if (booting) throw new Error("local stack is already starting");
  const paths = stackPaths(app);
  const dirs = dataPaths(app);
  for (const d of [dirs.root, dirs.storage, dirs.logs]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const secrets = loadOrCreateSecrets(dirs.secretsFile);

  booting = true;
  aborted = false;
  try {
    hydratePgSymlinks(paths);
    await stopServicesLeftBehind(dirs);
    await stopPostgresLeftBehind(paths, dirs);
    await requireFreePorts();
    // 1. Postgres
    initdbIfNeeded(paths, dirs, secrets, status);
    throwIfAborted();
    children.push({
      name: "postgres",
      proc: startPostgres({
        pgCtl: pgProgram(paths, "pg_ctl"),
        pgdata: dirs.pgdata,
        port: PORTS.postgres,
        logFile: path.join(dirs.logs, "postgres.log"),
        env: localEnvironment(),
      }),
    });
    postgresStop = { program: pgProgram(paths, "pg_ctl"), pgdata: dirs.pgdata };
    await waitFor("postgres", () => pgReachable(secrets));
    throwIfAborted();

    // 2. Roles, sign-in tables and the product schema.
    const asOwner = (fn) => withPg(secrets, fn);
    await schema.prepareDatabase(asOwner, paths.backendDir, {
      app: secrets.dbAppPassword,
      auth: secrets.dbAuthPassword,
      accounts: secrets.dbAccountsPassword,
    }, status);
    await asOwner((client) => installBundledSkills({
      client,
      backendDir: paths.backendDir,
      storageRoot: dirs.storage,
    }));
    throwIfAborted();

    // 3. Backend — Electron's own binary in Node mode, so no separate
    // runtime ships with the app.
    assertBackendNodeSupported(paths.backendDir);
    const database = (role, password) =>
      `postgres://${role}:${encodeURIComponent(password)}@127.0.0.1:${PORTS.postgres}/postgres`;
    const soffice = findSoffice();
    spawnService("backend", process.execPath,
      [path.join(paths.backendDir, "dist", "index.js")], {
      dirs,
      channel: true,
      cwd: paths.backendDir,
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        // Local HTTP needs non-Secure session cookies, matching local Compose.
        NODE_ENV: "development",
        PORT: String(PORTS.backend),
        HOST: "127.0.0.1",
        FRONTEND_URL,
        API_PUBLIC_URL: `${FRONTEND_URL}/api`,
        // Straight to Postgres, and people kept in it by the backend.
        DB_DRIVER: "postgres",
        AUTH_DRIVER: "builtin",
        MIKE_DATABASE_URL: database("mike_app", secrets.dbAppPassword),
        MIKE_AUTH_DATABASE_URL: database("mike_auth", secrets.dbAuthPassword),
        MIKE_ACCOUNTS_DATABASE_URL: database("mike_accounts", secrets.dbAccountsPassword),
        AUTH_SESSION_SECRET: secrets.authSessionSecret,
        // The app makes this install's one account itself (./account.js).
        MIKE_FIRST_RUN_SETUP: "true",
        // The web server is what connects to the backend here.
        TRUST_PROXY_HOPS: "1",
        STORAGE_DRIVER: "fs",
        STORAGE_FS_ROOT: dirs.storage,
        MIKE_DESKTOP_BACKEND: "1",
        // Documents are files in the Mike folder and in project folders; the
        // storage above holds only Mike's own working files.
        ...(files.mikeFolder
          ? { MIKE_LOCAL_FILES: "1", MIKE_FOLDER: files.mikeFolder, MIKE_SHELL_TOKEN: files.shellToken ?? "" }
          : {}),
        MIKE_DESKTOP_PI_JOURNAL_DIR: path.join(dirs.root, "pi-turn-journal"),
        BACKEND_PUBLIC_URL: BACKEND_URL,
        DOWNLOAD_SIGNING_SECRET: secrets.downloadSigningSecret,
        USER_API_KEYS_ENCRYPTION_SECRET: secrets.userApiKeysEncryptionSecret,
        // Packaged UI tests isolate both the user profile and the model server.
        OLLAMA_BASE_URL: `http://127.0.0.1:${localModelPort()}/v1`,
        // The backend's per-IP rate limits (backend/src/app.ts) are sized for
        // a shared server where one IP is one client among many. Here every
        // request is 127.0.0.1 and there is exactly one user, so the server
        // defaults (300 general requests per 15 min, 30 chat turns per 15
        // min) are hit by ordinary browsing — a page tour of the product
        // drew 429s inside three minutes. Nothing on loopback needs DoS
        // protection; the chat/upload/export lanes keep a generous ceiling
        // as a guard against a runaway client burning the user's own key.
        RATE_LIMIT_GENERAL_MAX: "100000",
        RATE_LIMIT_BLOB_UPLOAD_MAX: "100000",
        RATE_LIMIT_TOOL_RESULT_MAX: "100000",
        RATE_LIMIT_CHAT_MAX: "600",
        RATE_LIMIT_CHAT_CREATE_MAX: "600",
        RATE_LIMIT_EXPORT_MAX: "100",
        RATE_LIMIT_UPLOAD_MAX: "500",
        ...(soffice ? { SOFFICE_BINARY_PATH: soffice } : {}),
      },
    });
    await waitFor("backend", () => httpOk(`${BACKEND_URL}/health`));

    // 4. Web server (Next standalone)
    const serverJs = path.join(paths.frontendStandalone, "server.js");
    spawnService("frontend", process.execPath, [serverJs], {
      dirs,
      cwd: paths.frontendStandalone,
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        PORT: String(PORTS.frontend),
        HOSTNAME: "127.0.0.1",
        NODE_ENV: "production",
        API_BASE_URL: BACKEND_URL,
      },
    });
    await waitFor("frontend", () => httpOk(`${FRONTEND_URL}/api/health`));

    throwIfAborted();
    running = true;
    return { frontendUrl: FRONTEND_URL };
  } catch (err) {
    await stopLocalStack(paths);
    throw err;
  } finally {
    booting = false;
  }
}

async function stopLocalStack(paths) {
  running = false;
  if (booting) aborted = true;
  // The backend and the web server first, so nothing loses its database
  // mid-write; they hold no state of their own.
  const postgres = children.find((child) => child.name === "postgres");
  const others = children.filter((child) => child !== postgres);
  for (const { proc } of [...others].reverse()) {
    if (hasExited(proc)) continue;
    try { proc.kill("SIGTERM"); } catch { /* already gone */ }
  }
  const gone = async (list, ms) => {
    const deadline = Date.now() + ms;
    while (list.some((child) => !hasExited(child.proc)) && Date.now() < deadline) await sleep(50);
  };
  await gone(others, 5_000);
  if (postgres && !hasExited(postgres.proc)) {
    // SIGINT is Postgres's own fast shutdown, for a cluster pg_ctl cannot
    // be asked about (a start that failed before there was one).
    if (!stopPostgres(postgres.proc)) {
      try { postgres.proc.kill("SIGINT"); } catch { /* already gone */ }
    }
    await gone([postgres], 10_000);
  }
  postgresStop = null;
  for (const { proc } of children) {
    if (!hasExited(proc)) {
      try { proc.kill("SIGKILL"); } catch { /* already gone */ }
    }
  }
  children.length = 0;
  forgetServices();
}

function localStackRunning() {
  return running;
}

// True while anything needs stopping: a ready stack, a boot in flight, or
// children still alive. Quit handling uses this, not localStackRunning, so a
// quit during boot does not orphan Postgres on its fixed port.
function localStackActive() {
  return running || booting || children.length > 0;
}

// A folder the person chose in the system's folder picker. The backend acts
// on no folder a request names unless it was told of it here first, so a page
// can only ever point it at a folder the person picked.
function noteChosenFolder(folder) {
  const backend = children.find((child) => child.name === "backend")?.proc;
  if (!backend || !backend.connected || typeof folder !== "string") return false;
  backend.send({ type: "mike:folder-chosen", folder });
  return true;
}

module.exports = {
  assertBackendNodeSupported,
  noteChosenFolder,
  startLocalStack,
  stopLocalStack,
  localStackRunning,
  localStackActive,
  hasExited,
  sofficeCandidates,
};
