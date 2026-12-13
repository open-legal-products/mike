import { execFileSync } from "node:child_process";
import { supportsLocalStack } from "../src/workspace.js";

if (!supportsLocalStack(process.platform, process.arch)) {
  throw new Error("Build the local workspace on Apple Silicon or Windows x64.");
}
if (process.platform === "win32") {
  await import("./fetch-windows.mjs");
} else {
  execFileSync("bash", ["fetch-local-stack.sh"], { cwd: import.meta.dirname, stdio: "inherit" });
}
