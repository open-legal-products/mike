// The regular Apple Silicon download carries the same frontend, services and
// workflows as Mike's original self-contained Mac app. Other platforms use
// the portable shell until their native services are available.
import { execFileSync } from "node:child_process";
import path from "node:path";

const desktop = path.join(import.meta.dirname, "..");
const signed = process.argv.includes("--signed");
const builderOptions = process.argv.slice(2).filter((arg) => arg !== "--signed");
const scripts = process.platform === "darwin" && process.arch === "arm64"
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
