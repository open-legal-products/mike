import { execFile, execFileSync } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

// A Playwright "filechooser" listener would suppress the native dialog.
export async function selectWindowsFile(app, page, selector, absolutePath) {
  const input = page.locator(selector);
  await input.waitFor({ state: "visible", timeout: 10_000 });
  const window = await app.browserWindow(page);
  let owner;
  try {
    owner = await window.evaluate((win) => {
      const handle = win.getNativeWindowHandle();
      return handle.length === 8 ? handle.readBigUInt64LE().toString() : String(handle.readUInt32LE());
    });
  } finally {
    await window.dispose();
  }

  // Run concurrently because the modal picker can block completion of the click.
  console.log("Selecting a fixture with the Windows Open dialog.");
  const controller = new AbortController();
  try {
    await Promise.all([
      promisify(execFile)("powershell.exe", [
        "-NoProfile", "-NonInteractive",
        "-File", path.join(import.meta.dirname, "windows-picker.ps1"),
        "-OwnerHandle", owner, "-FilePath", absolutePath,
      ], { windowsHide: true, timeout: 40_000, signal: controller.signal }),
      input.click({ timeout: 40_000 }),
    ]);
    await page.waitForFunction((query) => document.querySelector(query)?.files?.length === 1,
      selector, { timeout: 10_000 });
    console.log("Windows Open dialog selected the requested file.");
  } catch (error) {
    // A modal picker can block app.quit(). Only terminate this test shell
    // and its children, which would otherwise keep the profile locked.
    console.error("Windows file selection failed", error.stderr || error.message);
    const child = app.process();
    if (child.exitCode === null && child.pid) {
      try {
        execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 });
      } catch { /* the process may already have exited */ }
    }
    throw error;
  } finally {
    controller.abort();
  }
}
