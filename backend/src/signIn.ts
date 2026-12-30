// The built-in sign-in's `/auth` routes as a process apart from the API
// (docs/deployment.md, "Sign-in as its own process"):
//   scripts/run-role.sh sign-in node dist/signIn.js
// Bind it where only the API reaches it: its limits go by the caller's
// network address, which it takes from what the API says.

import "dotenv/config";
import "./instrument";
import "./scopeRoleSecrets";
import type { Server } from "node:http";
import { verifySessionSecret } from "./lib/auth/builtin/sessionSecret";
import { finishSignInMail, verifySignIn } from "./lib/auth/session";
import { validateSignInConfiguration } from "./lib/auth/signInProcess";
import { verifyAuth } from "./lib/auth/verify";
import { closeDb } from "./lib/db";
import { verifyUserLogin } from "./lib/db/userLogin";
import { validateMailConfiguration } from "./lib/mail/settings";
import { closeHttpServer, createShutdown, failBoot, listenOrFail } from "./lib/processLifecycle";
import { flushRateLimits } from "./lib/rateLimiter";
import { assertRoleSecrets } from "./lib/roleSecrets";
import { signInApp } from "./signInApp";

const PORT = process.env.SIGN_IN_PORT?.trim() || "3003";
const HOST = process.env.SIGN_IN_HOST?.trim() || "127.0.0.1";

let server: Server | null = null;

async function main(): Promise<void> {
  let stage = "runtime-config";
  try {
    assertRoleSecrets("sign-in");
    validateSignInConfiguration();
    validateMailConfiguration();
    stage = "database-role";
    await verifyUserLogin();
    stage = "auth-driver";
    await verifyAuth();
    await verifySignIn();
    await verifySessionSecret();
  } catch (error) {
    await failBoot(error, stage);
    return;
  }
  server = listenOrFail(signInApp, PORT, () => console.log(`Mike sign-in running on ${HOST}:${PORT}`), undefined, HOST);
}

void main();

const shutdown = createShutdown({
  onStart: () => {},
  closeServer: async () => {
    await closeHttpServer(server).finally(finishSignInMail);
    await flushRateLimits();
  },
  stopBackgroundWork: () => closeDb(),
});

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
