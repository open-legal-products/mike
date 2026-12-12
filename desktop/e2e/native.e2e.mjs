// Smoke-test the native services before the expensive web build. Launch
// through the same supervisor, from a path with spaces and a clean profile.
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { reportStartup } from "./boot-diagnostics.mjs";
import skills from "../src/local/skills.js";

const desktop = path.join(import.meta.dirname, "..");
const dir = mkdtempSync(path.join(tmpdir(), "Mike Desktop "));
const profile = path.join(dir, "profile");
process.resourcesPath = path.join(dir, "resources");
process.env.MIKE_USER_DATA_DIR = profile;
// The offline catalog is part of the subsequent web build.
skills.installBundledSkills = async () => {};
const { startLocalStack, stopLocalStack } = await import("../src/local/supervisor.js");
const stack = path.join(process.resourcesPath, "local-stack");
const ready = new Error("Native services ready");
try {
  cpSync(path.join(desktop, "local-stack", "bin"), path.join(stack, "bin"), { recursive: true, verbatimSymlinks: true });
  for (const name of ["schema.sql", "migrations"]) {
    cpSync(path.join(desktop, "../backend", name), path.join(stack, "app/backend", name), { recursive: true, verbatimSymlinks: true });
  }
  await startLocalStack({ isPackaged: true, getPath: () => profile }, (status) => {
    if (status === "Starting Mike services…") throw ready;
    console.log(status);
  });
} catch (error) {
  if (error !== ready) {
    reportStartup(profile, error.message);
    reportStartup(profile);
    throw new Error("Native services failed to start");
  }
  console.log("Native services started and stopped.");
} finally {
  await stopLocalStack();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
