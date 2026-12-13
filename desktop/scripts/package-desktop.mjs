import { execFileSync } from "node:child_process";
import path from "node:path";
import { supportsLocalStack } from "../src/workspace.js";

const desktop = path.join(import.meta.dirname, "..");
const signed = process.argv.includes("--signed");
const builderOptions = process.argv.slice(2).filter((arg) => arg !== "--signed");
// The local stack includes platform-specific services and Node modules.
// Keep cross-building the Windows server-only installer from macOS possible.
const crossWindows = builderOptions.includes("--win") && process.platform !== "win32";
if (crossWindows) console.log("Building the Windows shell. Run on Windows x64 to include the local workspace.");
if (signed && (process.platform !== "darwin" || crossWindows)) {
  throw new Error("dist:signed uses Developer ID signing on macOS only.");
}
const scripts = !crossWindows && supportsLocalStack(process.platform, process.arch)
  ? ["local:fetch", "local:build", "local:stage", signed ? "dist:local:signed" : "dist:local"]
  : [signed ? "dist:shell:signed" : "dist:shell"];
for (const script of scripts) {
  const args = [process.env.npm_execpath, "run", script];
  if (script === scripts.at(-1) && builderOptions.length) args.push("--", ...builderOptions);
  execFileSync(process.execPath, args, {
    cwd: desktop,
    stdio: "inherit",
  });
}
