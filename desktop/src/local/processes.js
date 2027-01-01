// Which process holds a local port, and when a process began.
//
// A process id written down by a run that was killed says little by the next
// start: the system gives the number to another program in time. These ask
// the system itself, so that only the process that really is the service is
// ever ended. Each answers null when the system could not be asked.
const { spawnSync } = require("child_process");
const path = require("path");

function ask(program, args, timeout = 5_000) {
  const out = spawnSync(program, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout,
    env: {
      ...process.env,
      // Where lsof and ss live is not on every app's PATH.
      PATH: [process.env.PATH, "/usr/sbin", "/usr/bin", "/sbin", "/bin"].filter(Boolean).join(path.delimiter),
      // Dates in one form, whatever language the system speaks.
      LC_ALL: "C",
    },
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
 * When a process began, in milliseconds since 1970, to within a second or
 * two (Linux works it out afresh each time it is asked). A program that is
 * later given the same process id began later, which is what tells the two
 * apart. Windows is asked through PowerShell, which takes about a second:
 * fine for a start that follows a crash, and nothing is asked on any other.
 */
function processBegan(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === "win32") {
    const powershell = path.join(
      process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
    );
    const text = ask(powershell, [
      "-NoProfile", "-NonInteractive", "-Command",
      `[DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`,
    ], 20_000);
    const began = text === null ? NaN : Number(text.trim());
    return text !== null && text.trim() !== "" && Number.isFinite(began) ? began : null;
  }
  const text = ask("ps", ["-o", "lstart=", "-p", String(pid)]);
  const began = text === null ? NaN : Date.parse(text.trim());
  return Number.isFinite(began) ? began : null;
}

/** How far apart two readings of one process's beginning can be. */
const BEGAN_SLACK_MS = 2_000;

module.exports = { listenerPids, processBegan, BEGAN_SLACK_MS, listenersFromNetstat, listenersFromLsof, listenersFromSs };
