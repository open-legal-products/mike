const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { postmasterPid, processAlive, serverOptions, startPostgres } = require("./postgres");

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
