// The local stack supervisor — docker-compose reimplemented as a process
// tree, so Mike can run the entire product locally.
//
// It boots, in dependency order (mirroring compose's depends_on/healthcheck
// chain): Postgres → GoTrue (runs its own auth migrations) → product schema
// bootstrap + migration ledger → PostgREST → gateway proxy → backend →
// frontend. All ports are loopback-only. Every child's stdout/stderr goes to
// a log file under userData/local/logs.
//
// The web app and backend run byte-identical to the compose stack — this
// module replaces docker-compose.yml, nothing else. Where a step here looks
// odd, the compose file is the reference (db-init's wait-for-auth.users,
// roles.sql, gateway.conf, the backend env block).

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const http = require("http");
const {
  PORTS,
  FRONTEND_URL,
  GATEWAY_URL,
  BACKEND_URL,
  stackPaths,
  dataPaths,
} = require("./config");
const { loadOrCreateSecrets } = require("./secrets");
const { startGateway } = require("./gateway");
const { localEnvironment } = require("./environment");
const { installBundledSkills } = require("./skills");

const children = []; // [{name, proc}] in boot order
let gatewayServer = null;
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
// signal simply killed (PostgREST, or anything macOS terminates) exits with
// `exitCode === null` and `signalCode` set. Both are "gone". Testing only
// exitCode made stopLocalStack wait its full 10 s deadline on every quit
// (PostgREST always dies by signal) and let waitFor keep polling a
// signal-killed child for the whole 60 s boot timeout instead of failing
// fast.
function hasExited(proc) {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function serviceError(message, status) {
  const error = new Error(message);
  // Windows STATUS_DLL_NOT_FOUND may arrive as a signed or unsigned value.
  if (status >>> 0 === 0xc0000135) error.code = "MIKE_MISSING_RUNTIME";
  return error;
}

function spawnService(name, bin, args, { env, cwd, dirs, stdin = "ignore" }) {
  throwIfAborted();
  const out = log(dirs, name);
  try {
    const proc = spawn(bin, args, {
      env: localEnvironment(env),
      cwd,
      stdio: [stdin, out, out],
      windowsHide: true,
    });
    const child = { name, proc };
    // A missing or unusable binary must reach the boot failure page instead
    // of crashing the main process via an unhandled 'error' event.
    proc.on("error", (error) => { child.error = error; });
    children.push(child);
    return proc;
  } finally {
    fs.closeSync(out);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(name, probe, { timeoutMs = 60_000, intervalMs = 400 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    throwIfAborted();
    let ready = false;
    try {
      ready = await probe();
    } catch (err) {
      lastErr = err;
    }
    throwIfAborted();
    // A crashed child never becomes healthy — fail fast with its name so the
    // error page can point at the right log file.
    const dead = children.find((c) => c.error || hasExited(c.proc));
    if (dead) {
      if (dead.error) throw dead.error;
      const how = dead.proc.signalCode ? `on ${dead.proc.signalCode}` : `with code ${dead.proc.exitCode}`;
      const error = serviceError(`${dead.name} exited ${how} while waiting for ${name}`, dead.proc.exitCode);
      error.service = dead.name;
      throw error;
    }
    if (ready) return;
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${name}${lastErr ? `: ${lastErr.message}` : ""}`);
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

// The Windows PostgREST executable can exit with status 3 before opening
// its port, including on a clean relaunch. Only retry that early exit. Keep
// the database and auth service running, and never retry a timed-out listener.
async function startPostgrest({ bin, dirs, env, platform = process.platform, args = [],
  probe = () => httpOk(`http://127.0.0.1:${PORTS.postgrest}/`, [200, 401]) }) {
  for (let attempt = 1; ; attempt++) {
    const proc = spawnService("postgrest", bin, args, { dirs, env });
    try {
      await waitFor("postgrest", probe);
      return;
    } catch (error) {
      if (platform !== "win32" || error.service !== "postgrest" || proc.exitCode !== 3 || attempt >= 3) {
        throw error;
      }
      // waitFor monitors every child. Retire only this exited instance.
      const index = children.findIndex((child) => child.proc === proc);
      if (index === -1) throw error;
      children.splice(index, 1);
      console.warn("[mike-desktop] PostgREST exited with code 3 during startup. Retrying.");
      await sleep(250 * attempt);
    }
  }
}

// --- Postgres helpers -------------------------------------------------------
// The bundled zonky Postgres ships only initdb/pg_ctl/postgres — no psql, no
// pg_isready — so all SQL goes through the pure-JS `pg` client instead.
// Schema bootstrap and the migration ledger live in ./schema.js, bound here
// to the running local Postgres through `withPg`; upgrade.test.js binds the
// same functions to a throwaway cluster so CI upgrades an old schema through
// exactly this code path.

const { Client } = require("pg");
const schema = require("./schema");

async function withPg(secrets, fn) {
  const client = new Client({
    host: "127.0.0.1",
    port: PORTS.postgres,
    user: "postgres",
    password: secrets.dbPassword,
    database: "postgres",
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

const pgValue = (secrets, sql) => schema.pgValue((fn) => withPg(secrets, fn), sql);

async function pgReachable(secrets) {
  try {
    await withPg(secrets, (client) => client.query("select 1"));
    return true;
  } catch {
    return false;
  }
}

// The pg dist relies on version-name dylib symlinks (libzstd.1.dylib →
// libzstd.1.5.7.dylib). npm tarballs can't carry symlinks (the fetch script
// hydrates them from pg-symlinks.json) and packaging can drop them again —
// so hydrate idempotently at boot from the same manifest the npm package
// ships. Skips silently when the links already exist.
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

function initdbArgs(pgdata, platform = process.platform) {
  return ["-D", pgdata, "-U", "postgres", "-E", "UTF8",
    ...(platform === "win32" ? ["--locale=C"] : [])];
}

function initdbIfNeeded(paths, dirs, secrets, status) {
  if (fs.existsSync(path.join(dirs.pgdata, "PG_VERSION"))) return;
  status("Creating local database (first run)…");
  const pwfile = path.join(dirs.root, ".pgpw");
  fs.writeFileSync(pwfile, secrets.dbPassword + "\n", { mode: 0o600 });
  try {
    const res = spawnSync(
      paths.initdb,
      [...initdbArgs(dirs.pgdata), "--auth=scram-sha-256", `--pwfile=${pwfile}`],
      { encoding: "utf8", env: localEnvironment(), windowsHide: true },
    );
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw serviceError(`initdb failed (${res.status}): ${(res.stderr || "").slice(0, 2000)}`, res.status);
    }
  } finally {
    fs.rmSync(pwfile, { force: true });
  }
}

// On Windows Node's SIGINT would terminate the database immediately. The
// helper runs pg_ctl with the current user's privileges restricted and
// translates EOF on its control pipe into a fast, clean shutdown.
function postgresOptions(pgdata, port, platform = process.platform) {
  if (platform === "win32") {
    return { args: [String(port)], env: { PGDATA: pgdata }, stdin: "pipe" };
  }
  return {
    args: ["-D", pgdata, "-p", String(port), "-c", "listen_addresses=127.0.0.1", "-k", ""],
    stdin: "ignore",
  };
}

function stopPostgres(proc, platform = process.platform) {
  if (platform === "win32") proc.stdin.destroy();
  else proc.kill("SIGINT");
}

function findSoffice() {
  if (process.platform === "win32") {
    for (const root of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
      if (!root) continue;
      const candidate = path.join(root, "LibreOffice", "program", "soffice.exe");
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }
  const candidate = "/Applications/LibreOffice.app/Contents/MacOS/soffice";
  return fs.existsSync(candidate) ? candidate : null;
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
 * `env` overrides the local environment (tests use it to fake the version).
 */
function assertBackendNodeSupported(backendDir, env = {}) {
  const check = spawnSync(
    process.execPath,
    [path.join(backendDir, "scripts", "check-node-version.cjs")],
    { cwd: backendDir, env: localEnvironment({ ...env, ELECTRON_RUN_AS_NODE: "1" }), encoding: "utf8", windowsHide: true },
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

async function startLocalStack(app, status = () => {}) {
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
    // 1. Postgres
    hydratePgSymlinks(paths);
    initdbIfNeeded(paths, dirs, secrets, status);
    status("Starting database…");
    // A previous hard kill (crash, force-quit) can leave a stale pid file
    // that blocks startup; postgres validates it itself, but only if the
    // stale process id is not in use. Remove it only when no postgres owns it.
    const pidFile = path.join(dirs.pgdata, "postmaster.pid");
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, "utf8").split("\n")[0]);
      try {
        process.kill(pid, 0); // alive — a previous instance still runs
      } catch (error) {
        if (error.code === "ESRCH") fs.rmSync(pidFile, { force: true });
      }
    }
    const { args, ...options } = postgresOptions(dirs.pgdata, PORTS.postgres);
    spawnService("postgres", paths.postgres, args, { ...options, dirs });
    await waitFor("postgres", () => pgReachable(secrets));
    await schema.bootstrapRoles((fn) => withPg(secrets, fn), secrets.dbPassword);
    throwIfAborted();

    // 2. GoTrue — applies its own migrations (creates auth.users) at boot.
    status("Starting auth…");
    // No args: the root command migrates then serves, exactly what the
    // supabase/gotrue container entrypoint does.
    spawnService("gotrue", paths.gotrue, [], {
      dirs,
      cwd: path.dirname(paths.gotrue),
      env: {
        GOTRUE_API_HOST: "127.0.0.1",
        PORT: String(PORTS.gotrue),
        GOTRUE_API_PORT: String(PORTS.gotrue),
        API_EXTERNAL_URL: GATEWAY_URL,
        GOTRUE_DB_DRIVER: "postgres",
        GOTRUE_DB_NAMESPACE: "auth",
        GOTRUE_DB_DATABASE_URL: `postgres://supabase_auth_admin:${encodeURIComponent(secrets.dbPassword)}@127.0.0.1:${PORTS.postgres}/postgres`,
        GOTRUE_DB_MIGRATIONS_PATH: paths.gotrueMigrations,
        GOTRUE_SITE_URL: FRONTEND_URL,
        GOTRUE_URI_ALLOW_LIST: "*",
        GOTRUE_JWT_SECRET: secrets.jwtSecret,
        GOTRUE_JWT_EXP: "3600",
        GOTRUE_JWT_AUD: "authenticated",
        GOTRUE_JWT_DEFAULT_GROUP_NAME: "authenticated",
        GOTRUE_JWT_ADMIN_ROLES: "service_role",
        GOTRUE_DISABLE_SIGNUP: "false",
        GOTRUE_EXTERNAL_EMAIL_ENABLED: "true",
        GOTRUE_EXTERNAL_PHONE_ENABLED: "false",
        // Autoconfirm keeps signup fully offline. There is no SMTP server:
        // password recovery by email is documented as unavailable in local
        // mode (the connect screen says so) — GoTrue only touches SMTP when
        // asked to actually send.
        GOTRUE_MAILER_AUTOCONFIRM: "true",
        GOTRUE_SMTP_ADMIN_EMAIL: "admin@mike.local",
        GOTRUE_SMTP_SENDER_NAME: "Mike",
        GOTRUE_MAILER_URLPATHS_CONFIRMATION: "/auth/v1/verify",
        GOTRUE_MAILER_URLPATHS_RECOVERY: "/auth/v1/verify",
        GOTRUE_MAILER_URLPATHS_INVITE: "/auth/v1/verify",
        GOTRUE_MAILER_URLPATHS_EMAIL_CHANGE: "/auth/v1/verify",
      },
    });
    await waitFor("gotrue (auth.users)", async () =>
      (await pgValue(secrets, "select to_regclass('auth.users') is not null;")) === "true"
      && (await httpOk(`http://127.0.0.1:${PORTS.gotrue}/health`)),
      { timeoutMs: 120_000 });

    // 3. Product schema
    await schema.applySchema((fn) => withPg(secrets, fn), paths.backendDir, status);
    status("Preparing local skills…");
    await withPg(secrets, (client) => installBundledSkills({
      client,
      backendDir: paths.backendDir,
      storageRoot: dirs.storage,
    }));
    throwIfAborted();

    // 4. PostgREST
    status("Starting data API…");
    await startPostgrest({
      bin: paths.postgrest,
      dirs,
      env: {
        PGRST_DB_URI: `postgres://authenticator:${encodeURIComponent(secrets.dbPassword)}@127.0.0.1:${PORTS.postgres}/postgres`,
        PGRST_DB_SCHEMAS: "public",
        PGRST_DB_ANON_ROLE: "anon",
        PGRST_JWT_SECRET: secrets.jwtSecret,
        PGRST_SERVER_HOST: "127.0.0.1",
        PGRST_SERVER_PORT: String(PORTS.postgrest),
      },
    });

    // 5. Gateway proxy (in-process)
    gatewayServer = await startGateway({ anonKey: secrets.anonKey, serviceRoleKey: secrets.serviceRoleKey });
    throwIfAborted();

    // 6. Backend — Electron's own binary in Node mode, so no separate
    // runtime ships with the app.
    status("Starting Mike services…");
    assertBackendNodeSupported(paths.backendDir);
    const soffice = findSoffice();
    spawnService("backend", process.execPath,
      [path.join(paths.backendDir, "dist", "index.js")], {
      dirs,
      cwd: paths.backendDir,
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        // Local HTTP needs non-Secure session cookies, matching local Compose.
        NODE_ENV: "development",
        PORT: String(PORTS.backend),
        HOST: "127.0.0.1",
        FRONTEND_URL,
        API_PUBLIC_URL: `${FRONTEND_URL}/api`,
        SUPABASE_URL: GATEWAY_URL,
        SUPABASE_PUBLISHABLE_KEY: secrets.anonKey,
        SUPABASE_SECRET_KEY: secrets.serviceRoleKey,
        STORAGE_DRIVER: "fs",
        STORAGE_FS_ROOT: dirs.storage,
        MIKE_DESKTOP_BACKEND: "1",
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

    // 7. Frontend (Next standalone server)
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
    await waitFor("frontend", () => httpOk(`${FRONTEND_URL}/login`, [200, 307, 308]));

    throwIfAborted();
    running = true;
    status("Ready");
    return { frontendUrl: FRONTEND_URL };
  } catch (err) {
    await stopLocalStack();
    throw err;
  } finally {
    booting = false;
  }
}

async function stopLocalStack() {
  running = false;
  if (booting) aborted = true;
  if (gatewayServer) {
    try { gatewayServer.close(); } catch { /* already closed */ }
    gatewayServer = null;
  }
  // Reverse boot order; postgres last so nothing loses its database mid-write.
  for (const { name, proc } of [...children].reverse()) {
    if (hasExited(proc)) continue;
    try {
      if (name === "postgres") stopPostgres(proc);
      else proc.kill("SIGTERM");
    } catch { /* already gone */ }
  }
  const deadline = Date.now() + 10_000;
  while (children.some((c) => !hasExited(c.proc)) && Date.now() < deadline) {
    await sleep(50);
  }
  for (const { proc } of children) {
    if (!hasExited(proc)) {
      try { proc.kill("SIGKILL"); } catch { /* already gone */ }
    }
  }
  children.length = 0;
}

function localStackRunning() {
  return running;
}

// True while anything needs stopping: a ready stack, a boot in flight, or
// children still alive. Quit handling uses this, not localStackRunning, so a
// quit during boot does not orphan postgres/gotrue on the fixed ports.
function localStackActive() {
  return running || booting || children.length > 0 || gatewayServer !== null;
}

module.exports = {
  assertBackendNodeSupported,
  initdbArgs,
  postgresOptions,
  stopPostgres,
  serviceError,
  startPostgrest,
  startLocalStack,
  stopLocalStack,
  localStackRunning,
  localStackActive,
  hasExited,
};
