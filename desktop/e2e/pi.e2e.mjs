// Run the installed Electron layout with an isolated profile and a loopback
// OpenAI Responses endpoint. No cloud credentials or local web stack required.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";
import { LAUNCH_ARGS, packagedAppBinary } from "./helpers.mjs";
import { replyWithText } from "./pi-response-fixture.mjs";
import { printVideos, recordLaunch, videoOptions } from "./video.mjs";

const prompt = "Which document should I review?";
const answer = "Please review the engagement letter.";
const requests = [];
const server = createServer(async (request, response) => {
  if (request.method === "POST" && request.url === "/v1/responses") {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    return replyWithText(response, answer);
  }
  if (request.url === "/") {
    response.writeHead(200, { "content-type": "text/html" });
    return response.end("<title>Mike test server</title><h1>Firm workspace</h1>");
  }
  response.writeHead(404).end();
});

const userData = await mkdtemp(path.join(tmpdir(), "Mike Pi profile "));
let app;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const launch = async (args = []) => recordLaunch(await electron.launch({
    executablePath: process.env.MIKE_E2E_BINARY || packagedAppBinary(path.join(import.meta.dirname, "..")),
    args: [...args, ...LAUNCH_ARGS],
    env: {
      ...process.env,
      MIKE_USER_DATA_DIR: userData,
      MIKE_SERVER_URL: "",
      MIKE_PI_BASE_URL: `${origin}/v1`,
      MIKE_PI_MODEL: "gpt-4o-mini",
      MIKE_PI_API_KEY: "sk-local-fixture",
    },
    ...videoOptions(),
  }));
  app = await launch();
  // Without the bundled stack the first launch opens the assistant itself.
  let page = await app.firstWindow();
  await page.locator("#prompt").fill(prompt);
  await page.locator("#send").click();
  await page.locator("#messages").getByText(answer, { exact: true }).waitFor();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, "gpt-4o-mini");
  assert.ok(JSON.stringify(requests[0].input).includes(prompt));

  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await page.getByRole("heading", { name: "How can I help?" }).waitFor();
  assert.equal(await page.locator("#messages li").count(), 0);
  await page.getByRole("button", { name: "History", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: prompt, exact: true }).click();
  await page.locator("#messages").getByText(answer, { exact: true }).waitFor();

  await app.close();
  app = await launch();
  page = await app.firstWindow();
  await page.locator("#messages").getByText(answer, { exact: true }).waitFor();
  assert.equal(await page.locator("#messages").getByText(prompt, { exact: true }).count(), 1);
  assert.equal(requests.length, 1, "relaunch must read the stored reply without another model call");

  await app.close();
  app = await launch([`--server-url=${origin}`]);
  page = await app.firstWindow();
  await page.getByRole("heading", { name: "Firm workspace" }).waitFor();
  assert.equal(await page.evaluate(() => typeof window.mikeDesktop?.pi), "undefined");
  console.log("Packaged Pi chat, restored history and remote-page isolation passed.");
} finally {
  try {
    await app?.close();
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await printVideos();
  }
}
