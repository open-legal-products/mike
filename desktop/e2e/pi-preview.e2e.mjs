// Someone who used the earlier standalone Pi preview installs the full Mac
// build: the app opens the normal workspace, and their preview conversation
// is still reachable from Mike → Open Preview Chats.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { replyWithText } from "./pi-response-fixture.mjs";
import { ARTIFACTS, launchWorkspace, openAssistant, screenshot } from "./pi-workspace.mjs";
import { printVideos } from "./video.mjs";

const prompt = "Which document should I review?";
const answer = "Please review the engagement letter.";
let modelCalls = 0;
const server = createServer(async (request, response) => {
  if (request.method !== "POST" || request.url !== "/v1/responses") return response.writeHead(404).end();
  for await (const _ of request);
  modelCalls += 1;
  replyWithText(response, answer);
});
const userData = await mkdtemp(path.join(tmpdir(), "Mike preview "));
const previewItem = (electronApp) => electronApp.evaluate(({ Menu }) =>
  Menu.getApplicationMenu().items[0].submenu.items.find((item) => item.label === "Open Preview Chats…"));

let app;
let page;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const preview = {
    MIKE_PI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
    MIKE_PI_MODEL: "gpt-4o-mini",
    MIKE_PI_API_KEY: "sk-local-fixture",
  };

  // The earlier preview: a standalone chat with its own history.
  app = await launchWorkspace(userData, preview, ["--pi-preview"]);
  page = await app.firstWindow();
  await page.locator("#prompt").fill(prompt);
  await page.locator("#send").click();
  await page.locator("#messages").getByText(answer, { exact: true }).waitFor();
  await screenshot(page, "preview-01-standalone-chat");
  await app.close();

  // The full build opens the product, not the preview.
  app = await launchWorkspace(userData, preview);
  page = await openAssistant(app);
  assert.ok(await previewItem(app), "the Mike menu offers the preview history");
  await screenshot(page, "preview-02-full-workspace");

  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items[0].submenu.items
    .find((item) => item.label === "Open Preview Chats…").click());
  await page.locator("#messages").getByText(answer, { exact: true }).waitFor();
  assert.equal(await page.locator("#messages").getByText(prompt, { exact: true }).count(), 1);
  assert.equal(modelCalls, 1, "opening the saved preview chat did not call the model");
  await screenshot(page, "preview-03-preview-chats-from-menu");
  await page.getByRole("button", { name: "Change workspace", exact: true }).click();
  await openAssistant(app);
  console.log("Preview history is reachable from the Mike menu, and the workspace from the preview.");
} catch (error) {
  await page?.screenshot({ path: path.join(ARTIFACTS, "preview-failure.png"), timeout: 3000 }).catch(() => {});
  throw error;
} finally {
  try {
    await app?.close();
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await printVideos();
  }
}
