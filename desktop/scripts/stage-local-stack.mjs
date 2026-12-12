// Prepare the local-stack/app resources for electron-builder on the target OS.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { assertNoAiSdk, isAiSdk, stageFrontendFile } from "./bundle-support.mjs";
import { relocatePostgrest } from "./relocate-postgrest.mjs";
import { stackPaths } from "../src/local/config.js";

const root = path.resolve(import.meta.dirname, "../..");
const { bin, pgBin, postgres, initdb, postgrest, gotrue, gotrueMigrations } = stackPaths({ isPackaged: false });
const app = path.join(root, "desktop/local-stack/app");
const backend = path.join(app, "backend");
const standalone = path.join(root, "frontend/.next/standalone");

const services = [postgres, initdb, postgrest, gotrue, gotrueMigrations];
if (process.platform === "win32") {
  // The Windows supervisor uses a wrapper to start the real database.
  services.push(path.join(pgBin, "postgres.exe"), path.join(pgBin, "pg_ctl.exe"));
}
for (const service of services) {
  if (!existsSync(service)) throw new Error(`Missing ${service}. Run local:fetch first.`);
}
for (const file of ["backend/dist/index.js", "backend/dist/skill-catalog/catalog.json", "frontend/.next/standalone/frontend/server.js"]) {
  if (!existsSync(path.join(root, file))) throw new Error(`Missing ${file}. Run local:build first.`);
}
if (!process.env.npm_execpath) throw new Error("Run staging with npm run local:stage.");

// Recheck cached Mach-O files before signing. A signed app must never be patched.
if (process.platform === "darwin") relocatePostgrest(bin);
rmSync(app, { recursive: true, force: true, maxRetries: 3 });
execFileSync(process.execPath, [path.join(import.meta.dirname, "stage-source-notices.mjs"), app, path.join(bin, "notices")], {
  stdio: "inherit",
});

console.log("==> backend (dist, production dependencies, Node version check and database schema)");
for (const entry of ["dist", "package.json", "package-lock.json", "scripts/check-node-version.cjs", "schema.sql", "migrations"]) {
  cpSync(path.join(root, "backend", entry), path.join(backend, entry), { recursive: true, verbatimSymlinks: true });
}

// Use the same npm CLI that invoked us, including on Windows where npm.cmd
// cannot be launched directly. Only modify the staged package and lockfile.
function npm(...args) {
  execFileSync(process.execPath, [process.env.npm_execpath, ...args, "--omit=dev", "--no-audit", "--no-fund"], {
    cwd: backend,
    stdio: "inherit",
  });
}
npm("ci");
// Desktop models run on Pi. Remove the web AI SDK and its transitive packages.
const { dependencies } = JSON.parse(readFileSync(path.join(backend, "package.json"), "utf8"));
const webOnly = Object.keys(dependencies).filter(isAiSdk);
if (webOnly.length) npm("uninstall", ...webOnly);
assertNoAiSdk(readdirSync(backend, { recursive: true }).filter((file) => file.endsWith("package.json")));
execFileSync(process.execPath, [path.join(import.meta.dirname, "bundle-backend.mjs"), backend], { stdio: "inherit" });

// Preserve standalone/frontend/server.js and its traced dependency layout.
console.log("==> frontend (standalone server)");
cpSync(standalone, path.join(app, "frontend"), {
  recursive: true,
  verbatimSymlinks: true,
  filter: (file) => stageFrontendFile(path.relative(standalone, file)),
});
console.log(`==> staged into ${app}`);
