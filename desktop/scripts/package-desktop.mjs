// `npm run dist` packages Mike with the three services it runs (Postgres, the
// backend and the web server), on macOS and on Windows: it fetches Postgres,
// builds the backend and the web app, stages them into local-stack/ and runs
// electron-builder. `npm run dist:signed` (--signed) makes the signed release
// instead. Anything else on the command line goes to electron-builder.
//
// The fetch, build and stage steps are bash scripts. On Windows, run this
// from Git Bash, so that `bash` and the tools the scripts call are Git's.
import { execFileSync } from "node:child_process";
import path from "node:path";

const desktop = path.join(import.meta.dirname, "..");
const signed = process.argv.includes("--signed");
const builderOptions = process.argv.slice(2).filter((arg) => arg !== "--signed");

// The backend's native modules are installed for the machine that packages,
// so a build is for that machine's kind. The Windows build is x64
// (electron-builder*.json), as is the Postgres fetched for it.
const SUPPORTED = { darwin: ["arm64", "x64"], win32: ["x64"] };
if (!SUPPORTED[process.platform]?.includes(process.arch)) {
  throw new Error(`Mike is packaged on macOS and on 64-bit Intel Windows; this is ${process.platform} ${process.arch}`);
}
if (!process.env.npm_execpath) throw new Error("Run this through npm: npm run dist");

const scripts = ["local:fetch", "local:build", "local:stage", signed ? "dist:local:signed" : "dist:local"];
for (const script of scripts) {
  const args = [process.env.npm_execpath, "run", script];
  if (script === scripts.at(-1) && builderOptions.length) args.push("--", ...builderOptions);
  execFileSync(process.execPath, args, {
    cwd: desktop,
    stdio: "inherit",
  });
}
