// Exercise the packaged shell without a running Mike stack or live provider.
// The workspace and connector use separate loopback ports to cross origins.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function handleNavigationRoute(request, response) {
  switch (request.url) {
    case "/private":
      response.writeHead(302, { location: "/login" }).end();
      break;
    case "/login":
      response.writeHead(200, { "content-type": "text/html" }).end(`
        <h1>Sign in</h1>
        <a href="mailto:help@example.test" target="_blank">Contact support</a>
        <a href="/offline">Open offline page</a>
        <output></output>`);
      break;
    case "/connector/callback":
      response.writeHead(200, { "content-type": "text/html" }).end(`
        <script>
          opener.postMessage("Connected", location.origin);
          window.close();
        </script>`);
      break;
    case "/offline":
      // An HTTP error is still a loaded page. Drop the connection instead.
      response.destroy();
      break;
    default:
      return false;
  }
  return true;
}

async function checkConnector(app, page, provider) {
  const [popup] = await Promise.all([
    app.waitForEvent("window", { timeout: 10_000 }),
    page.evaluate((url) => {
      const connector = window.open("about:blank", "mike_mcp_oauth");
      window.addEventListener("message", (event) => {
        if (event.source === connector && event.origin === location.origin) {
          document.querySelector("output").textContent = event.data;
        }
      });
      connector.location.href = url;
    }, `${provider}/consent`),
  ]);
  await popup.waitForURL(`${provider}/consent`, { timeout: 10_000 });
  assert.equal(await popup.evaluate(() => typeof window.mikeDesktop), "undefined");
  await popup.getByRole("link", { name: "Provider help" }).click();
  await Promise.all([
    popup.waitForEvent("close", { timeout: 10_000 }),
    popup.getByRole("link", { name: "Allow" }).click(),
  ]);
  await page.locator("output").filter({ hasText: "Connected" }).waitFor({ timeout: 10_000 });
  await page.getByRole("link", { name: "Contact support" }).click();
  assert.equal(app.windows().length, 1, "external links opened a new shell window");
}

// Playwright can redirect downloaded bytes. Check the paths selected by
// Mike's will-download handler, which logs each item when it finishes.
async function checkDownloads(app, provider, pending, directory, log) {
  const urls = [1, 2].map((id) => `${provider}/export/${id}`);
  await app.evaluate(({ BrowserWindow, session }, targets) => new Promise((resolve, reject) => {
    const remaining = new Set(targets);
    const timer = setTimeout(() => {
      session.defaultSession.off("will-download", started);
      reject(new Error(`Still waiting for ${remaining.size} of the two downloads to start`));
    }, 10_000);
    function started(_event, item) {
      remaining.delete(item.getURL());
      if (remaining.size) return;
      clearTimeout(timer);
      session.defaultSession.off("will-download", started);
      resolve();
    }
    session.defaultSession.on("will-download", started);
    const { webContents } = BrowserWindow.getAllWindows()[0];
    for (const url of targets) webContents.downloadURL(url);
  }), urls);
  for (const response of pending) response.end("done");

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const lines = await readFile(log, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    const entries = lines.split("\n").filter(Boolean).map((line) => JSON.parse(line))
      .filter((entry) => urls.includes(entry.url));
    if (entries.length >= 2) {
      assert.deepEqual(entries.map((entry) => entry.url).sort(), urls);
      for (const entry of entries) {
        assert.equal(entry.state, "completed");
        assert.equal(entry.via, "folder");
      }
      assert.deepEqual(entries.map((entry) => entry.savePath).sort(),
        ["Report (2).txt", "Report.txt"].map((name) => path.join(directory, name)));
      return;
    }
    await delay(100);
  }
  assert.fail("The shell did not log both downloads");
}

export async function checkShellNavigation(app, page, origin) {
  const { capture, directory, log } = await app.evaluate(() => ({
    capture: process.env.MIKE_E2E_CAPTURE_EXTERNAL,
    directory: process.env.MIKE_DOWNLOAD_DIR,
    log: process.env.MIKE_E2E_DOWNLOAD_LOG,
  }));
  assert(capture && directory && log, "configure shell capture and download paths before launch");
  const pending = [];
  const server = createServer((request, response) => {
    if (request.url === "/consent") {
      response.writeHead(200, { "content-type": "text/html" }).end(`
        <a href="https://example.test/help" target="_blank">Provider help</a>
        <a href="${origin}/connector/callback">Allow</a>`);
    } else if (request.url.startsWith("/export/")) {
      // Hold both responses open until Mike has reserved both save paths.
      response.writeHead(200, {
        "content-type": "text/plain",
        "content-disposition": 'attachment; filename="Report.txt"',
      });
      // Give Chromium enough data to dispatch will-download before EOF.
      response.write(Buffer.alloc(64 * 1024, "x"));
      pending.push(response);
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const provider = `http://127.0.0.1:${server.address().port}`;
  try {
    await page.evaluate(() => location.assign("/private"));
    await page.waitForURL(`${origin}/login`, { timeout: 10_000 });
    await checkConnector(app, page, provider);
    await checkDownloads(app, provider, pending, directory, log);
    assert.equal(page.url(), `${origin}/login`);
    assert.deepEqual((await readFile(capture, "utf8")).trim().split("\n"),
      ["https://example.test/help", "mailto:help@example.test"]);

    await page.getByRole("link", { name: "Open offline page" }).click();
    const retry = page.getByRole("button", { name: "Retry" });
    await retry.waitFor({ timeout: 10_000 });
    assert.equal(await page.getByLabel("Server URL").inputValue(), origin);
    await retry.click();
    await page.waitForURL(`${origin}/`, { timeout: 10_000 });
    console.log("Shell login redirect, connector callback, external links, concurrent downloads and retry passed.");
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
