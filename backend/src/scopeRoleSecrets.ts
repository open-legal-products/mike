// Drop the secrets this process's role is not granted (lib/roleSecrets.ts).
//
// Imported for its side effect by instrument.ts, directly after dotenv and
// before anything else: other modules read the environment as they load, and
// a secret must be gone before one of them can copy it.
//
// scripts/run-role.sh already starts a container's process without them. This
// covers what that cannot: a bare-metal install's backend/.env, which dotenv
// has just read, and a worker thread, which starts with a copy of the API's
// environment.

import path from "node:path";
import { isMainThread } from "node:worker_threads";
import {
  assertStorageBrokerSeparation,
  processRoles,
  scopeEnvironment,
} from "./lib/roleSecrets";

export const PROCESS_ROLES = processRoles({
  entry: path.basename(process.argv[1] ?? ""),
  mainThread: isMainThread,
  workersMode: process.env.WORKERS_MODE,
});

// Before scoping, which would hide what the process was given: an API told to
// use the storage broker refuses to start while it could still bypass it.
assertStorageBrokerSeparation(PROCESS_ROLES);

/** What this process was started with and is not granted; already removed. */
export const WITHHELD_AT_START: readonly string[] =
  scopeEnvironment(PROCESS_ROLES);
