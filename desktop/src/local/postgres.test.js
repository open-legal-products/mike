const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { postmasterPid, processAlive, serverOptions, serverStartedSince, startPostgres } = require("./postgres");

test("the server's options need no quoting on any system", () => {
  const options = serverOptions(42810, { fsync: "off" });
  assert.equal(options, "-p 42810 -c listen_addresses=127.0.0.1 -c unix_socket_directories= -c fsync=off");
  assert.doesNotMatch(options, /["']/);
});

test("the process id comes from the first line of postmaster.pid", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mike-pg-pid-"));
  try {
    assert.equal(postmasterPid(dir), null);
    fs.writeFileSync(path.join(dir, "postmaster.pid"), `${process.pid}\n${dir}\n1700000000\n`);
    assert.equal(postmasterPid(dir), process.pid);
    assert.equal(processAlive(process.pid), true);
    fs.writeFileSync(path.join(dir, "postmaster.pid"), "not a number\n");
    assert.equal(postmasterPid(dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a start that cannot happen is reported as an exit, not left waiting", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mike-pg-start-"));
  try {
    const server = startPostgres({
      pgCtl: path.join(dir, "no-such-pg_ctl"),
      pgdata: dir,
      port: 1,
      logFile: path.join(dir, "postgres.log"),
      env: process.env,
    });
    const deadline = Date.now() + 5_000;
    while (server.exitCode === null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.notEqual(server.exitCode, null);
    assert.equal(server.kill("SIGINT"), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// postmaster.pid outlives a server that was killed, and a process id is in
// time given to another program. Only a file written by a server that started
// since the start was asked for names that server.
test("a server counts as started only when its pid file is from this start", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mike-pg-since-"));
  const file = path.join(dir, "postmaster.pid");
  const now = Date.now();
  const second = Math.floor(now / 1000);
  try {
    assert.equal(serverStartedSince(dir, now), null, "no file, no server");
    fs.writeFileSync(file, `${process.pid}\n${dir}\n${second}\n42810\n`);
    assert.equal(serverStartedSince(dir, now), process.pid);
    fs.writeFileSync(file, `${process.pid}\n${dir}\n${second - 60}\n42810\n`);
    assert.equal(serverStartedSince(dir, now), null, "a file an earlier run left names nobody");
    fs.writeFileSync(file, `${process.pid}\n${dir}\n`);
    assert.equal(serverStartedSince(dir, now), null, "a file with no start time names nobody");
    fs.writeFileSync(file, `not a number\n${dir}\n${second}\n`);
    assert.equal(serverStartedSince(dir, now), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// pg_ctl gives up waiting after its time and exits with an error while the
// server it started may still be coming up. Taking that exit for the server's
// own left the server running behind a start that had failed.
test("a server still coming up when pg_ctl gives up is tracked, and can be stopped", {
  skip: process.platform === "win32" && "the pg_ctl fixture needs a POSIX executable",
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mike-pg-slow-"));
  const slowServer = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  t.after(() => {
    slowServer.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  // A "pg_ctl" whose server is up but not yet answering when the wait ends.
  const pgCtl = path.join(dir, "pg_ctl");
  fs.writeFileSync(pgCtl, [
    "#!/bin/sh",
    `printf '%s\\n%s\\n%s\\n' ${slowServer.pid} "$3" "$(date +%s)" > "$3/postmaster.pid"`,
    "exit 1",
    "",
  ].join("\n"), { mode: 0o755 });

  const server = startPostgres({ pgCtl, pgdata: dir, port: 1, logFile: path.join(dir, "postgres.log"), env: process.env });
  const wait = async (until) => {
    const deadline = Date.now() + 5_000;
    while (!until() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  };
  await wait(() => server.pid !== null || server.exitCode !== null);
  assert.equal(server.pid, slowServer.pid, "the server pg_ctl left is the one tracked");
  assert.equal(server.exitCode, null, "a server that is still there has not exited");

  server.kill("SIGTERM");
  await wait(() => server.exitCode !== null);
  assert.equal(server.exitCode, 1, "once the server is gone the failed start is reported");
  assert.equal(processAlive(slowServer.pid) && slowServer.exitCode === null && slowServer.signalCode === null, false);
});
