const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  assertBackendNodeSupported,
  hasExited,
  startLocalStack,
  stopLocalStack,
  localStackActive,
  sofficeCandidates,
} = require("./supervisor");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The stop loop and the boot-time crash detector both ask "is this child
// gone?". A process killed by a signal never gets an exit CODE — Node reports
// exitCode === null and signalCode === "SIGTERM". Reading exitCode alone
// therefore answers "still running" for a dead process, and a quit would sit
// through the whole deadline.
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
// skip the stop, orphaning Postgres on its fixed port. The quit path
// must see a booting stack as active, and a stop must end the boot without
// it spawning anything more.
test("a stop during boot ends the boot and leaves nothing running", {
  skip: process.platform === "win32" && "the bundled Postgres fixture needs a POSIX executable",
}, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mike-supervisor-"));
  const pgBin = path.join(tmp, "resources", "local-stack", "bin", "pg", "bin");
  fs.mkdirSync(pgBin, { recursive: true });
  // A "pg_ctl" whose server never becomes reachable, so the boot stays in
  // waitFor: `start` waits as the real one does, and `stop` ends that wait.
  fs.writeFileSync(path.join(pgBin, "pg_ctl"), [
    "#!/bin/sh",
    'if [ "$1" = start ]; then : >> "$5"; echo $$ > "$3/starting.pid"; exec sleep 30; fi',
    'if [ "$1" = stop ]; then kill "$(cat "$3/starting.pid")"; fi',
    "",
  ].join("\n"), { mode: 0o755 });
  const userData = path.join(tmp, "userData");
  fs.mkdirSync(path.join(userData, "local", "pgdata"), { recursive: true });
  fs.writeFileSync(path.join(userData, "local", "pgdata", "PG_VERSION"), "16\n");

  const originalResources = process.resourcesPath;
  process.resourcesPath = path.join(tmp, "resources");
  t.after(() => {
    process.resourcesPath = originalResources;
  });
  const app = { isPackaged: true, getPath: () => userData };

  const logs = path.join(userData, "local", "logs");
  const booting = startLocalStack(app);
  const deadline = Date.now() + 5_000;
  while (!fs.existsSync(path.join(logs, "postgres.log")) && Date.now() < deadline) await sleep(20);
  assert.equal(localStackActive(), true, "a booting stack must count as active");

  await stopLocalStack();
  await assert.rejects(booting, /stopped during boot/);
  assert.equal(localStackActive(), false);
  assert.deepEqual(fs.readdirSync(logs), ["postgres.log"], "no service starts after the stop");
});

// A service is found by its port. A program already on one (a copy of Mike
// that did not stop) would answer for the service started beside it, and the
// app would run against the wrong one without a sign of it.
test("refuses to start when a local port is already in use, and starts nothing", async (t) => {
  const { PORTS } = require("./config");
  const net = require("node:net");
  const squatter = net.createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    squatter.once("error", reject);
    squatter.listen(PORTS.frontend, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => squatter.close(resolve)));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mike-supervisor-"));
  const userData = path.join(tmp, "userData");
  const originalResources = process.resourcesPath;
  process.resourcesPath = path.join(tmp, "resources");
  t.after(() => {
    process.resourcesPath = originalResources;
  });
  const app = { isPackaged: true, getPath: () => userData };

  await assert.rejects(startLocalStack(app), new RegExp(`port ${PORTS.frontend} \\(frontend\\) is in use`));
  assert.equal(localStackActive(), false);
  assert.deepEqual(fs.readdirSync(path.join(userData, "local", "logs")), [], "no service was started");
});

// The backend and the web server outlive an app that was killed, and hold the
// ports the next start needs. The start ends the ones it wrote down, and
// leaves alone a process that merely has a noted process id.
test("services left by an app that was killed are ended before the next start", async (t) => {
  const { PORTS } = require("./config");
  const listener = spawn(process.execPath, ["-e",
    `require("node:net").createServer(() => {}).listen(${PORTS.backend}, "127.0.0.1", () => console.log("up"))`,
  ], { stdio: ["ignore", "pipe", "ignore"] });
  const bystander = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
  t.after(() => {
    listener.kill("SIGKILL");
    bystander.kill("SIGKILL");
  });
  await new Promise((resolve) => listener.stdout.once("data", resolve));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mike-supervisor-"));
  const userData = path.join(tmp, "userData");
  fs.mkdirSync(path.join(userData, "local"), { recursive: true });
  fs.writeFileSync(path.join(userData, "local", "services.json"), JSON.stringify([
    { name: "backend", pid: listener.pid, port: PORTS.backend, at: Date.now() },
    // Its port does not answer: whatever has this process id now is not ours.
    { name: "frontend", pid: bystander.pid, port: PORTS.frontend, at: Date.now() },
  ]));
  const originalResources = process.resourcesPath;
  process.resourcesPath = path.join(tmp, "resources");
  t.after(() => {
    process.resourcesPath = originalResources;
  });

  // Nothing is bundled in this fixture, so the start fails at the database;
  // what matters is that it got there, with the port free again.
  await assert.rejects(startLocalStack({ isPackaged: true, getPath: () => userData }), /initdb failed/);
  // The process is gone before this one has heard so.
  const heard = Date.now() + 5_000;
  while (!hasExited(listener) && Date.now() < heard) await sleep(20);
  assert.equal(hasExited(listener), true, "the service left behind was ended");
  assert.equal(hasExited(bystander), false, "a process whose port does not answer is left alone");
  assert.equal(fs.existsSync(path.join(userData, "local", "services.json")), false);
  await stopLocalStack();
});

// A process id noted by a run that was killed is in time given to another
// program, and the service's port may by then be held by something else. The
// two together used to be taken for the service, and the program that had
// the process id was ended. Only the process the system names as the port's
// listener is the service.
test("a noted process id that another program now has is left alone, whatever holds the port", async (t) => {
  const { PORTS } = require("./config");
  // Not the noted process: something else that has the service's port.
  const unrelated = spawn(process.execPath, ["-e",
    `require("node:net").createServer(() => {}).listen(${PORTS.backend}, "127.0.0.1", () => console.log("up"))`,
  ], { stdio: ["ignore", "pipe", "ignore"] });
  // The program that now has the process id the killed run wrote down.
  const bystander = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
  t.after(() => {
    unrelated.kill("SIGKILL");
    bystander.kill("SIGKILL");
  });
  await new Promise((resolve) => unrelated.stdout.once("data", resolve));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mike-supervisor-"));
  const userData = path.join(tmp, "userData");
  fs.mkdirSync(path.join(userData, "local"), { recursive: true });
  fs.writeFileSync(path.join(userData, "local", "services.json"), JSON.stringify([
    { name: "backend", pid: bystander.pid, port: PORTS.backend, at: Date.now() },
  ]));
  const originalResources = process.resourcesPath;
  process.resourcesPath = path.join(tmp, "resources");
  t.after(() => {
    process.resourcesPath = originalResources;
  });

  await assert.rejects(
    startLocalStack({ isPackaged: true, getPath: () => userData }),
    new RegExp(`port ${PORTS.backend} \\(backend\\) is in use`),
  );
  // Long enough for a signal to have landed.
  await sleep(300);
  assert.equal(hasExited(bystander), false, "the program with the noted process id is left alone");
  assert.equal(hasExited(unrelated), false, "so is whatever holds the port: the start says it is in the way");
  await stopLocalStack();
});

// The last of it: the program that was given the noted process id is itself
// the one on the service's port. It began after the service was noted, and a
// process cannot have been noted before it began.
test("a program that began after the note was written is not the service, even on the service's port", async (t) => {
  const { PORTS } = require("./config");
  const noted = Date.now() - 60_000;
  const later = spawn(process.execPath, ["-e",
    `require("node:net").createServer(() => {}).listen(${PORTS.backend}, "127.0.0.1", () => console.log("up"))`,
  ], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => later.kill("SIGKILL"));
  await new Promise((resolve) => later.stdout.once("data", resolve));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mike-supervisor-"));
  const userData = path.join(tmp, "userData");
  fs.mkdirSync(path.join(userData, "local"), { recursive: true });
  fs.writeFileSync(path.join(userData, "local", "services.json"), JSON.stringify([
    { name: "backend", pid: later.pid, port: PORTS.backend, at: noted },
    // A note with no time says nothing about which process it meant.
    { name: "backend", pid: later.pid, port: PORTS.backend },
  ]));
  const originalResources = process.resourcesPath;
  process.resourcesPath = path.join(tmp, "resources");
  t.after(() => {
    process.resourcesPath = originalResources;
  });

  await assert.rejects(
    startLocalStack({ isPackaged: true, getPath: () => userData }),
    new RegExp(`port ${PORTS.backend} \\(backend\\) is in use`),
  );
  await sleep(300);
  assert.equal(hasExited(later), false, "a program that began after the note is left alone");
  await stopLocalStack();
});

// The same for the database: pg_ctl signals whatever process postmaster.pid
// names. A file a killed run left, whose process id another program now has,
// must not get that program stopped because something holds Postgres's port.
test("a pid file whose process id another program now has does not get that program stopped", {
  skip: process.platform === "win32" && "the pg_ctl fixture needs a POSIX executable",
}, async (t) => {
  const { PORTS } = require("./config");
  const unrelated = spawn(process.execPath, ["-e",
    `require("node:net").createServer(() => {}).listen(${PORTS.postgres}, "127.0.0.1", () => console.log("up"))`,
  ], { stdio: ["ignore", "pipe", "ignore"] });
  const bystander = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
  t.after(() => {
    unrelated.kill("SIGKILL");
    bystander.kill("SIGKILL");
  });
  await new Promise((resolve) => unrelated.stdout.once("data", resolve));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mike-supervisor-"));
  const pgBin = path.join(tmp, "resources", "local-stack", "bin", "pg", "bin");
  fs.mkdirSync(pgBin, { recursive: true });
  // A "pg_ctl" that leaves a mark when it is asked to stop a server.
  const asked = path.join(tmp, "asked-to-stop");
  fs.writeFileSync(path.join(pgBin, "pg_ctl"), `#!/bin/sh\nif [ "$1" = stop ]; then : > "${asked}"; fi\n`, { mode: 0o755 });
  const userData = path.join(tmp, "userData");
  const pgdata = path.join(userData, "local", "pgdata");
  fs.mkdirSync(pgdata, { recursive: true });
  fs.writeFileSync(path.join(pgdata, "PG_VERSION"), "16\n");
  // Whichever process is named, the file is not that process's own: the
  // bystander listens on nothing, and the listener began after the file says.
  const originalResources = process.resourcesPath;
  process.resourcesPath = path.join(tmp, "resources");
  t.after(() => {
    process.resourcesPath = originalResources;
  });
  const longAgo = Math.floor(Date.now() / 1000) - 3600;
  for (const named of [bystander.pid, unrelated.pid]) {
    fs.writeFileSync(path.join(pgdata, "postmaster.pid"), `${named}\n${pgdata}\n${longAgo}\n${PORTS.postgres}\n`);
    await assert.rejects(
      startLocalStack({ isPackaged: true, getPath: () => userData }),
      new RegExp(`port ${PORTS.postgres} \\(postgres\\) is in use`),
    );
  }
  assert.equal(fs.existsSync(asked), false, "pg_ctl was not asked to stop anything");
  assert.equal(hasExited(bystander), false);
  assert.equal(hasExited(unrelated), false);
  await stopLocalStack();
});

test("LibreOffice is looked for where each system installs it", () => {
  assert.deepEqual(sofficeCandidates("darwin", {}), ["/Applications/LibreOffice.app/Contents/MacOS/soffice"]);
  assert.deepEqual(
    sofficeCandidates("win32", { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)" }),
    [
      "C:\\Program Files\\LibreOffice\\program\\soffice.exe",
      "C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe",
    ],
  );
  assert.deepEqual(sofficeCandidates("win32", {}), []);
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
    /Electron's Node\. Mike's backend needs Node >=22\.24\.0 .* this is Node 22\.14\.0/,
  );
  assert.doesNotThrow(() => assertBackendNodeSupported(backendDir, fakeNode("22.24.0")));
  // The Node this test runs on (the same floor applies to it).
  assert.doesNotThrow(() => assertBackendNodeSupported(backendDir));
});
