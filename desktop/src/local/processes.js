// Which process holds a local port, and when a process began.
//
// A process id written down by a run that was killed says little by the next
// start: the system gives the number to another program in time. These ask
// the system itself, so that only the process that really is the service is
// ever ended. Each answers null when the system could not be asked.
const { spawnSync } = require("child_process");
const path = require("path");

function ask(program, args) {
  const out = spawnSync(program, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5_000,
    // Where lsof and ss live is not on every app's PATH.
    env: { ...process.env, PATH: [process.env.PATH, "/usr/sbin", "/usr/bin", "/sbin", "/bin"].filter(Boolean).join(path.delimiter) },
  });
  return out.error || typeof out.stdout !== "string" ? null : out.stdout;
}

/**
 * `netstat -ano`: a listening socket has nobody at the far end. The state
 * column is not read, since Windows prints it in the system's language.
 *   TCP    127.0.0.1:42814    0.0.0.0:0    LISTENING    4321
 */
function listenersFromNetstat(text, port) {
  const pids = new Set();
  for (const line of text.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length !== 5 || cols[0] !== "TCP") continue;
    if (!cols[1].endsWith(`:${port}`)) continue;
    if (cols[2] !== "0.0.0.0:0" && cols[2] !== "[::]:0") continue;
    const pid = Number(cols[4]);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return pids;
}

/** `lsof -Fp`: one `p<pid>` line for each process. */
function listenersFromLsof(text) {
  const pids = new Set();
  for (const line of text.split("\n")) {
    const found = /^p(\d+)$/.exec(line.trim());
    if (found) pids.add(Number(found[1]));
  }
  return pids;
}

/** `ss -ltnp`: `users:(("node",pid=4321,fd=21))` at the end of each line. */
function listenersFromSs(text) {
  const pids = new Set();
  for (const found of text.matchAll(/\bpid=(\d+)/g)) pids.add(Number(found[1]));
  return pids;
}

/** The ids of the processes listening on a TCP port of this computer. */
function listenerPids(port, platform = process.platform) {
  if (platform === "win32") {
    const netstat = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "netstat.exe");
    const text = ask(netstat, ["-ano"]);
    return text === null ? null : listenersFromNetstat(text, port);
  }
  const lsof = ask("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"]);
  if (lsof !== null) return listenersFromLsof(lsof);
  // A Linux without lsof.
  const ss = ask("ss", ["-H", "-ltnp", "sport", "=", `:${port}`]);
  return ss === null ? null : listenersFromSs(ss);
}

/**
 * When a process began, as the system words it: the same for as long as the
 * process lives, and different for another that is later given its id.
 * Windows has no quick way to ask, and needs none: ending a process there is
 * done at once (see stopServicesLeftBehind in ./supervisor.js).
 */
function processBegan(pid, platform = process.platform) {
  if (platform === "win32") return null;
  const text = ask("ps", ["-o", "lstart=", "-p", String(pid)]);
  const began = text === null ? "" : text.trim();
  return began === "" ? null : began;
}

module.exports = { listenerPids, processBegan, listenersFromNetstat, listenersFromLsof, listenersFromSs };
