// Runs the compiled backend against scripts/pg-direct-stack.sh, for the
// test-pg-direct-*.mjs scripts and the browser tests. Everything is started
// the way a deployment starts it (scripts/run-role.sh, one role per process)
// and stopped again by close().

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Document, Packer, Paragraph } from "docx";
import pg from "pg";

export const BACKEND = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const STACK = path.join(BACKEND, "../scripts/pg-direct-stack.sh");
const run = promisify(execFile);

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until `check` answers something truthy, and return it. */
export async function until(what, check, { timeoutMs = 30_000, everyMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`gave up waiting for ${what}`);
    await sleep(everyMs);
  }
}

/** True if something accepts connections there. */
export function listening(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
  });
}

/** Only what a process needs from this shell: no API key of the developer's. */
export function systemEnv() {
  const names = ["PATH", "HOME", "TMPDIR", "LANG", "USER", "LOGNAME"];
  return Object.fromEntries(names.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])));
}

export const REPORTING_OFF = { SENTRY_DISABLED: "true", NEXT_PUBLIC_SENTRY_DISABLED: "true" };

/**
 * For startApi, where the app has a mail catcher: a deployment that cannot send
 * mail.
 */
export const NO_MAIL = { SMTP_HOST: "", SMTP_PORT: "", SMTP_TLS: "", SMTP_FROM: "" };

function parseSettings(file) {
  return Object.fromEntries(
    readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => /^[A-Z_]+=/.test(line))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
}

/**
 * A database stack and the backend processes on it.
 *
 * `driver` is what DB_DRIVER is set to. With "postgres" the stack has no
 * PostgREST at all, and `assertDriver` checks that nothing answers for it.
 * `auth` is AUTH_DRIVER: with "builtin" there is no GoTrue and no gateway
 * either, only Postgres, and the backend is given no Supabase setting.
 *
 * The stack is a new one that close() deletes, unless `dataDir` names one that
 * is to be kept. Ports: `portBase` to +3 for the stack, +4 for the API unless
 * `apiPort` says otherwise.
 *
 * With `smtpPort`, a mail catcher on this machine (lib/smtp-sink.mjs), whichever
 * signs people in mails its links there; without, nothing is mailed.
 */
export async function openApp({ driver, auth = "supabase", portBase, apiPort = portBase + 4, dataDir = null, smtpPort = null, extraEnv = {} }) {
  assert.ok(driver === "supabase" || driver === "postgres", "driver must be supabase or postgres");
  const builtin = auth === "builtin";
  assert.ok(auth === "supabase" || (builtin && driver === "postgres"), "auth must be supabase, or builtin with the postgres driver");
  assert.ok(existsSync(path.join(BACKEND, "dist/index.js")), "build the backend first: npm run build --prefix backend");
  const work = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), "pg-direct-app."));
  const data = dataDir ?? path.join(work, "stack");
  const logs = path.join(work, "log");
  const storage = path.join(work, "storage");
  mkdirSync(logs);
  mkdirSync(storage);

  const stack = (command, ...args) =>
    run("bash", [STACK, command, ...args], {
      env: {
        ...systemEnv(),
        PG_DIRECT_DATA_DIR: data,
        PG_DIRECT_PORT_BASE: String(portBase),
        ...(smtpPort ? { PG_DIRECT_SMTP_PORT: String(smtpPort) } : {}),
      },
    });
  const up = () => stack("up", ...(builtin ? ["--builtin-auth"] : driver === "postgres" ? ["--no-rest"] : []));
  await up();
  const settings = parseSettings(path.join(data, "stack.env"));
  const ownerSettings = parseSettings(path.join(data, "owner.env"));
  const ports = { postgres: portBase, gotrue: portBase + 1, rest: portBase + 2, gateway: portBase + 3, api: apiPort };
  const apiUrl = `http://localhost:${ports.api}`;

  // As the owner: fixtures and assertions. The backend never gets this URL.
  const owner = new pg.Pool({ connectionString: ownerSettings.DATABASE_URL, max: 4, application_name: "pg-direct-test" });
  owner.on("error", () => {});
  const sql = async (text, values) => (await owner.query(text, values)).rows;
  /** One statement as a login of the backend's: `login` is the setting that holds its URL. */
  async function sqlAs(login, text, values) {
    const client = new pg.Client({ connectionString: settings[login], application_name: "pg-direct-test" });
    await client.connect();
    try {
      return (await client.query(text, values)).rows;
    } finally {
      await client.end();
    }
  }

  /**
   * The shell of someone who loaded both files of the stack, as the test
   * suites need: the owner's connection is in it twice, and run-role.sh must
   * withhold both.
   */
  const environment = (extra) => ({
    ...systemEnv(),
    ...REPORTING_OFF,
    ...ownerSettings,
    NODE_ENV: "development",
    // Both said every time: what is not set here, backend/.env sets.
    DB_DRIVER: driver,
    AUTH_DRIVER: auth,
    ...(driver === "postgres" ? { MIKE_DATABASE_URL: settings.MIKE_DATABASE_URL } : {}),
    ...(builtin
      ? {
          AUTH_SESSION_SECRET: settings.AUTH_SESSION_SECRET,
          MIKE_AUTH_DATABASE_URL: settings.MIKE_AUTH_DATABASE_URL,
          MIKE_ACCOUNTS_DATABASE_URL: settings.MIKE_ACCOUNTS_DATABASE_URL,
          TRUST_PROXY_HOPS: settings.TRUST_PROXY_HOPS,
          ...(smtpPort ? { SMTP_HOST: "127.0.0.1", SMTP_PORT: String(smtpPort), SMTP_TLS: "none", SMTP_FROM: "Mike <mike@mike.local>" } : {}),
        }
      : {
          SUPABASE_URL: settings.SUPABASE_URL,
          SUPABASE_SECRET_KEY: settings.SUPABASE_SECRET_KEY,
          SUPABASE_PUBLISHABLE_KEY: settings.SUPABASE_PUBLISHABLE_KEY,
        }),
    PORT: String(ports.api),
    HOST: "127.0.0.1",
    FRONTEND_URL: "http://localhost:3000",
    API_PUBLIC_URL: apiUrl,
    BACKEND_PUBLIC_URL: apiUrl,
    QUEUE_DRIVER: "postgres",
    STORAGE_DRIVER: "fs",
    STORAGE_FS_ROOT: storage,
    DOWNLOAD_SIGNING_SECRET: "pg-direct-download-signing-secret-0123456789",
    USER_API_KEYS_ENCRYPTION_SECRET: "pg-direct-user-api-keys-secret-0123456789",
    ...(builtin ? {} : { AUTH_HANDOFF_ENCRYPTION_SECRET: "pg-direct-auth-handoff-secret-0123456789" }),
    ...extraEnv,
    ...extra,
  });

  const processes = new Map();

  /** Start one role and wait until its log says it is running. */
  async function start(name, role, entry, ready, extra = {}) {
    const log = path.join(logs, `${name}.log`);
    const out = createWriteStream(log, { flags: "a" });
    const child = spawn("bash", [path.join(BACKEND, "scripts/run-role.sh"), role, "node", "--enable-source-maps", entry], {
      cwd: BACKEND,
      env: environment(extra),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.pipe(out);
    child.stderr.pipe(out);
    const started = { name, child, log, text: () => readFileSync(log, "utf8"), exited: false };
    child.once("exit", (code, signal) => Object.assign(started, { exited: true, code, signal }));
    processes.set(name, started);
    await until(`${name} to start`, () => {
      if (started.exited) throw new Error(`${name} exited with code ${started.code} while starting; see ${log}`);
      return existsSync(log) && started.text().includes(ready);
    });
    return started;
  }

  async function stop(started, signal = "SIGTERM") {
    if (!started.exited) started.child.kill(signal);
    await until(`${started.name} to stop`, () => started.exited, { timeoutMs: 25_000 });
  }

  /** The release job that installs the skill catalog. It reads a public GitHub repository, signed in as nobody. */
  async function syncSkills() {
    const { stdout, stderr } = await run("bash", [path.join(BACKEND, "scripts/run-role.sh"), "skill-sync", "node", "dist/jobs/syncSkills.js"], {
      cwd: BACKEND,
      env: environment({}),
    });
    return stdout + stderr;
  }

  /** The operator's command, as docs/plain-postgres.md gives it. A password goes in on stdin. */
  async function authAdmin(args, input = "") {
    const child = spawn("npm", ["run", "--silent", "auth:admin", "--", ...args], {
      cwd: BACKEND,
      env: { ...systemEnv(), DATABASE_URL: ownerSettings.DATABASE_URL },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let [output, errors] = ["", ""];
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (errors += chunk));
    child.stdin.end(input);
    const code = await new Promise((resolve) => child.once("close", resolve));
    assert.equal(code, 0, `auth:admin ${args[0]} exited with code ${code}: ${errors.trim()}`);
    return output;
  }

  /** GoTrue's admin and token API, with the service key. */
  async function gotrue(route, { method = "GET", json } = {}) {
    const response = await fetch(`${settings.SUPABASE_URL}/auth/v1${route}`, {
      method,
      body: json && JSON.stringify(json),
      headers: { apikey: settings.SUPABASE_SECRET_KEY, Authorization: `Bearer ${settings.SUPABASE_SECRET_KEY}`, "Content-Type": "application/json" },
    });
    const body = await response.json();
    assert.ok(response.ok, `GoTrue ${route} answered ${response.status}: ${JSON.stringify(body)}`);
    return body;
  }

  /** Create an account as whoever runs the deployment would, and return its id. */
  async function createAccount({ email, password, name, confirmed = true }) {
    if (builtin) {
      const args = ["create", email, confirmed ? "--confirmed" : "--unconfirmed", ...(name ? ["--name", name] : [])];
      return (await authAdmin(args, password)).trim().split("\t")[1];
    }
    const json = { email, password, email_confirm: confirmed, user_metadata: name ? { display_name: name } : {} };
    return (await gotrue("/admin/users", { method: "POST", json })).id;
  }

  /** A bearer token of a new session. */
  async function bearerToken({ email, password }) {
    if (!builtin) return (await gotrue("/token?grant_type=password", { method: "POST", json: { email, password } })).access_token;
    const response = await fetch(`${apiUrl}/auth/login`, {
      method: "POST",
      headers: { Origin: "http://localhost:3000", "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(response.status, 200, "signing in for a bearer token");
    // The cookie holds the session's token, which is good as a bearer token too.
    return decodeURIComponent(/^mike-session-\d+=([^;]+)/m.exec(response.headers.getSetCookie().join("\n"))[1]);
  }

  /** Postgres alone, as in a restart or a failure of the database host; up() starts it again. */
  async function stopPostgres() {
    const pid = Number(readFileSync(path.join(data, "pgdata/postmaster.pid"), "utf8").split("\n")[0]);
    // A fast shutdown: open sessions are told, then ended.
    process.kill(pid, "SIGINT");
    await until("Postgres to stop", async () => !(await listening(ports.postgres)));
  }

  let closing = null;
  async function close(keep) {
    for (const started of processes.values()) await stop(started).catch(() => stop(started, "SIGKILL"));
    await owner.end().catch(() => {});
    if (!dataDir) await stack("down");
    if (keep) return work;
    rmSync(work, { recursive: true, force: true });
    return null;
  }
  // Ctrl-C leaves nothing running either.
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => (closing ??= close(false)).finally(() => process.exit(130)));
  }

  return {
    driver,
    auth,
    data,
    logs,
    storage,
    ports,
    apiUrl,
    settings,
    ownerUrl: ownerSettings.DATABASE_URL,
    sql,
    sqlAs,
    stack,
    up,
    stopPostgres,
    stop,
    syncSkills,
    authAdmin,
    gotrue,
    createAccount,
    bearerToken,
    startApi: (extra, name = "api") => start(name, "serving", "dist/index.js", "Mike backend running on port", extra),
    startWorker: (name, extra) => start(name, "worker", "dist/worker.js", "Mike worker process running", extra),

    /** Names, not values, of the variables a running process was given; none may hold the owner's password. */
    async environmentOf(started) {
      const { stdout } = await run("ps", ["eww", "-o", "command=", "-p", String(started.child.pid)], { maxBuffer: 1 << 24 });
      assert.ok(!stdout.includes(new URL(ownerSettings.DATABASE_URL).password), `${started.name} was given the owner's password`);
      return new Set([...stdout.matchAll(/(?:^|\s)([A-Z][A-Z0-9_]*)=/g)].map((match) => match[1]));
    },

    /**
     * The gateway answers for PostgREST only when there is one, and with the
     * built-in sign-in Postgres is all there is.
     */
    async assertDriver() {
      if (builtin) {
        for (const name of ["gotrue", "rest", "gateway"]) assert.equal(await listening(ports[name]), false, `a listener on the ${name} port`);
        assert.deepEqual(Object.keys(settings).filter((name) => name.startsWith("SUPABASE")), []);
        return;
      }
      // As the secret key: PostgREST's request gate (authz.check_request) answers nobody else.
      const answer = await fetch(`${settings.SUPABASE_URL}/rest/v1/`, {
        headers: { apikey: settings.SUPABASE_SECRET_KEY, Authorization: `Bearer ${settings.SUPABASE_SECRET_KEY}` },
      });
      await answer.body?.cancel();
      assert.equal(answer.status, driver === "postgres" ? 502 : 200, "/rest/v1 on the gateway");
      assert.equal(await listening(ports.rest), driver === "supabase", "a listener on PostgREST's port");
    },

    close: ({ keep = false } = {}) => (closing ??= close(keep)),
  };
}

/** A real Word file, one paragraph per line. */
export const docx = (...lines) =>
  Packer.toBuffer(new Document({ sections: [{ children: lines.map((line) => new Paragraph(line)) }] }));

/** Lines that mean the driver or PostgREST let the application down. */
export function suspiciousLines(text) {
  const pattern =
    /PGRST\w*|Could not connect|not supported by the postgres driver|unsupported|sanitized-internal-error|[Ii]nternal server error|ECONNREFUSED|UnhandledPromise|Unhandled 'error'/;
  return text.split("\n").filter((line) => pattern.test(line));
}
