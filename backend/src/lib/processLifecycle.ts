// Boot-failure and graceful-shutdown mechanics for the API entrypoint
// (src/index.ts). They live here, with their side effects injected, because
// index.ts starts a server and registers signal handlers at import time and
// so cannot be exercised by a unit test.

import type { Server } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  flushSentry,
  markErrorHandled,
  reportError,
} from "./observability/sentry";

export interface LifecycleEffects {
  report: typeof reportError;
  /** Operator-facing log line; the console bridge watches console.error. */
  logError: (...args: unknown[]) => void;
  logInfo: (...args: unknown[]) => void;
  flush: () => Promise<void>;
  exit: (code: number) => void;
  /**
   * Remembers boot failures across restarts (createBootReportMarker). Absent
   * means every boot failure is reported, with no count.
   */
  bootReports?: BootReportMarker;
}

export interface BootReportMarker {
  /**
   * Record one failed boot. `repeat` is true when the same failure was
   * already reported recently, so this one is logged but not reported again.
   * `boots` is how many boots in a row have now failed this way, when known.
   */
  failed(err: unknown, stage: string): { repeat: boolean; boots?: number };
  /** A boot got as far as listening: the run of failed boots is over. */
  succeeded(): void;
}

const BOOT_REPORT_INTERVAL_MS = 24 * 60 * 60_000;
const BOOT_REPORT_MARKER_PREFIX = "mike-backend-boot-failure-reports";
const BOOT_REPORT_MARKER_ENTRIES = 50;
const BOOT_FAILURE_COUNT_MAX = 100_000;

/**
 * What makes two boot failures the same one: the stage, the error's code and
 * the configuration field NAMES it lists. Never the message or a value. An
 * error without a code has nothing safe to compare, so it has no identity
 * and is always reported.
 */
export function bootFailureIdentity(err: unknown, stage: string): string | null {
  if (!err || typeof err !== "object") return null;
  const { code, configurationFields } = err as {
    code?: unknown;
    configurationFields?: unknown;
  };
  if (typeof code !== "string" || !code) return null;
  const fields = Array.isArray(configurationFields)
    ? [...new Set(configurationFields.filter((field) => typeof field === "string"))].sort()
    : [];
  return [stage, code, fields.join(",")].join("|");
}

type BootReport = { reportedAt: number; boots: number };

/**
 * The marker file of the install this process belongs to, named by a hash of
 * its working directory, entry script and dotenv path. Two installs on one
 * machine share the OS temp directory, and one must not suppress the other's
 * report. Only the truncated hash is written; the paths are not.
 */
function installMarkerName(): string {
  const install = [
    process.cwd(),
    process.argv[1] ?? "",
    process.env.DOTENV_CONFIG_PATH ?? "",
  ].join("\0");
  const hash = createHash("sha256").update(install).digest("hex").slice(0, 16);
  return `${BOOT_REPORT_MARKER_PREFIX}-${hash}.json`;
}

/**
 * Remembers, in a small file in the OS temp directory, which boot failures
 * were reported, when, and how many boots in a row have failed that way, so
 * a restart loop reports a failure once a day instead of once per restart.
 * Each install has a file of its own (installMarkerName).
 *
 * A supervisor (`restart: unless-stopped` in docker-compose.yml) restarts a
 * backend that refuses to boot, and every restart is a new process: Sentry's
 * in-memory repeat budget starts empty each time, so one install with a
 * placeholder secret sent a fatal event per restart (MIKE-BACKEND-5M). The
 * temp directory outlives the process and, in a container, the restarts of
 * that container.
 *
 * Fails open: when the file cannot be read or written the failure is
 * reported, exactly as it was before this existed, without a count. The file
 * holds failure identities (bootFailureIdentity), timestamps and counts,
 * nothing else.
 */
export function createBootReportMarker(
  options: { file?: string; now?: () => number; intervalMs?: number } = {},
): BootReportMarker {
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? BOOT_REPORT_INTERVAL_MS;
  const markerFile = () =>
    options.file ?? path.join(tmpdir(), installMarkerName());

  /** The stored reports still worth keeping; a missing file is no reports. */
  function read(file: string, at: number): Map<string, BootReport> | null {
    const reports = new Map<string, BootReport>();
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT" ? reports : null;
    }
    try {
      const stored: unknown = JSON.parse(text);
      if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
        return reports;
      }
      for (const [identity, value] of Object.entries(stored)) {
        const { reportedAt, boots } = (value ?? {}) as Partial<BootReport>;
        if (
          typeof reportedAt === "number" &&
          reportedAt <= at &&
          at - reportedAt < 2 * intervalMs &&
          Number.isSafeInteger(boots) &&
          (boots as number) >= 0
        ) {
          reports.set(identity, { reportedAt, boots: boots as number });
        }
      }
    } catch {
      // Not JSON: nothing is known to have been reported.
    }
    return reports;
  }

  // Written beside the marker and renamed over it: `wx` refuses a path that
  // already exists and rename replaces a symlink rather than following it,
  // so a shared temp directory cannot redirect the write. The draft name is
  // random: a container's backend is always pid 1, so a pid-named draft left
  // behind by a crash would refuse every later write.
  function write(file: string, reports: Map<string, BootReport>): void {
    const kept = [...reports].slice(-BOOT_REPORT_MARKER_ENTRIES);
    const draft = `${file}.${randomBytes(8).toString("hex")}.tmp`;
    writeFileSync(draft, JSON.stringify(Object.fromEntries(kept)), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(draft, file);
  }

  return {
    failed(err, stage) {
      const identity = bootFailureIdentity(err, stage);
      if (identity === null) return { repeat: false };
      try {
        const file = markerFile();
        const at = now();
        const reports = read(file, at);
        if (!reports) return { repeat: false };
        const previous = reports.get(identity);
        const repeat =
          previous !== undefined && at - previous.reportedAt < intervalMs;
        const boots = Math.min((previous?.boots ?? 0) + 1, BOOT_FAILURE_COUNT_MAX);
        // A boot that failed another way ends the other failures' runs.
        for (const report of reports.values()) report.boots = 0;
        reports.delete(identity);
        reports.set(identity, {
          reportedAt: repeat ? previous.reportedAt : at,
          boots,
        });
        write(file, reports);
        return { repeat, boots };
      } catch {
        // Not recorded: this failure is still reported, and so is the next.
        return { repeat: false };
      }
    },
    succeeded() {
      try {
        const file = markerFile();
        const reports = read(file, now());
        if (!reports || ![...reports.values()].some((report) => report.boots > 0)) {
          return;
        }
        // What was reported stays reported; only the runs end.
        for (const report of reports.values()) report.boots = 0;
        write(file, reports);
      } catch {
        // The next failed boot continues a count that should have ended.
      }
    },
  };
}

export const processEffects: LifecycleEffects = {
  report: reportError,
  logError: (...args) => console.error(...args),
  logInfo: (...args) => console.log(...args),
  flush: flushSentry,
  exit: (code) => process.exit(code),
  bootReports: createBootReportMarker(),
};

/**
 * Report a boot failure once, tell the operator why, and exit 1.
 *
 * A failure already reported in the last 24 hours (a restart loop) is not
 * reported again; the operator's log line and the exit code do not change.
 * A report says how many boots in a row have failed this way, when known.
 *
 * The Error OBJECT goes to console.error, not just its message. Sentry's
 * console bridge files every console.error as its own event and recognises
 * an error that reportError() already sent only by object identity; a
 * logged string is new text to it, so one failed boot used to arrive as two
 * issues ("Failure in boot" plus a context-free "Failure in application").
 */
export async function failBoot(
  err: unknown,
  stage: string,
  effects: LifecycleEffects = processEffects,
): Promise<void> {
  const record = effects.bootReports?.failed(err, stage);
  if (record?.repeat) {
    // Handled, so the console bridge does not file the log line below.
    markErrorHandled(err);
  } else {
    effects.report(err, {
      tags: {
        component: "boot",
        stage,
        ...(record?.boots ? { boot_failure_count: record.boots } : {}),
      },
      level: "fatal",
    });
  }
  effects.logError("Mike backend failed to start:", err);
  await effects.flush();
  effects.exit(1);
}

interface Listenable {
  listen(port: number | string, callback: (error?: Error) => void): Server;
  listen(
    port: number | string,
    host: string,
    callback: (error?: Error) => void,
  ): Server;
}

/**
 * Bind the HTTP port, failing the boot when binding fails.
 *
 * Express 5 hands a listen error (EADDRINUSE, EACCES) to the listen callback
 * instead of throwing. Treating that callback as "listening" left a process
 * that bound nothing yet logged "running", started its workers and stayed up
 * until someone stopped it — at which point closing the never-opened server
 * failed with ERR_SERVER_NOT_RUNNING and was filed as a shutdown error.
 */
export function listenOrFail(
  app: Listenable,
  port: number | string,
  onListening: () => void,
  effects: LifecycleEffects = processEffects,
  host?: string,
): Server {
  const onListen = (error?: Error) => {
    if (error) {
      void failBoot(error, "listen", effects);
      return;
    }
    effects.bootReports?.succeeded();
    onListening();
  };
  return host ? app.listen(port, host, onListen) : app.listen(port, onListen);
}

/**
 * Stop accepting connections and wait for in-flight requests to drain.
 * A server that is not running (never bound, or already closed) is already
 * in the state shutdown wants, so that is success rather than an error.
 */
export function closeHttpServer(
  server: Pick<Server, "close"> | null,
): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((err) => {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (!err || code === "ERR_SERVER_NOT_RUNNING") {
        resolve();
      } else {
        reject(err);
      }
    });
  });
}

export interface ShutdownOptions {
  closeServer: () => Promise<void>;
  stopBackgroundWork: () => Promise<void>;
  /** Called once, before anything is stopped (e.g. to silence respawns). */
  onStart?: () => void;
  timeoutMs?: number;
  effects?: LifecycleEffects;
}

/**
 * Graceful shutdown: stop accepting connections, let in-flight requests
 * drain, stop background work, flush telemetry, exit 0. Idempotent: a second
 * signal (Ctrl-C twice, SIGINT then SIGTERM from a supervisor) while the
 * first shutdown is running is ignored rather than racing it. A genuine
 * failure is still reported, tagged with the step that failed.
 */
export function createShutdown({
  closeServer,
  stopBackgroundWork,
  onStart,
  timeoutMs = 15_000,
  effects = processEffects,
}: ShutdownOptions): (signal: string) => Promise<void> {
  let started = false;
  return async (signal) => {
    if (started) return;
    started = true;
    onStart?.();
    effects.logInfo(`Shutting down gracefully (${signal})`);
    const forceExit = setTimeout(() => {
      effects.logError("Graceful shutdown timed out — forcing exit");
      effects.exit(1);
    }, timeoutMs);
    forceExit.unref();
    let stage = "shutdown-http";
    try {
      await closeServer();
      stage = "shutdown-workers";
      await stopBackgroundWork();
      stage = "shutdown-flush";
      await effects.flush();
      clearTimeout(forceExit);
      effects.logInfo("Shutdown complete");
      effects.exit(0);
    } catch (err) {
      clearTimeout(forceExit);
      effects.report(err, { tags: { component: "shutdown", stage } });
      effects.logError("Error during graceful shutdown", err);
      await effects.flush();
      effects.exit(1);
    }
  };
}
