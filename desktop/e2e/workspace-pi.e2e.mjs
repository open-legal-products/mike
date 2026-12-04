// Exercise the self-contained Mac product with only the model service replaced.
// The tool response, authenticated chat route, journal and history are real.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";
import { FILE_ACCESS_NOT_NOW, LAUNCH_ARGS, completeOnboardingIfRequired, dismissFirstRunOverlay, packagedAppBinary } from "./helpers.mjs";
import { printVideos, recordLaunch, videoOptions } from "./video.mjs";

const model = "local-fixture";
const toolId = "workflow-list-1";
const prompt = "Name one workflow in my workspace.";
const origin = "http://localhost:42815";
const artifactDirectory = path.join(import.meta.dirname, "artifacts");
const userData = await mkdtemp(path.join(tmpdir(), "Mike full workspace "));
const streamedRequests = [];
let expectedAnswer;
let fixtureFailure;

function modelResponse(body, response) {
  if (!body.stream) {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      id: "title", object: "chat.completion", created: 1, model,
      choices: [{ index: 0, message: { role: "assistant", content: "Workspace workflows" }, finish_reason: "stop" }],
    }));
    return;
  }
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const chunk = (delta, finish = null) => response.write(`data: ${JSON.stringify({
    id: "turn", object: "chat.completion.chunk", created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`);
  // A one-shot request, such as the chat title, which Pi also streams.
  if (!body.tools?.length) {
    chunk({ role: "assistant", content: "Workspace workflows" }, "stop");
    return response.end("data: [DONE]\n\n");
  }
  const result = body.messages.find((message) => message.role === "tool" && message.tool_call_id === toolId);
  if (result) {
    const workflows = JSON.parse(result.content);
    assert.ok(workflows[0]?.title, "Mike returned an installed workflow to the model");
    expectedAnswer = `One available workflow is ${workflows[0].title}.`;
    chunk({ role: "assistant", content: expectedAnswer });
    chunk({}, "stop");
  } else {
    assert.ok(body.tools.some((tool) => tool.function.name === "list_workflows"));
    chunk({ role: "assistant", tool_calls: [{
      index: 0, id: toolId, type: "function", function: { name: "list_workflows", arguments: "{}" },
    }] });
    chunk({}, "tool_calls");
  }
  response.end("data: [DONE]\n\n");
}

const modelServer = createServer(async (request, response) => {
  try {
    if (request.url === "/v1/models") {
      response.writeHead(200, { "Content-Type": "application/json" });
      return response.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
    }
    if (request.url !== "/v1/chat/completions" || request.method !== "POST") return response.writeHead(404).end();
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    if (body.stream && body.tools?.length) streamedRequests.push(request.headers["user-agent"]);
    modelResponse(body, response);
  } catch (error) {
    fixtureFailure = error;
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }
});

let app;
let page;
const deadline = { timeout: 90_000 };
try {
  await mkdir(artifactDirectory, { recursive: true });
  modelServer.listen(0, "127.0.0.1");
  await once(modelServer, "listening");
  const launch = async () => recordLaunch(await electron.launch({
    executablePath: packagedAppBinary(path.join(import.meta.dirname, "..")),
    args: LAUNCH_ARGS,
    env: { ...process.env, MIKE_USER_DATA_DIR: userData, MIKE_SERVER_URL: "", MIKE_E2E_OLLAMA_PORT: String(modelServer.address().port) },
    ...videoOptions(),
  }));
  app = await launch();
  page = await app.firstWindow();
  const local = page.getByRole("button", { name: /Start on this Mac/ });
  await local.waitFor();
  assert.equal(await page.getByRole("button").count(), 2);
  await page.screenshot({ scale: "css", animations: "disabled", caret: "hide", path: path.join(artifactDirectory, "workspace-welcome.png") });
  console.log("Original Mac workspace chooser opened.");
  await local.click();
  await page.getByRole("button", { name: FILE_ACCESS_NOT_NOW, exact: true }).click(deadline);
  await page.getByRole("button", { name: "Continue on this Mac" }).click(deadline);
  await completeOnboardingIfRequired(page);
  await dismissFirstRunOverlay(page);
  const input = page.getByPlaceholder("How can I help?");
  await input.waitFor();
  await page.screenshot({ scale: "css", animations: "disabled", caret: "hide", path: path.join(artifactDirectory, "workspace-assistant.png") });

  // Exercise the original model picker instead of injecting a selected model.
  await page.getByRole("button", { name: "Choose model", exact: true }).click(deadline);
  const localGroup = page.getByRole("menuitem", { name: "Local", exact: true });
  if ((await localGroup.getAttribute("aria-expanded")) !== "true") await localGroup.click();
  await page.getByRole("menuitem", { name: "Local Fixture", exact: true }).click();
  console.log("Selected local model in the original assistant composer.");
  await input.fill(prompt);
  await input.press("Enter");
  await page.waitForURL(/\/assistant\/chat\/[^/]+$/, deadline);
  await page.getByText(/^One available workflow is /).last().waitFor(deadline);
  assert.ifError(fixtureFailure);
  assert.deepEqual(streamedRequests, ["pi", "pi"], "both model steps used Pi's native stream transport");
  assert.ok(expectedAnswer);
  await page.getByText(expectedAnswer, { exact: true }).last().waitFor();
  await page.getByRole("button", { name: "Stop response", exact: true }).waitFor({ state: "hidden", ...deadline });
  const chatUrl = page.url();

  // Back and Forward beside the window controls, which a browser would provide.
  const back = page.getByRole("button", { name: "Back", exact: true });
  const forward = page.getByRole("button", { name: "Forward", exact: true });
  await back.waitFor();
  assert.equal(await forward.isDisabled(), true, "nothing to go forward to yet");
  await back.click();
  await page.waitForURL(`${origin}/assistant`, deadline);
  await page.getByPlaceholder("How can I help?").waitFor();
  await page.screenshot({ scale: "css", animations: "disabled", caret: "hide", path: path.join(artifactDirectory, "workspace-back.png") });
  await forward.click();
  await page.waitForURL(chatUrl, deadline);
  await page.getByText(expectedAnswer, { exact: true }).last().waitFor(deadline);
  assert.equal(await forward.isDisabled(), true);
  const menu = await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items
    .flatMap((item) => item.submenu?.items ?? [])
    .filter((item) => ["Back", "Forward"].includes(item.label))
    .map((item) => `${item.label} ${item.accelerator} ${item.enabled}`));
  assert.deepEqual(menu, ["Back CmdOrCtrl+[ true", "Forward CmdOrCtrl+] true"]);
  // Two fingers: the wheel events a trackpad swipe produces.
  await page.mouse.move(700, 400);
  await page.mouse.wheel(-200, 0);
  await page.waitForURL(`${origin}/assistant`, deadline);
  await page.waitForTimeout(300);
  await page.mouse.wheel(200, 0);
  await page.waitForURL(chatUrl, deadline);
  await page.getByText(expectedAnswer, { exact: true }).last().waitFor(deadline);
  // Three fingers: the window's own event.
  const swipe = (direction) => app.evaluate(({ BrowserWindow }, direction) => {
    BrowserWindow.getAllWindows()[0].emit("swipe", {}, direction);
  }, direction);
  await swipe("left");
  await page.waitForURL(`${origin}/assistant`, deadline);
  await swipe("right");
  await page.waitForURL(chatUrl, deadline);
  await page.getByText(expectedAnswer, { exact: true }).last().waitFor(deadline);
  console.log("Back and Forward work from the title bar and the swipe gesture and are in the View menu.");
  await page.screenshot({ scale: "css", animations: "disabled", caret: "hide", path: path.join(artifactDirectory, "workspace-tool-reply.png") });
  await app.close();
  app = await launch();
  page = await app.firstWindow();
  await page.waitForURL((url) => url.origin === origin, deadline);
  await page.goto(chatUrl);
  await page.getByText(expectedAnswer, { exact: true }).last().waitFor(deadline);
  assert.equal(streamedRequests.length, 2, "reading chat history did not repeat the model or workflow call");
  console.log("Full workspace, Pi model selection, workflow lookup and persisted answer passed.");
} catch (error) {
  await page?.screenshot({ path: path.join(artifactDirectory, "workspace-failure.png"), timeout: 3000 }).catch(() => {});
  throw fixtureFailure || error;
} finally {
  try {
    await app?.close();
  } finally {
    modelServer.closeAllConnections();
    await new Promise((resolve) => modelServer.close(resolve));
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await printVideos();
  }
}
