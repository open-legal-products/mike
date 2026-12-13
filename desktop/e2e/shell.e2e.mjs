// The packaged app without the bundled stack (dist:shell):
// there is nothing to run on this computer, so the first launch shows
// the connection screen. It starts empty, refuses a Mike-hosted address, and
// saves and opens a self-hosted one, here a loopback page. A launch with
// --server-url opens that server without saving it. Neither page of the
// server gets the shell's privileged bridge. No server or credentials needed.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";
import { LAUNCH_ARGS, packagedAppBinary } from "./helpers.mjs";
import { checkShellNavigation, handleNavigationRoute } from "./shell-navigation.mjs";
import { checkShellUploads, receiveUpload } from "./shell-uploads.mjs";
import { printVideos, recordLaunch, videoOptions } from "./video.mjs";

const server = createServer((request, response) => {
  if (handleNavigationRoute(request, response)) return;
  if (request.method === "POST" && request.url.startsWith("/upload?")) return receiveUpload(request, response);
  if (request.url === "/") {
    response.writeHead(200, { "content-type": "text/html" });
    return response.end(`<title>Mike test server</title><h1>Firm workspace</h1>
      <input type="file" id="single">
      <input type="file" id="multiple" multiple>
      <input type="file" id="folder" webkitdirectory>`);
  }
  response.writeHead(404).end();
});

const root = await mkdtemp(path.join(tmpdir(), "Mike shell "));
const savedSettings = async (userData) => {
  try {
    return JSON.parse(await readFile(path.join(userData, "settings.json"), "utf8"));
  } catch {
    return {};
  }
};

let app;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const launch = async (userData, args = []) => recordLaunch(await electron.launch({
    executablePath: packagedAppBinary(path.join(import.meta.dirname, "..")),
    args: [...args, ...LAUNCH_ARGS],
    env: {
      ...process.env,
      MIKE_USER_DATA_DIR: userData,
      MIKE_SERVER_URL: "",
      MIKE_E2E_CAPTURE_EXTERNAL: path.join(root, "external.txt"),
      MIKE_DOWNLOAD_DIR: path.join(root, "downloads"),
      MIKE_E2E_DOWNLOAD_LOG: path.join(root, "downloads.jsonl"),
    },
    ...videoOptions(),
  }));
  const firmWorkspace = async (page) => {
    await page.getByRole("heading", { name: "Firm workspace" }).waitFor({ timeout: 30_000 });
    assert.deepEqual(await page.evaluate(async () => ({
      fileAccess: typeof window.mikeDesktop?.fileAccess,
      guest: await window.mikeDesktop?.guestCredentials?.(),
      server: await window.mikeDesktop?.setServerUrl?.("http://127.0.0.1:9"),
    })), { fileAccess: "undefined", guest: null, server: origin }, "the server's page cannot use the shell's own channels");
  };

  // First launch: the connection screen, empty, with nothing to run locally.
  const profile = path.join(root, "profile");
  app = await launch(profile);
  let page = await app.firstWindow();
  await page.getByRole("heading", { name: "Connect to a Mike server" }).waitFor({ timeout: 60_000 });
  const address = page.getByLabel("Server URL");
  assert.equal(await address.inputValue(), "");
  assert.equal(await page.locator("#run-local").isVisible(), false);

  await address.fill("https://app.mikeoss.com");
  await page.getByRole("button", { name: "Save & Connect" }).click();
  await page.getByText("Enter the HTTP or HTTPS address of a self-hosted Mike server.").waitFor();
  assert.equal((await savedSettings(profile)).serverUrl, undefined, "a Mike-hosted address is not saved");

  await address.fill(`${origin}/`);
  await page.getByRole("button", { name: "Save & Connect" }).click();
  await firmWorkspace(page);
  assert.deepEqual(
    (({ mode, serverUrl }) => ({ mode, serverUrl }))(await savedSettings(profile)),
    { mode: "remote", serverUrl: origin },
  );
  await app.close();

  // The saved server reopens.
  app = await launch(profile);
  page = await app.firstWindow();
  await firmWorkspace(page);
  page.setDefaultTimeout(20_000);
  console.log("Reopened the saved workspace. Checking file uploads.");
  await checkShellUploads(app, page, root);
  await checkShellNavigation(app, page, origin);
  await firmWorkspace(page);
  await app.close();

  // --server-url opens a server for this launch only.
  const automation = path.join(root, "automation");
  app = await launch(automation, [`--server-url=${origin}`]);
  page = await app.firstWindow();
  await firmWorkspace(page);
  assert.equal((await savedSettings(automation)).serverUrl, undefined);
  console.log("Packaged shell: connection screen, hosted address refused, self-hosted server saved and reopened, --server-url and bridge isolation passed.");
} finally {
  try {
    if (app && app.process().exitCode === null) await app.close();
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await printVideos();
  }
}
