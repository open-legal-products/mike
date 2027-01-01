const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const net = require("node:net");
const {
  listenerPids,
  processBegan,
  BEGAN_SLACK_MS,
  listenersFromNetstat,
  listenersFromLsof,
  listenersFromSs,
} = require("./processes");

test("netstat's listeners are read by their columns, in any language", () => {
  const text = [
    "",
    "Aktive Verbindungen",
    "",
    "  Proto  Lokale Adresse         Remoteadresse          Status           PID",
    "  TCP    0.0.0.0:135            0.0.0.0:0              ABHÖREN         1084",
    "  TCP    127.0.0.1:42814        0.0.0.0:0              ABHÖREN         4321",
    "  TCP    [::]:42814             [::]:0                 ABHÖREN         4322",
    // A connection to the port is not a listener on it, nor is a longer port.
    "  TCP    127.0.0.1:50000        127.0.0.1:42814        HERGESTELLT     999",
    "  TCP    127.0.0.1:42814        127.0.0.1:50000        HERGESTELLT     4321",
    "  TCP    127.0.0.1:142814       0.0.0.0:0              ABHÖREN         77",
    "  UDP    0.0.0.0:42814          *:*                                    55",
    "",
  ].join("\r\n");
  assert.deepEqual([...listenersFromNetstat(text, 42814)].sort(), [4321, 4322]);
  assert.deepEqual([...listenersFromNetstat(text, 42815)], []);
});

test("lsof's and ss's listeners are read from their own formats", () => {
  assert.deepEqual([...listenersFromLsof("p4321\nf21\np4400\nf19\n")], [4321, 4400]);
  assert.deepEqual([...listenersFromLsof("")], []);
  assert.deepEqual(
    [...listenersFromSs('LISTEN 0 511 127.0.0.1:42814 0.0.0.0:* users:(("node",pid=4321,fd=21))\n')],
    [4321],
  );
  assert.deepEqual([...listenersFromSs("")], []);
});

// The real question, put to this system: the process that listens is named,
// and one that only exists is not.
test("the system names the process that listens on a port, and no other", async (t) => {
  const listener = spawn(process.execPath, ["-e",
    `const s = require("node:net").createServer(() => {}); s.listen(0, "127.0.0.1", () => console.log(s.address().port))`,
  ], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => listener.kill("SIGKILL"));
  const port = Number(await new Promise((resolve) => listener.stdout.once("data", (data) => resolve(String(data).trim()))));

  const pids = listenerPids(port);
  assert.ok(pids, "this system can be asked who listens on a port");
  assert.deepEqual([...pids], [listener.pid]);

  // A port nobody listens on.
  const free = await new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port: freed } = probe.address();
      probe.close(() => resolve(freed));
    });
  });
  assert.deepEqual([...listenerPids(free)], []);
});

// Asked of the real system, PowerShell included: the answer is a time close
// to when the process was started, and steady from one asking to the next.
test("when a process began is told to within a moment, and not at all for a process that is gone", async () => {
  const before = Date.now();
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  await new Promise((resolve) => child.once("spawn", resolve));
  const after = Date.now();
  const began = processBegan(child.pid);
  assert.equal(typeof began, "number");
  assert.ok(began >= before - BEGAN_SLACK_MS && began <= after + BEGAN_SLACK_MS, `began ${began - before} ms from the spawn`);
  assert.ok(Math.abs(processBegan(child.pid) - began) <= BEGAN_SLACK_MS);
  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  // Windows keeps a process it has ended for as long as anything holds it.
  if (process.platform !== "win32") assert.equal(processBegan(child.pid), null);
  assert.equal(processBegan(0), null);
});
