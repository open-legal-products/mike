#!/usr/bin/env node
// Run the Playwright suite against the backend on plain Postgres, with no
// PostgREST running and no Docker:
//
//   npm run test:e2e:pg-direct                                  # every full-stack spec
//   npm run test:e2e:pg-direct -- e2e/critical-path.spec.ts
//   npm run test:e2e:pg-direct -- --driver=supabase             # through PostgREST, for comparison
//   npm run test:e2e:pg-direct -- --auth=builtin                # no GoTrue and no gateway either: Postgres alone
//
// With the built-in sign-in the API mails its links to a catcher that
// e2e/builtin-auth.spec.ts starts, and that spec's last word is about an API
// without a mail server, whose screens are others: it is started at the end.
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
import { listening, NO_MAIL, openApp, REPORTING_OFF, suspiciousLines, systemEnv, until } from "../backend/scripts/lib/pg-direct-app.mjs";
import { createAnthropicStubServer } from "../e2e/anthropic-stub.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const args = process.argv.slice(2);
const take = (flag) => args.includes(flag) && Boolean(args.splice(args.indexOf(flag), 1));
const driverArg = args.find((argument) => argument.startsWith("--driver="));
if (driverArg) args.splice(args.indexOf(driverArg), 1);
const driver = driverArg?.slice(9) ?? "postgres";
const auth = take("--auth=builtin") ? "builtin" : "supabase";
const build = !take("--no-build");
const skills = !take("--no-skills");
const portBase = Number(process.env.PG_DIRECT_E2E_PORT_BASE ?? 29840);
const [webPort, apiPort, modelPort] = [3000, 3001, portBase + 5];
const smtpPort = auth === "builtin" ? portBase + 7 : null;
const BUILTIN_SPEC = "e2e/builtin-auth.spec.ts";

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
  "AUTH_LOGIN", "AUTH_EMAIL", "AUTH_FLOW", "AUTH_MFA", "AUTH_MFA_USER",
  // The built-in sign-in keeps its own: checkForgedAddress runs into it.
  ...(auth === "builtin" ? [] : ["AUTH_ACCOUNT"]),
];

/** Whoever names another network with every guess is still one, to the web app and so to the API behind it. */
async function checkForgedAddress(url) {
  const statuses = [];
  for (let i = 1; i <= 12; i += 1) {
    const response = await fetch(`${url}/api/auth/login`, {
      method: "POST",
      headers: { Origin: url, "Content-Type": "application/json", "X-Forwarded-For": `198.51.100.${i}, 203.0.113.${i}` },
      body: JSON.stringify({ email: "forged-address@mike.local", password: "a guess" }),
    });
    await response.body?.cancel();
    statuses.push(response.status);
  }
  assert.deepEqual(statuses, [...Array(10).fill(400), 429, 429], "answers to guesses with a made-up X-Forwarded-For");
  console.log("ok   a made-up X-Forwarded-For does not get more guesses through the web app");
}

let app;
let web;
let status = 1;
let keep = false;
try {
  console.log(`> Starting the stack, DB_DRIVER=${driver} AUTH_DRIVER=${auth}`);
  app = await openApp({
    driver,
    auth,
    portBase,
    apiPort,
    smtpPort,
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
    // All that docs/plain-postgres.md has an operator tell the web app about
    // the built-in sign-in, when no proxy is in front.
    env: { ...webEnv, NODE_ENV: "production", AUTH_DRIVER: auth },
    stdio: ["ignore", "pipe", "pipe"],
  });
  web.stdout.pipe(out);
  web.stderr.pipe(out);
  // An anonymous 401 proves that the web app and the API have both answered.
  await until("the web app to reach the API", async () => {
    if (web.exitCode !== null) throw new Error(`the web app exited; see ${webLog}`);
    return (await fetch(`http://localhost:${webPort}/api/auth/session`).catch(() => null))?.status === 401;
  });

  if (auth === "builtin") await checkForgedAddress(`http://localhost:${webPort}`);

  /** Not spawnSync: this process also serves the model provider. */
  const playwright = (playwrightArgs, extraEnv = {}) => {
    const child = spawn(path.join(ROOT, "node_modules/.bin/playwright"), ["test", ...(args.some((argument) => argument.startsWith("--project")) ? [] : ["--project=chromium"]), ...playwrightArgs], {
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
        AUTH_DRIVER: auth,
        ...(auth === "builtin"
          ? { DATABASE_URL: app.ownerUrl }
          : { SUPABASE_URL: app.settings.SUPABASE_URL, SUPABASE_SECRET_KEY: app.settings.SUPABASE_SECRET_KEY }),
        ...extraEnv,
      },
    });
    return new Promise((resolve) => child.once("exit", resolve));
  };
  status = await playwright(args, smtpPort ? { E2E_SMTP_PORT: String(smtpPort) } : {});
  let log = api.text();
  // Unless it was asked for other specs only.
  if (status === 0 && smtpPort && (args.includes(BUILTIN_SPEC) || !args.some((argument) => argument.includes(".spec.")))) {
    console.log("> The same sign-in without a mail server");
    await app.stop(api);
    const without = await app.startApi(NO_MAIL, "api-no-mail");
    status = await playwright(["--no-deps", BUILTIN_SPEC, "--grep", "without a mail server"]);
    log += without.text();
  }
  await app.assertDriver();
  if (auth === "builtin") console.log("Nothing listened on the ports of GoTrue, PostgREST and the gateway, before or after");
  const lines = suspiciousLines(log);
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
