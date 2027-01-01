// Starting the bundled Postgres.
//
// The server is started by pg_ctl, not run directly. On Windows postgres.exe
// refuses to run with an administrator's rights, which is how the app runs
// for someone who chose "Run as administrator" or turned UAC off, and how
// every program runs on a build machine; pg_ctl starts it without them. The
// same start is used on every system so that all of them are tested alike.
//
// pg_ctl leaves once the server is up, so the server is not this program's
// child. What comes back stands in for one as far as the supervisor needs:
// `exitCode` and `signalCode` say whether it is gone, and `kill` ends it.

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

/** The process id in the cluster's postmaster.pid, or null. */
function postmasterPid(pgdata) {
  try {
    const first = fs.readFileSync(path.join(pgdata, "postmaster.pid"), "utf8").split("\n")[0];
    const pid = Number(first);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** When the server that wrote postmaster.pid started (its third line), in milliseconds. */
function postmasterStarted(pgdata) {
  try {
    const started = Number(fs.readFileSync(path.join(pgdata, "postmaster.pid"), "utf8").split("\n")[2]);
    return Number.isInteger(started) && started > 0 ? started * 1000 : null;
  } catch {
    return null;
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Someone else's process is still a process.
    return error.code === "EPERM";
  }
}

/**
 * The server that has been starting in `pgdata` since `since` (a time in
 * milliseconds), when it is still there. The third line of postmaster.pid is
 * when its server started: a file from before `since` is one an earlier run
 * left, and the process id in it may by now be any program's.
 */
function serverStartedSince(pgdata, since) {
  try {
    const [first, , started] = fs.readFileSync(path.join(pgdata, "postmaster.pid"), "utf8").split("\n");
    const pid = Number(first);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    if (!(Number(started) >= Math.floor(since / 1000))) return null;
    return processAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

/** The server's own options, as pg_ctl hands them on: no quoting needed. */
function serverOptions(port, settings = {}) {
  return [
    `-p ${port}`,
    "-c listen_addresses=127.0.0.1",
    // Loopback only: no socket file in a shared folder.
    "-c unix_socket_directories=",
    ...Object.entries(settings).map(([name, value]) => `-c ${name}=${value}`),
  ].join(" ");
}

/**
 * Start the cluster in `pgdata` on a loopback port. The server's output goes
 * to `logFile`. Returns at once; the caller waits for the port to answer and
 * watches `exitCode` for a start that failed.
 */
function startPostgres({ pgCtl, pgdata, port, logFile, env, settings }) {
  const server = {
    pid: null,
    exitCode: null,
    signalCode: null,
    kill(signal) {
      if (server.pid !== null && processAlive(server.pid)) {
        try { process.kill(server.pid, signal); } catch { /* already gone */ }
      } else if (starter.exitCode === null && starter.signalCode === null) {
        starter.kill(signal);
      }
      return true;
    },
  };
  let watch = null;
  const ended = (code) => {
    if (watch) clearInterval(watch);
    if (server.exitCode === null) server.exitCode = code;
  };
  // -w: pg_ctl stays until the server accepts connections, and says so with
  // its exit code; a server that cannot start is reported, not left unseen.
  const launched = Date.now();
  const starter = spawn(
    pgCtl,
    ["start", "-D", pgdata, "-l", logFile, "-w", "-t", "60", "-o", serverOptions(port, settings)],
    { env, stdio: "ignore", windowsHide: true },
  );
  starter.on("error", () => ended(1));
  starter.on("exit", (code) => {
    // pg_ctl stops waiting after its time while the server it started may
    // still be coming up. Whether the server is gone is the server's to say:
    // one that is still there stays tracked, so that it is stopped with the
    // rest and not left running behind a start that failed.
    server.pid = code === 0 ? postmasterPid(pgdata) : serverStartedSince(pgdata, launched);
    if (server.pid === null) return ended(code || 1);
    watch = setInterval(() => {
      if (!processAlive(server.pid)) ended(code ?? 1);
    }, 200);
    // Watching must not keep the app open.
    watch.unref();
  });
  return server;
}

/** Ask the cluster's server to stop, and wait until it has. */
function stopPostgresAndWait({ pgCtl, pgdata, env, seconds = 20 }) {
  return spawnSync(pgCtl, ["stop", "-D", pgdata, "-m", "fast", "-w", "-t", String(seconds)], {
    env,
    stdio: "ignore",
    windowsHide: true,
  }).status === 0;
}

module.exports = { startPostgres, stopPostgresAndWait, postmasterPid, postmasterStarted, processAlive, serverOptions, serverStartedSince };
