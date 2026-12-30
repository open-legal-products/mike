// Sentry bootstrap. This file must be the FIRST import of every backend
// entrypoint (src/index.ts, src/worker.ts, src/workerThread.ts, one-shot
// jobs): the Node SDK hooks `http` and Express through OpenTelemetry at init
// time, and modules loaded before init are never instrumented — errors
// would still be captured, but without the request URL, method, or user.
//
// dotenv runs first so SENTRY_DSN can live in backend/.env like every other
// setting. The role tag tells an event which runtime it came from; it is
// derived from how this process was started so the entrypoints stay
// one-line importers (SENTRY_ROLE overrides it when needed).
//
// scopeRoleSecrets comes straight after dotenv, before any module that reads
// the environment: it removes the secrets this process's role is not granted.

import "dotenv/config";
import "./scopeRoleSecrets";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { initSentry, type SentryRole } from "./lib/observability/sentry";
import { installErrorLogRedaction } from "./lib/log";

// Before anything can log: provider errors carry the prompt and the
// provider's response, and stdout goes to the host's log store.
installErrorLogRedaction();

function detectRole(): SentryRole {
  const override = process.env.SENTRY_ROLE;
  if (
    override === "api" ||
    override === "worker" ||
    override === "worker-thread" ||
    override === "job" ||
    override === "sign-in"
  ) {
    return override;
  }
  if (!isMainThread) return "worker-thread";
  const entry = path.basename(process.argv[1] ?? "");
  if (entry.startsWith("worker")) return "worker";
  if (entry.startsWith("syncSkills")) return "job";
  if (entry.startsWith("signIn")) return "sign-in";
  return "api";
}

initSentry(detectRole());
