// Bundle the preview chat's Pi runtime (src/pi/runtime.mjs) into one file for
// packaging. The electron-builder configs ship bundle/pi/runtime.mjs in place
// of the source file, so app.asar carries no Pi packages or provider SDKs;
// those are devDependencies, which `npm start` and the tests load directly.
import * as esbuild from "esbuild";
import fs from "node:fs/promises";
import path from "node:path";
import { assertModuleUrlUse, assertNoAiSdk, thirdPartyNotices } from "./bundle-support.mjs";

const desktop = path.join(import.meta.dirname, "..");
const out = path.join(desktop, "bundle", "pi");
const outfile = path.join(out, "runtime.mjs");

// Pi's OAuth sign-in flows resolve from their own location; the runtime
// hands Pi an API key only, so they are never loaded.
const MODULE_URL_ALLOWED = new Set(["node_modules/@earendil-works/pi-ai/dist/auth/oauth/load.js"]);

await fs.rm(out, { recursive: true, force: true });
const result = await esbuild.build({
  entryPoints: [path.join(desktop, "src", "pi", "runtime.mjs")],
  absWorkingDir: desktop,
  bundle: true,
  platform: "node",
  format: "esm",
  // Bundling renames clashing declarations; code reads class and function
  // names (error names come from new.target.name).
  keepNames: true,
  // Electron's Node, which runs the shell.
  target: "node22",
  outfile,
  // CommonJS dependencies require Node's built-in modules.
  banner: { js: 'import { createRequire as __mikeCreateRequire } from "node:module";\nconst require = __mikeCreateRequire(import.meta.url);' },
  metafile: true,
  logLevel: "silent",
});
if (result.warnings.length > 0) {
  const messages = await esbuild.formatMessages(result.warnings, { kind: "warning" });
  throw new Error(`esbuild warned while bundling the Pi runtime:\n${messages.join("\n")}`);
}
const inputs = Object.keys(result.metafile.inputs);
assertNoAiSdk(inputs);
assertModuleUrlUse("runtime.mjs", await fs.readFile(outfile, "utf8"), "import.meta.url", MODULE_URL_ALLOWED,
  (line) => line.startsWith("const require = __mikeCreateRequire("));
const notices = await thirdPartyNotices(desktop, inputs, ["Third-party software bundled into Mike's preview chat runtime (runtime.mjs)."]);
await fs.writeFile(path.join(out, "runtime.THIRD_PARTY_NOTICES.txt"), notices.text);
console.log(`bundled the Pi runtime: ${inputs.length} modules from ${notices.packages} packages`);
