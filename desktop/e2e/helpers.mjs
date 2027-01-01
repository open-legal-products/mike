// What the suites that launch the app share (shell.e2e.mjs, services.e2e.mjs).

import path from "node:path";

/**
 * The app `npm run dist` (or dist:local, dist:shell) leaves unpacked in
 * dist/, for MIKE_E2E_PACKAGED=1. A Mac build follows the machine it was made
 * on (dist/mac-arm64 on Apple silicon, dist/mac on Intel); a Windows build is
 * always x64 (dist/win-unpacked).
 */
export function packagedAppBinary(desktopDir) {
  if (process.platform === "win32") {
    return path.join(desktopDir, "dist", "win-unpacked", "MikeOSS.exe");
  }
  if (process.platform === "darwin") {
    const directory = process.arch === "arm64" ? "mac-arm64" : "mac";
    return path.join(desktopDir, "dist", directory, "MikeOSS.app", "Contents", "MacOS", "MikeOSS");
  }
  throw new Error("Mike is packaged on macOS and Windows only; name another build with MIKE_E2E_BINARY");
}

// After a run that was killed, macOS stops the next launch of the same app to
// ask whether to reopen its windows, and no window opens until someone
// answers. Every suite launches with this so one failed run cannot stall the
// next.
export const LAUNCH_ARGS = process.platform === "darwin" ? ["-ApplePersistenceIgnoreState", "YES"] : [];
