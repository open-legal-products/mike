#!/usr/bin/env node
// Run the Playwright suite against the backend on plain Postgres, with no
// PostgREST running and no Docker:
//
//   npm run test:e2e:pg-direct                                  # every full-stack spec
//   npm run test:e2e:pg-direct -- e2e/critical-path.spec.ts
//   npm run test:e2e:pg-direct -- --driver=supabase             # the default driver, for comparison
//
// Any other argument goes to Playwright. Needs the npm packages of the
// repository root, backend/ and frontend/, and a Chromium for Playwright
// (npx playwright install chromium). Builds the backend and the web app first;
// --no-build uses the builds that are there.
//
// Everything runs as CI runs it: the built web app on port 3000, the API on
// 3001 (through scripts/run-role.sh, workers in threads), files on disk, and
// e2e/anthropic-stub.mjs as the model provider. The database stack is a new one
// on ports from PG_DIRECT_E2E_PORT_BASE (default 29840), deleted at the end.
// Installing the skill catalog downloads a public GitHub repository;
// --no-skills leaves it out, and the specs that expect default skills fail.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listening, openApp, REPORTING_OFF, suspiciousLines, systemEnv, until } from "../backend/scripts/lib/pg-direct-app.mjs";
import { createAnthropicStubServer } from "../e2e/anthropic-stub.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const args = process.argv.slice(2);
const take = (flag) => args.includes(flag) && Boolean(args.splice(args.indexOf(flag), 1));
const driverArg = args.find((argument) => argument.startsWith("--driver="));
if (driverArg) args.splice(args.indexOf(driverArg), 1);
const driver = driverArg?.slice(9) ?? "postgres";
const build = !take("--no-build");
const skills = !take("--no-skills");
const portBase = Number(process.env.PG_DIRECT_E2E_PORT_BASE ?? 29840);
const [webPort, apiPort, modelPort] = [3000, 3001, portBase + 5];

// Nothing of the developer's own environment but what a process needs to run.
const webEnv = { ...systemEnv(), ...REPORTING_OFF, NEXT_TELEMETRY_DISABLED: "1", API_BASE_URL: `http://localhost:${apiPort}` };
const step = (what, command, commandArgs, options) => {
  console.log(`> ${what}`);
  const { status } = spawnSync(command, commandArgs, { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"], ...options });
  assert.equal(status, 0, `${what} failed`);
};

for (const port of [webPort, apiPort]) assert.ok(!(await listening(port)), `port ${port} is in use; stop whatever holds it`);
if (build) {
  step("Building the backend", "npm", ["run", "build", "--prefix", "backend"], { env: { ...systemEnv(), ...REPORTING_OFF } });
  step("Building the web app", "npm", ["run", "build", "--prefix", "frontend"], { env: webEnv });
}

const model = createAnthropicStubServer();
await new Promise((resolve) => model.listen(modelPort, "127.0.0.1", resolve));
const modelEnv = { ANTHROPIC_API_KEY: "e2e-local-key", ANTHROPIC_BASE_URL: `http://127.0.0.1:${modelPort}/v1` };
const limits = [
  "GENERAL", "CHAT", "CHAT_CREATE", "UPLOAD", "BLOB_UPLOAD", "EXPORT", "DATA_DELETE", "UPLOAD_SESSION_MUTATION", "UPLOAD_SESSION_POLL",
  "AUTH_LOGIN", "AUTH_ACCOUNT", "AUTH_EMAIL", "AUTH_FLOW", "AUTH_MFA", "AUTH_MFA_USER",
];

let app;
let web;
let status = 1;
let keep = false;
try {
  console.log(`> Starting the stack, DB_DRIVER=${driver}`);
  app = await openApp({
    driver,
    portBase,
    apiPort,
    extraEnv: {
      ...modelEnv,
      FRONTEND_URL: `http://localhost:${webPort}`,
      API_PUBLIC_URL: `http://localhost:${webPort}/api`,
      ...Object.fromEntries(limits.map((name) => [`RATE_LIMIT_${name}_MAX`, "100000"])),
      RATE_LIMIT_UPLOAD_SESSION_CREATE_MAX_PER_HOUR: "100000",
      // The catalog CI tests with (.github/workflows/e2e.yml).
      MIKE_SKILLS_REF: "ce62e6a2d3f47e1d3567a4f2edc61898cfe9e78a",
    },
  });
  await app.assertDriver();
  if (skills) await app.syncSkills();
  const api = await app.startApi();

  const webLog = path.join(app.logs, "web.log");
  const out = createWriteStream(webLog);
  web = spawn(path.join(ROOT, "frontend/node_modules/.bin/next"), ["start", "--hostname", "127.0.0.1", "--port", String(webPort)], {
    cwd: path.join(ROOT, "frontend"),
    env: { ...webEnv, NODE_ENV: "production" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  web.stdout.pipe(out);
  web.stderr.pipe(out);
  // An anonymous 401 proves that the web app and the API have both answered.
  await until("the web app to reach the API", async () => {
    if (web.exitCode !== null) throw new Error(`the web app exited; see ${webLog}`);
    return (await fetch(`http://localhost:${webPort}/api/auth/session`).catch(() => null))?.status === 401;
  });

  // Not spawnSync: this process also serves the model provider.
  const playwright = spawn(path.join(ROOT, "node_modules/.bin/playwright"), ["test", ...(args.some((argument) => argument.startsWith("--project")) ? [] : ["--project=chromium"]), ...args], {
    cwd: ROOT,
    stdio: "inherit",
    env: {
      ...systemEnv(),
      ...REPORTING_OFF,
      ...modelEnv,
      ...(process.env.E2E_WORKERS ? { E2E_WORKERS: process.env.E2E_WORKERS } : {}),
      PLAYWRIGHT_EXTERNAL_STACK: "1",
      PLAYWRIGHT_BASE_URL: `http://localhost:${webPort}`,
      // Only for e2e/users.ts, which creates the accounts.
      SUPABASE_URL: app.settings.SUPABASE_URL,
      SUPABASE_SECRET_KEY: app.settings.SUPABASE_SECRET_KEY,
    },
  });
  status = await new Promise((resolve) => playwright.once("exit", resolve));
  await app.assertDriver();
  const lines = suspiciousLines(api.text());
  console.log(`API log: ${lines.length ? `${lines.length} lines to look at\n  ${[...new Set(lines)].slice(0, 20).join("\n  ")}` : "nothing unexpected"}`);
} catch (error) {
  console.error(error);
  status = 1;
} finally {
  keep = status !== 0;
  if (web && web.exitCode === null) {
    web.kill();
    await until("the web app to stop", () => web.exitCode !== null || web.signalCode !== null);
  }
  const kept = await app?.close({ keep });
  if (kept) console.log(`Logs are in ${kept}`);
  model.closeAllConnections();
  model.close();
}
process.exit(status ?? 1);
