// Bundle the staged backend (stage-local-stack.sh) into a few files and keep
// only the packages that must stay on disk, so the app does not ship the
// backend's whole production install.
//
// Usage: node scripts/bundle-backend.mjs STAGED_BACKEND_DIR
//
// The staged backend holds the tsc output and `npm ci --omit=dev` without the
// AI SDK. Afterwards dist/ holds:
//   main.js                     the API and its worker threads, one copy
//   index.js, workerThread.js   entry points the supervisor and the API start
//   process.js                  the isolated extraction child
//   googleDriveExtractChild.js  the Google Drive parser child
//   workflow-catalog/           the offline workflows, unchanged
// Bundled code runs from dist/, so __dirname is dist/ everywhere; the backend
// resolves those child entry points with path.join(__dirname, name).
import * as esbuild from "esbuild";
import { existsSync } from "node:fs";
import { builtinModules } from "node:module";
import fs from "node:fs/promises";
import path from "node:path";
import { assertModuleUrlUse, assertNoAiSdk, LICENSE_FILE, thirdPartyNotices } from "./bundle-support.mjs";

const backend = path.resolve(process.argv[2] ?? "");
if (!process.argv[2] || !existsSync(path.join(backend, "dist", "index.js"))) {
  throw new Error("Usage: bundle-backend.mjs STAGED_BACKEND_DIR (holding dist/index.js)");
}
const dist = path.join(backend, "dist");
const nodeModules = path.join(backend, "node_modules");

// Absent from the staged install (the web's model layer only); left as
// imports so the desktop fails to load them exactly as it did unbundled.
const AI_SDK = ["ai", "@ai-sdk/*", "@openrouter/ai-sdk-provider"];

// Packages that stay installed and load at run time from node_modules:
//   pdfjs-dist                  pdf.mjs loads pdf.worker.mjs beside it and
//                               @napi-rs/canvas through createRequire; the
//                               backend reads its standard_fonts by path.
//   @earendil-works/pi-codemode the script tool's sandbox starts a worker
//                               thread from a file beside its own module.
//                               Only the package root: pi-durable's imports
//                               of its pure subpaths are bundled.
// Their dependencies (@napi-rs/canvas, quickjs-wasi) stay with them.
// msgpackr's optional native encoder (msgpackr-extract) goes: only BullMQ
// uses msgpackr, and the desktop queues on Postgres (no REDIS_URL).
const RUNTIME_PACKAGES = ["pdfjs-dist", "@earendil-works/pi-codemode"];

// Only reached when the backend runs from TypeScript source (tsx).
const SOURCE_RUN_ONLY = ["tsx/cjs"];

// The modules allowed to resolve a path from their own location
// (import.meta.url). Bundled, that location is the bundle, so each needs a
// reason it is never reached on the desktop:
//   pi-ai OAuth sign-in flows: the backend hands Pi API keys only.
//   pi-ai's Bedrock fallback loader: backend/src/lib/llm/pi/load.ts registers
//   Pi's literal loader (lazy-bedrock-provider) before any request.
const MODULE_URL_ALLOWED = new Set([
  "node_modules/@earendil-works/pi-ai/dist/auth/oauth/load.js",
  "node_modules/@earendil-works/pi-ai/dist/api/bedrock-converse-stream.lazy.js",
]);
const MODULE_URL = "__mikeModuleUrl";

const piCodemodeRoot = {
  name: "pi-codemode-root",
  setup(build) {
    build.onResolve({ filter: /^@earendil-works\/pi-codemode$/ }, (args) => ({ path: args.path, external: true }));
  },
};

async function bundle(entry, outfile) {
  const result = await esbuild.build({
    ...entry,
    // Module paths in the output and the metafile are relative to the backend.
    absWorkingDir: backend,
    bundle: true,
    platform: "node",
    format: "cjs",
    // Bundling renames clashing declarations; code reads class and function
    // names (error names come from new.target.name).
    keepNames: true,
    // Electron's Node, which runs the backend.
    target: "node22",
    outfile,
    external: [...AI_SDK, "pdfjs-dist", "pdfjs-dist/*", ...SOURCE_RUN_ONLY],
    plugins: [piCodemodeRoot],
    define: { "import.meta.url": MODULE_URL },
    banner: { js: `const ${MODULE_URL} = require("node:url").pathToFileURL(__filename).href;` },
    metafile: true,
    logLevel: "silent",
  });
  if (result.warnings.length > 0) {
    const messages = await esbuild.formatMessages(result.warnings, { kind: "warning" });
    throw new Error(`esbuild warned while bundling ${path.basename(outfile)}:\n${messages.join("\n")}`);
  }
  return result.metafile;
}

const out = path.join(backend, "dist.bundled");
await fs.rm(out, { recursive: true, force: true });
await fs.mkdir(out);

const entries = {
  index: "./dist/index.js",
  workerThread: "./dist/workerThread.js",
};
const metafiles = [
  await bundle({
    stdin: {
      contents: `const entries = {\n${Object.entries(entries).map(([name, file]) => `  ${name}: () => require(${JSON.stringify(file)}),`).join("\n")}\n};\nexports.run = (name) => entries[name]();\n`,
      resolveDir: backend,
      sourcefile: "desktop-backend-entries.js",
      loader: "js",
    },
  }, path.join(out, "main.js")),
  await bundle({ entryPoints: [path.join(dist, "lib/extraction/process.js")] }, path.join(out, "process.js")),
  await bundle({ entryPoints: [path.join(dist, "lib/integrations/googleDriveExtractChild.js")] }, path.join(out, "googleDriveExtractChild.js")),
];
for (const name of Object.keys(entries)) {
  await fs.writeFile(path.join(out, `${name}.js`), `"use strict";\nrequire("./main.js").run(${JSON.stringify(name)});\n`);
}

const inputs = [...new Set(metafiles.flatMap((metafile) => Object.keys(metafile.inputs)))];
assertNoAiSdk(inputs);
for (const file of ["main.js", "process.js", "googleDriveExtractChild.js"]) {
  const source = await fs.readFile(path.join(out, file), "utf8");
  assertModuleUrlUse(file, source, MODULE_URL, MODULE_URL_ALLOWED, (line) => line.startsWith(`const ${MODULE_URL} =`));
}

// Every package the bundles still import at run time must resolve after the
// pruning below, unless it was missing from the install already (optional
// peers such as bufferutil, and the AI SDK), which then fails as before.
const isBuiltin = (specifier) => specifier.startsWith("node:") || builtinModules.includes(specifier.split("/")[0]);
const packageName = (specifier) => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
const runtimeImports = [...new Set(metafiles.flatMap((metafile) => Object.values(metafile.outputs)
  .flatMap((output) => output.imports.filter((entry) => entry.external && !isBuiltin(entry.path)).map((entry) => packageName(entry.path)))))];
const installedBefore = runtimeImports.filter((name) => existsSync(path.join(nodeModules, name, "package.json")));

await fs.cp(path.join(dist, "workflow-catalog"), path.join(out, "workflow-catalog"), { recursive: true });

// Bundling drops each package's own license files; keep them beside the code.
const notices = await thirdPartyNotices(backend, inputs, [
  "Third-party software bundled into Mike's desktop backend (dist/*.js).",
  "Packages that stay installed under node_modules/ carry their own license files.",
]);
await fs.writeFile(path.join(out, "THIRD_PARTY_NOTICES.txt"), notices.text);

await fs.rm(dist, { recursive: true });
await fs.rename(out, dist);

// node_modules keeps RUNTIME_PACKAGES and everything they depend on.
function resolvePackage(name, fromDir) {
  for (let dir = fromDir; dir.startsWith(backend); dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", name);
    if (existsSync(path.join(candidate, "package.json"))) return candidate;
  }
  return null;
}
const keep = new Set();
async function keepPackage(name, fromDir, required) {
  const dir = resolvePackage(name, fromDir);
  if (!dir) {
    if (required) throw new Error(`${name} is not installed in the staged backend`);
    return;
  }
  if (keep.has(dir)) return;
  keep.add(dir);
  const manifest = JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8"));
  for (const dependency of Object.keys(manifest.dependencies ?? {})) await keepPackage(dependency, dir, true);
  // Optional and peer dependencies count when installed (canvas's platform build).
  for (const dependency of Object.keys({ ...manifest.optionalDependencies, ...manifest.peerDependencies })) {
    await keepPackage(dependency, dir, false);
  }
}
for (const name of RUNTIME_PACKAGES) await keepPackage(name, backend, true);

async function prunePackages(modulesDir) {
  for (const entry of await fs.readdir(modulesDir, { withFileTypes: true })) {
    const full = path.join(modulesDir, entry.name);
    if (entry.name.startsWith("@") && entry.isDirectory()) {
      await prunePackages(full);
      if ((await fs.readdir(full)).length === 0) await fs.rmdir(full);
    } else if (keep.has(full)) {
      if (existsSync(path.join(full, "node_modules"))) await prunePackages(path.join(full, "node_modules"));
    } else {
      await fs.rm(full, { recursive: true, force: true });
    }
  }
}
await prunePackages(nodeModules);
const lost = installedBefore.filter((name) => !existsSync(path.join(nodeModules, name, "package.json")));
if (lost.length > 0) throw new Error(`The bundles import ${lost.join(", ")} at run time, but pruning removed it`);

// Files the kept packages never load: source maps, type declarations,
// TypeScript sources and documentation. License and notice files stay.
const UNUSED_FILE = /\.(map|ts|mts|cts|md|markdown)$/i;
async function pruneFiles(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await pruneFiles(full);
    else if (UNUSED_FILE.test(entry.name) && !LICENSE_FILE.test(entry.name)) await fs.rm(full);
  }
}
await pruneFiles(nodeModules);

// pdfjs-dist: the backend loads legacy/build/pdf.mjs, which loads
// pdf.worker.mjs beside it, plus the font, cmap, ICC and wasm data.
const pdfjs = path.join(nodeModules, "pdfjs-dist");
for (const unused of ["build", "web", "image_decoders", "types", "webpack.mjs", "legacy/web", "legacy/image_decoders"]) {
  await fs.rm(path.join(pdfjs, unused), { recursive: true, force: true });
}
for (const file of await fs.readdir(path.join(pdfjs, "legacy/build"))) {
  if (!["pdf.mjs", "pdf.worker.mjs"].includes(file)) await fs.rm(path.join(pdfjs, "legacy/build", file));
}

console.log(`bundled ${inputs.length} modules from ${notices.packages} packages; kept ${keep.size} packages in node_modules`);
