// Dev mode uses these outputs in place. local:stage copies them into the app.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { localEnvironment } from "../src/local/environment.js";

const root = path.resolve(import.meta.dirname, "../..");
const backend = path.join(root, "backend");
const frontend = path.join(root, "frontend");
const output = path.join(frontend, ".next");

// Invoke the installed Node entry points directly. Windows' .cmd wrappers
// require a command shell, which would also reinterpret paths with spaces.
console.log("==> backend (tsc)");
execFileSync(process.execPath, ["node_modules/typescript/bin/tsc"], { cwd: backend, stdio: "inherit" });

console.log("==> bundled skill catalog (downloaded at build, installed offline)");
execFileSync(process.execPath, [path.join(import.meta.dirname, "bundle-skills.js")], { stdio: "inherit" });

console.log("==> frontend (next build, standalone, local reporting disabled)");
rmSync(output, { recursive: true, force: true, maxRetries: 3 });
execFileSync(process.execPath, ["node_modules/next/dist/bin/next", "build", "--webpack"], {
  cwd: frontend,
  stdio: "inherit",
  // Never pass the skill importer's GitHub token or other build credentials to Next.
  env: localEnvironment({
    NEXT_OUTPUT_STANDALONE: "1",
    SENTRY_AUTH_TOKEN: "",
    SENTRY_ORG: "",
    SENTRY_PROJECT: "",
    NODE_OPTIONS: "--max-old-space-size=3072",
  }),
});

// Next traces the server from the repository root but leaves static assets
// and public/ out. A traced developer .env must not configure local runs.
const app = path.join(output, "standalone", "frontend");
for (const directory of [".next/static", "public"]) {
  const source = path.join(frontend, directory);
  const target = path.join(app, directory);
  rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  if (directory !== "public" || existsSync(source)) {
    cpSync(source, target, { recursive: true, verbatimSymlinks: true });
  }
}
for (const name of readdirSync(app)) {
  if (/^\.env(?:\.|$)/i.test(name)) rmSync(path.join(app, name));
}
