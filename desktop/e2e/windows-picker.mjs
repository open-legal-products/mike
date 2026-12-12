import { execFile } from "node:child_process";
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
  } catch (error) {
    // A modal dialog can block app.quit(). End only this disposable shell
    // instance on failure so the suite can report the picker error.
    app.process().kill();
    throw error;
  } finally {
    controller.abort();
  }
  await page.waitForFunction((query) => document.querySelector(query)?.files?.length === 1,
    selector, { timeout: 10_000 });
}
