const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  assertBackendNodeSupported,
  hasExited,
  initdbArgs,
  postgresOptions,
  stopPostgres,
  serviceError,
  startPostgrest,
  startLocalStack,
  stopLocalStack,
  localStackActive,
} = require("./supervisor");
const { dataPaths, stackPaths } = require("./config");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("the Windows package uses the supervisor and resolves PostgREST beside libpq", (t) => {
  const original = process.resourcesPath;
  process.resourcesPath = path.resolve("Mike Desktop", "resources");
  t.after(() => { process.resourcesPath = original; });
  const paths = stackPaths({ isPackaged: true }, "win32");
  const bin = path.join(process.resourcesPath, "local-stack", "bin");
  const pg = path.join(bin, "pg", "bin");
  assert.equal(paths.initdb, path.join(pg, "initdb.exe"));
  assert.equal(paths.postgres, path.join(pg, "mike-postgres.exe"));
  assert.equal(paths.postgrest, path.join(pg, "postgrest.exe"));
  assert.equal(paths.gotrue, path.join(bin, "gotrue.exe"));
  const mac = stackPaths({ isPackaged: true }, "darwin");
  assert.equal(mac.postgres, path.join(pg, "postgres"));
  assert.equal(mac.postgrest, path.join(bin, "postgrest"));
});

test("Windows stores the database and secrets locally and respects isolated profiles", () => {
  const app = { getPath: () => path.resolve("profile") };
  const env = { LOCALAPPDATA: path.resolve("Local AppData") };
  const root = path.join(env.LOCALAPPDATA, "Mike", "local");
  assert.equal(dataPaths(app, "win32", env).pgdata, path.join(root, "pgdata"));
  assert.equal(dataPaths(app, "win32", env).secretsFile, path.join(root, "secrets.json"));
  for (const paths of [
    dataPaths(app, "win32", { ...env, MIKE_USER_DATA_DIR: app.getPath() }),
    dataPaths(app, "win32", {}),
    dataPaths(app, "darwin", env),
  ]) assert.equal(paths.root, path.join(app.getPath(), "local"));
});

test("Windows keeps the database path out of pg_ctl's shell command and uses clean shutdown", () => {
  const profile = "C:\\Users\\A & B\\Mike\\pgdata";
  assert.deepEqual(initdbArgs(profile, "win32"),
    ["-D", profile, "-U", "postgres", "-E", "UTF8", "--locale=C"]);
  assert.deepEqual(postgresOptions(profile, 42810, "win32"),
    { args: ["42810"], env: { PGDATA: profile }, stdin: "pipe" });
  const signals = [];
  const child = { stdin: { destroy: () => signals.push("EOF") }, kill: (signal) => signals.push(signal) };
  stopPostgres(child, "win32");
  stopPostgres(child, "darwin");
  assert.deepEqual(signals, ["EOF", "SIGINT"]);
});

test("Windows DLL loading failures are distinguishable from a database error", () => {
  assert.equal(serviceError("initdb", 0xc0000135).code, "MIKE_MISSING_RUNTIME");
  assert.equal(serviceError("postgres", -1073741515).code, "MIKE_MISSING_RUNTIME");
  assert.equal(serviceError("postgres", 1).code, undefined);
});

// Use a real child and the normal readiness and shutdown code. A stale
// child in the supervisor list would fail the next readiness check.
for (const [platform, code, failures, attempts] of [
  ["win32", 3, 2, 3],
  ["win32", 3, 3, 3],
  ["win32", 1, 1, 1],
  ["darwin", 3, 1, 1],
]) {
  test(`PostgREST on ${platform} after ${failures} exit(s) with ${code} starts ${attempts} time(s)`, async (t) => {
    const logs = fs.mkdtempSync(path.join(os.tmpdir(), "Mike data API "));
    t.after(async () => {
      await stopLocalStack();
      fs.rmSync(logs, { recursive: true, force: true, maxRetries: 3 });
    });
    const count = path.join(logs, "attempts");
    const ready = path.join(logs, "ready");
    const script = `
      const fs = require("node:fs");
      const [count, ready] = process.argv.slice(1);
      fs.appendFileSync(count, "x");
      if (fs.statSync(count).size <= ${failures}) process.exit(${code});
      fs.writeFileSync(ready, "ready");
      setInterval(() => {}, 1000);
    `;
    const startup = startPostgrest({
      bin: process.execPath, dirs: { logs }, platform,
      args: ["-e", script, count, ready], probe: () => fs.existsSync(ready),
    });
    if (failures < attempts) await startup;
    else await assert.rejects(startup, new RegExp(`postgrest exited with code ${code}`));
    assert.equal(fs.statSync(count).size, attempts);
  });
}

test("a missing service reports a boot failure instead of an unhandled spawn error", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "Mike Missing "));
  const original = process.resourcesPath;
  const previousProfile = process.env.MIKE_USER_DATA_DIR;
  process.env.MIKE_USER_DATA_DIR = tmp;
  process.resourcesPath = path.join(tmp, "resources");
  t.after(() => {
    if (previousProfile === undefined) delete process.env.MIKE_USER_DATA_DIR;
    else process.env.MIKE_USER_DATA_DIR = previousProfile;
    process.resourcesPath = original;
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  });
  const data = path.join(tmp, "local", "pgdata");
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, "PG_VERSION"), "17\n");
  await assert.rejects(startLocalStack({ isPackaged: true, getPath: () => tmp }), { code: "ENOENT" });
  assert.equal(localStackActive(), false);
});

// The stop loop and the boot-time crash detector both ask "is this child
// gone?". A process killed by a signal never gets an exit CODE — Node reports
// exitCode === null and signalCode === "SIGTERM" — which is exactly how
// PostgREST leaves on every quit. Reading exitCode alone therefore answered
// "still running" for a dead process, and Cmd+Q sat through the whole 10 s
// deadline.
test("hasExited is true for a child killed by a signal, not only for a clean exit code", async () => {
  const killed = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
  const clean = spawn(process.execPath, ["-e", "process.exit(3)"]);
  assert.equal(hasExited(killed), false, "a running child has not exited");
  killed.kill("SIGTERM");
  const deadline = Date.now() + 5_000;
  while ((!hasExited(killed) || !hasExited(clean)) && Date.now() < deadline) await sleep(20);
  assert.equal(killed.exitCode, null, "signal death carries no exit code (the trap)");
  assert.equal(killed.signalCode, "SIGTERM");
  assert.equal(hasExited(killed), true);
  assert.equal(clean.exitCode, 3);
  assert.equal(hasExited(clean), true);
});

// Cmd+Q during the first-run boot used to find localStackRunning() false and
// skip the stop, orphaning postgres/gotrue on the fixed ports. The quit path
// must see a booting stack as active, and a stop must end the boot without
// it spawning anything more.
test("a stop during boot ends the boot and leaves nothing running", {
  skip: process.platform === "win32" && "the bundled Postgres fixture needs a POSIX executable",
}, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mike-supervisor-"));
  const pgBin = path.join(tmp, "resources", "local-stack", "bin", "pg", "bin");
  fs.mkdirSync(pgBin, { recursive: true });
  // A "postgres" that never becomes reachable, so the boot stays in waitFor.
  fs.writeFileSync(path.join(pgBin, "postgres"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
  const userData = path.join(tmp, "userData");
  fs.mkdirSync(path.join(userData, "local", "pgdata"), { recursive: true });
  fs.writeFileSync(path.join(userData, "local", "pgdata", "PG_VERSION"), "16\n");

  const originalResources = process.resourcesPath;
  process.resourcesPath = path.join(tmp, "resources");
  t.after(() => {
    process.resourcesPath = originalResources;
  });
  const app = { isPackaged: true, getPath: () => userData };

  const statuses = [];
  const booting = startLocalStack(app, (msg) => statuses.push(msg));
  const deadline = Date.now() + 5_000;
  while (!statuses.includes("Starting database…") && Date.now() < deadline) await sleep(20);
  assert.equal(localStackActive(), true, "a booting stack must count as active");

  await stopLocalStack();
  await assert.rejects(booting, /stopped during boot/);
  assert.equal(localStackActive(), false);
  assert.ok(!statuses.includes("Starting auth…"), "no service starts after the stop");
});

// The backend runs on Electron's bundled Node. A Node below the backend's
// engines floor crashed it at boot inside undici (MIKE-BACKEND-3R), so the
// supervisor refuses to start the stack on one, naming the cause.
test("refuses to start the backend on an Electron whose Node is below the backend's engines floor", () => {
  const backendDir = path.resolve(__dirname, "../../../backend");
  const fakeNode = (version) => ({
    NODE_OPTIONS: `--import="data:text/javascript,Object.defineProperty(process,'versions',{value:{...process.versions,node:'${version}'}})"`,
  });
  assert.throws(
    () => assertBackendNodeSupported(backendDir, fakeNode("22.14.0")),
    /Electron's Node\. Mike's backend needs Node >=22\.19\.0 .* this is Node 22\.14\.0/,
  );
  assert.doesNotThrow(() => assertBackendNodeSupported(backendDir, fakeNode("22.22.0")));
  // The Node this test runs on (the same floor applies to it).
  assert.doesNotThrow(() => assertBackendNodeSupported(backendDir));
});
