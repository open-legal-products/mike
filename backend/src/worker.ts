// Standalone worker entrypoint — run background workers as their own
// process, container, or machine:
//
//   node dist/worker.js            (prod)
//   npx tsx src/worker.ts          (dev)
//
// Pair it with WORKERS_MODE=none on the API process so work runs exactly
// once. Scale-out is safe by construction: BullMQ partitions work per
// connection, and the DB queue's claim is FOR UPDATE SKIP LOCKED — N worker
// processes divide the jobs, never duplicate them.

// Load backend/.env before anything reads process.env, exactly like the API
// entrypoint does (app.ts's first import). Without this, `node dist/worker.js`
// on a bare-metal install — where configuration lives in .env, not in a
// container's environment block — dies at boot on the Supabase client's
// "SUPABASE_URL and SUPABASE_SECRET_KEY must be set" check. Compose deployments
// never noticed because compose injects real environment variables.
// instrument.ts loads dotenv itself and must precede every other import so
// Sentry can hook the HTTP client and queue libraries this process uses.
import "./instrument";

import { verifyAuth } from "./lib/auth/verify";
import { closeDb, verifyDatabase } from "./lib/db";
import { enforceDocumentLifecycleMigration } from "./lib/dbq/lifecycleGuard";
import {
  extractionLauncherWarnings,
  validateWorkerConfiguration,
} from "./lib/runtimeConfig";
import { assertRoleSecrets } from "./lib/roleSecrets";
import { failBoot } from "./lib/processLifecycle";
import { startAllWorkers, stopAllWorkers } from "./workerRuntime";
import { flushSentry, reportError } from "./lib/observability/sentry";
import { drainStdout } from "./lib/log";
import { flushToolActivity } from "./lib/toolActivity";
import { flushModelUsage } from "./lib/llm/usageRecorder";
import { log, tpl } from "./lib/log";

// A worker against an unmigrated database cannot run the cleanup kind at all,
// so it would fail every row it claims. Say so once, loudly, and stop — and
// only start claiming rows once the answer is in, so no job is touched by a
// worker the database cannot back.
async function main(): Promise<void> {
  // Without its own secrets, or a way to reach accounts, the jobs this process
  // claims would fail one at a time; name what is missing and stop before
  // claiming any.
  let stage = "role-secrets";
  try {
    assertRoleSecrets("worker");
    stage = "runtime-config";
    validateWorkerConfiguration();
    stage = "database-role";
    await verifyDatabase();
    stage = "auth-driver";
    await verifyAuth();
  } catch (err) {
    await failBoot(err, stage);
    return;
  }
  // Extraction jobs run the parser here when the API runs WORKERS_MODE=none.
  for (const warning of extractionLauncherWarnings()) {
    log.warn(tpl`[extraction] ${warning}`);
  }
  await enforceDocumentLifecycleMigration(undefined, undefined, { role: "worker" });
  startAllWorkers(undefined, { apiInProcess: false });
  console.log("Mike worker process running");
}

void main();

// KEEPALIVE. Everything startAllWorkers() creates is deliberately unref'd —
// it has to be, because the same code runs inside the API process and its
// timers must not stop that process from exiting. In the Redis topology the
// BullMQ workers' open sockets happen to hold the loop, which hides this; in
// Postgres mode (the default) nothing does, and `node dist/worker.js` starts
// the runner, logs that it is running, and exits within half a second.
// `process.on("SIGTERM")` does not keep the loop alive — signal handlers are
// not handles — so the entrypoint needs one ref'd handle of its own. This is
// it, and it is cleared on shutdown so the process can still exit promptly.
const keepAlive = setInterval(() => {}, 60_000);

let shuttingDown = false;
async function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Worker shutting down gracefully (${signal})`);
    clearInterval(keepAlive);
    const forceExit = setTimeout(() => {
        console.error("Worker graceful shutdown timed out — forcing exit");
        process.exit(1);
    }, 15_000);
    forceExit.unref();
    try {
        await stopAllWorkers();
        flushToolActivity();
        await flushModelUsage();
        await closeDb();
        await drainStdout();
        await flushSentry();
        process.exit(0);
    } catch (err) {
        reportError(err, { tags: { component: "worker-shutdown" } });
        console.error("Error during worker shutdown", err);
        await flushSentry();
        process.exit(1);
    }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
