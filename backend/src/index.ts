// Sentry must hook http/express before anything else loads (see file).
import "./instrument";
import { WITHHELD_AT_START } from "./scopeRoleSecrets";
import type { Server } from "node:http";
import { Worker as ThreadWorker } from "node:worker_threads";
import path from "node:path";
import { app } from "./app";
import { finishSignInMail, verifySignIn } from "./lib/auth/session";
import { verifyAuth } from "./lib/auth/verify";
import { verifySessionSecret } from "./lib/auth/builtin/sessionSecret";
import { verifySessionLookup } from "./lib/auth/databaseSession";
import { authDriver, signInUrl } from "./lib/auth/driver";
import { closeDb, verifyDatabase } from "./lib/db";
import { databaseDriver } from "./lib/db/driver";
import { verifyUserLogin } from "./lib/db/userLogin";
import { dbAccessMode } from "./lib/dbAccessMode";
import { createServerSupabase } from "./lib/supabase";
import { preloadDesktopJournal, recoverDesktopChatTurns } from "./modules/chat/chat.service";
import { preloadPiModelLayer } from "./lib/llm/pi/load";
import { isDesktopBackend } from "./lib/desktop";
import { redisEnabled } from "./lib/dbq/driver";
import { enforceDocumentLifecycleMigration } from "./lib/dbq/lifecycleGuard";
import { firstRunSetupNotice } from "./modules/auth/auth.service";
import { validateMailConfiguration } from "./lib/mail/settings";
import { flushRateLimits } from "./lib/rateLimiter";
import { getAppJobsQueue } from "./lib/queue/appJobsQueue";
import { waitForRedisProducer } from "./lib/queue/connection";
import { manifestPublicKey } from "./lib/manifestSigning";
import {
  extractionLauncherWarnings,
  storagePublicEndpointWarnings,
  validateRuntimeConfiguration,
} from "./lib/runtimeConfig";
import { storageConfigurationWarnings } from "./lib/storageSettings";
import {
  startAllWorkers,
  stopAllWorkers,
  WORKER_ROLES,
  type WorkerRole,
} from "./workerRuntime";
import { reportError } from "./lib/observability/sentry";
import { drainStdout } from "./lib/log";
import { flushToolActivity } from "./lib/toolActivity";
import { flushModelUsage } from "./lib/llm/usageRecorder";
import {
  closeHttpServer,
  createShutdown,
  failBoot,
  listenOrFail,
} from "./lib/processLifecycle";
import { log, tpl } from "./lib/log";
import { enforceAuthGatewayRules } from "./lib/authGatewayGuard";
import { startLocalFiles, stopLocalFiles } from "./modules/local-files/localFiles.service";

const PORT = process.env.PORT ?? 3001;
const HOST = process.env.HOST?.trim() || undefined;

// Surface a malformed MANIFEST_SIGNING_KEY at boot rather than when someone's
// first export fails. Unset is a valid choice and means manifests go out
// unsigned; malformed is a misconfiguration, so stop rather than serve a
// deployment whose exports will fail later.
//
// Runs inside main() and is awaited: the fatal report has to be flushed to
// Sentry before exit, and while that flush is in flight nothing below may
// bind the port or start a worker — a process that has already decided to
// exit must not serve a request or claim a job in its last two seconds.
async function validateBootConfiguration(): Promise<void> {
  let stage = "runtime-config";
  try {
    validateRuntimeConfiguration(process.env, WITHHELD_AT_START);
    validateMailConfiguration();
    for (const warning of [
      ...storageConfigurationWarnings(),
      ...storagePublicEndpointWarnings(),
    ]) {
      log.warn(tpl`[storage] ${warning}`);
    }
    for (const warning of extractionLauncherWarnings()) {
      log.warn(tpl`[extraction] ${warning}`);
    }
    stage = "manifest-key";
    const signingKey = manifestPublicKey();
    if (signingKey) {
      console.log(`Export manifests signed with key ${signingKey.key_id}`);
    }
    stage = "database-role";
    await verifyDatabase();
    // The login requests act on, before the sign-in's own are compared with it.
    if (dbAccessMode() === "user" && databaseDriver() === "postgres") {
      await verifyUserLogin();
      // The database finds a session from its token, with the secret its
      // owner registered: this process's own, or the sign-in process's.
      if (authDriver() === "builtin") await (signInUrl() ? verifySessionLookup() : verifySessionSecret());
    }
    if (dbAccessMode() !== "user" && process.env.SIGN_IN_URL?.trim()) {
      console.log("[startup] SIGN_IN_URL is not used while DB_ACCESS_MODE is not user: this process signs people in itself");
    }
    stage = "auth-driver";
    await verifyAuth();
    await verifySignIn();
    const setupNotice = firstRunSetupNotice();
    if (setupNotice) console.log(setupNotice);
  } catch (err) {
    await failBoot(err, stage);
  }
}

function refuseStaleAuthGateway(error: Error): Promise<void> {
  return failBoot(error, "auth-gateway");
}

// A later recheck found the stale gateway while this process is serving:
// drain and stop the usual way instead of cutting requests off. The restart
// meets the same gateway at boot and is refused, and reported, there.
function stopForStaleAuthGateway(error: Error): Promise<void> {
  // Found before the port was bound (the first recheck can beat a slow
  // database check): this is still a boot refusal.
  if (!server?.listening) return failBoot(error, "auth-gateway");
  // A warning, not an error: the refused restart reports it once.
  console.warn(error.message);
  return shutdown("auth-gateway");
}

/**
 * Where background work runs, relative to this API process:
 *   "thread" (default) — worker_threads in this process, one per worker role:
 *            queue workers and maintenance run off the main event loop, so a
 *            CPU-heavy job can never starve HTTP requests, and upload
 *            processing has a thread of its own, so a stuck job can never
 *            stop uploads. Zero deployment changes.
 *   "inline" — on the main thread (the historical behavior; escape hatch,
 *            e.g. if a platform disallows worker_threads).
 *   "none"  — not here at all: a standalone worker process (src/worker.ts)
 *            runs them — a separate container or machine on the same
 *            Postgres/Redis.
 */
const WORKERS_MODE = (() => {
  const raw = process.env.WORKERS_MODE;
  return raw === "inline" || raw === "none" ? raw : "thread";
})();

const workerThreads = new Map<WorkerRole, ThreadWorker>();
let shuttingDown = false;

function spawnWorkerThread(role: WorkerRole): void {
  // In dev (tsx) this file is .ts and the thread entry must be too, loaded
  // through tsx's CJS require hook; in prod both are compiled .js in dist.
  const isTs = __filename.endsWith(".ts");
  const entry = path.join(
    __dirname,
    isTs ? "workerThread.ts" : "workerThread.js",
  );
  // Compiled mode inherits the parent's flags, including --enable-source-maps.
  // Explicit process.execArgv would reject V8 flags such as --max-old-space-size.
  const workerThread = new ThreadWorker(entry, {
    ...(isTs ? { execArgv: ["--require", "tsx/cjs"] } : {}),
    workerData: { role },
  });
  workerThreads.set(role, workerThread);
  workerThread.on("error", (err) => {
    // An uncaught throw inside the thread. The thread's own Sentry client
    // reports it with the real stack and job context; what arrives here is
    // a structured clone. Sentry groups, it does not deduplicate, so this
    // supervisor view is fingerprinted as its own issue ("a worker thread
    // crashed", with a count) rather than doubling every thread issue.
    reportError(err, {
      tags: { component: "worker-thread-supervisor", worker_role: role },
      fingerprint: ["worker-thread-supervisor-error"],
    });
    console.error(`[worker-thread:${role}] error`, err);
  });
  workerThread.on("exit", (code) => {
    if (workerThreads.get(role) === workerThread) workerThreads.delete(role);
    if (shuttingDown || code === 0) return;
    // A crashed worker thread must not silently kill all background
    // processing — respawn after a short pause. Durable state (db_jobs,
    // Redis) means nothing is lost across the gap.
    reportError(
      new Error(`Background worker thread exited with code ${code}`),
      {
        tags: { component: "worker-thread-supervisor", worker_role: role },
        extra: { exit_code: code },
        fingerprint: ["worker-thread-exit"],
      },
    );
    console.error(
      `[worker-thread:${role}] exited with code ${code}; respawning in 5s`,
    );
    setTimeout(() => spawnWorkerThread(role), 5_000).unref();
  });
}

/** How long the API waits for Redis before it starts serving. */
const REDIS_BOOT_WAIT_MS = 2_000;

let server: Server | null = null;

async function main(): Promise<void> {
  await validateBootConfiguration();
  // An upgrade that changed the image tag alone leaves the Compose gateway on
  // its old rules, with Auth's password sign-in open past the per-account
  // limit — see authGatewayGuard. Awaited before the port is bound, like the
  // checks around it.
  await enforceAuthGatewayRules({
    refuse: refuseStaleAuthGateway,
    refuseWhileServing: stopForStaleAuthGateway,
  });
  // Deploying this code against a database that has not run the
  // document-lifecycle migrations leaks storage silently and fails every
  // upload — see lifecycleGuard. The probe is AWAITED before the port is
  // bound and before any worker starts: a destructive request that arrives
  // while the check is still in flight would otherwise be served by code the
  // database cannot back. The guard exits the process when the migration is
  // provably absent and only warns when the answer is unavailable, so the
  // cost of gating is one round trip of boot latency, never a crash loop.
  await enforceDocumentLifecycleMigration();
  if (process.env.MIKE_DESKTOP_PI_JOURNAL_DIR) {
    await recoverDesktopChatTurns(createServerSupabase(), process.env.MIKE_DESKTOP_PI_JOURNAL_DIR);
  }
  // Bounded: Redis carries deliveries and shared counts, both of which have a
  // fallback, so an unreachable one delays the start but never prevents it.
  if (redisEnabled()) {
    // A queue's listeners report the connection's outages. Made here, because
    // an API without workers would otherwise have none until its first job.
    getAppJobsQueue();
    if (!(await waitForRedisProducer(REDIS_BOOT_WAIT_MS))) {
      log.warn("redis", "not reachable at start; serving without it until it is");
    }
  }

  server = listenOrFail(
    app,
    PORT,
    () => {
      console.log(
        `Mike backend running on port ${PORT} (workers: ${WORKERS_MODE})`,
      );
      if (WORKERS_MODE === "thread") {
        for (const role of WORKER_ROLES) spawnWorkerThread(role);
      } else if (WORKERS_MODE === "inline") {
        startAllWorkers();
      }
      // WORKERS_MODE === "none": a standalone worker process owns background
      // work (node dist/worker.js).
      // The desktop app's documents live in folders on this computer;
      // keeping them and the app in step is this (main) thread's work.
      startLocalFiles(createServerSupabase());
      if (isDesktopBackend()) {
        // Best effort: a turn loads these itself if this has not finished.
        void Promise.all([
          preloadPiModelLayer(),
          preloadDesktopJournal(),
        ]).catch(() => {});
      }
    },
    undefined,
    HOST,
  );
}

void main();

// Graceful shutdown: on SIGTERM/SIGINT (orchestrator rollout, Ctrl-C), stop
// accepting new connections, let in-flight requests/streams drain, stop the
// background workers wherever they run, then exit 0. A hard timeout guards
// against a connection or job that never drains.
async function stopBackgroundWork(): Promise<void> {
  await stopLocalFiles();
  // In-flight turns have drained by now: log what they counted.
  flushToolActivity();
  if (WORKERS_MODE === "inline") {
    await stopAllWorkers();
    // Inline jobs make tool calls too; log what they counted while stopping.
    flushToolActivity();
    await flushModelUsage();
    await drainStdout();
    return;
  }
  // The model usage this process recorded; worker threads write their own.
  await flushModelUsage();
  await drainStdout();
  await Promise.all(
    [...workerThreads.values()].map(
      (thread) =>
        new Promise<void>((resolve) => {
          const timeout = setTimeout(() => resolve(), 10_000);
          timeout.unref();
          thread.once("exit", () => {
            clearTimeout(timeout);
            resolve();
          });
          thread.postMessage("shutdown");
        }),
    ),
  );
}

const shutdown = createShutdown({
  // Set before anything stops so the worker threads' exits are not respawned.
  onStart: () => {
    shuttingDown = true;
  },
  // A message is sent after its request was answered: it is still that request's work.
  closeServer: async () => {
    await closeHttpServer(server).finally(finishSignInMail);
    await flushRateLimits();
  },
  // Last: everything above may still write.
  stopBackgroundWork: () => stopBackgroundWork().finally(closeDb),
});

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
