// Exercise the self-contained product with only the model service replaced.
// The tool response, authenticated chat route, journal and history are real.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron as electron } from "playwright-core";
import { CONTINUE_LOCAL, FILE_ACCESS_HEADING, LAUNCH_ARGS, completeOnboardingIfRequired, continueSetup, dismissFirstRunOverlay, packagedAppBinary } from "./helpers.mjs";
import { printVideos, recordLaunch, videoOptions } from "./video.mjs";

const model = "local-fixture";
const toolId = "skill-list-1";
const prompt = "Name one skill in my workspace.";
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
      choices: [{ index: 0, message: { role: "assistant", content: "Workspace skills" }, finish_reason: "stop" }],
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
    chunk({ role: "assistant", content: "Workspace skills" }, "stop");
    return response.end("data: [DONE]\n\n");
  }
  const result = body.messages.find((message) => message.role === "tool" && message.tool_call_id === toolId);
  if (result) {
    const skills = JSON.parse(result.content);
    assert.ok(skills[0]?.title, "Mike returned an installed skill to the model");
    expectedAnswer = `One available skill is ${skills[0].title}.`;
    chunk({ role: "assistant", content: expectedAnswer });
    chunk({}, "stop");
  } else {
    assert.ok(body.tools.some((tool) => tool.function.name === "list_skills"));
    chunk({ role: "assistant", tool_calls: [{
      index: 0, id: toolId, type: "function", function: { name: "list_skills", arguments: "{}" },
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
  // The first launch opens the set-up screen of the local workspace, with
  // no other workspace to choose.
  await page.getByRole("heading", { name: FILE_ACCESS_HEADING }).waitFor(deadline);
  await page.screenshot({ scale: "css", animations: "disabled", caret: "hide", path: path.join(artifactDirectory, "workspace-setup.png") });
  console.log("First launch opened the set-up screen of the local workspace.");
  await continueSetup(page);
  await page.getByRole("button", { name: CONTINUE_LOCAL }).click(deadline);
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
  await page.getByText(/^One available skill is /).last().waitFor(deadline);
  assert.ifError(fixtureFailure);
  assert.deepEqual(streamedRequests, ["pi", "pi"], "both model steps used Pi's native stream transport");
  assert.ok(expectedAnswer);
  await page.getByText(expectedAnswer, { exact: true }).last().waitFor();
  await page.getByRole("button", { name: "Stop response", exact: true }).waitFor({ state: "hidden", ...deadline });
  const chatUrl = page.url();

  // macOS also has buttons in its inset title bar and swipe gestures.
  // On Windows, exercise the actual Back and Forward menu handlers.
  const navigateMenu = (label) => app.evaluate(({ Menu }, label) => {
    const item = Menu.getApplicationMenu().items.flatMap((item) => item.submenu?.items ?? [])
      .find((item) => item.label === label);
    item.click();
  }, label);
  const mac = process.platform === "darwin";
  const back = page.getByRole("button", { name: "Back", exact: true });
  const forward = page.getByRole("button", { name: "Forward", exact: true });
  if (mac) {
    await back.waitFor();
    assert.equal(await forward.isDisabled(), true, "nothing to go forward to yet");
    await back.click();
  } else {
    await navigateMenu("Back");
  }
  await page.waitForURL(`${origin}/assistant`, deadline);
  await page.getByPlaceholder("How can I help?").waitFor();
  await page.screenshot({ scale: "css", animations: "disabled", caret: "hide", path: path.join(artifactDirectory, "workspace-back.png") });
  if (mac) await forward.click();
  else await navigateMenu("Forward");
  await page.waitForURL(chatUrl, deadline);
  await page.getByText(expectedAnswer, { exact: true }).last().waitFor(deadline);
  if (mac) assert.equal(await forward.isDisabled(), true);
  const menu = await app.evaluate(({ Menu }) => Menu.getApplicationMenu().items
    .flatMap((item) => item.submenu?.items ?? [])
    .filter((item) => ["Back", "Forward"].includes(item.label))
    .map((item) => `${item.label} ${item.accelerator} ${item.enabled}`));
  assert.deepEqual(menu, process.platform === "win32"
    ? ["Back Alt+Left true", "Forward Alt+Right true"]
    : ["Back CmdOrCtrl+[ true", "Forward CmdOrCtrl+] true"]);
  if (mac) {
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
  }
  if (process.platform === "win32") {
    // Deliver the native window events raised by mouse side buttons.
    const mouseNavigation = (command) => app.evaluate(({ BrowserWindow }, name) => {
      BrowserWindow.getAllWindows()[0].emit("app-command", {}, name);
    }, command);
    await mouseNavigation("browser-backward");
    await page.waitForURL(`${origin}/assistant`, deadline);
    await mouseNavigation("browser-forward");
    await page.waitForURL(chatUrl, deadline);
    await page.getByText(expectedAnswer, { exact: true }).last().waitFor(deadline);
  }
  console.log("Back and Forward passed.");
  await page.screenshot({ scale: "css", animations: "disabled", caret: "hide", path: path.join(artifactDirectory, "workspace-tool-reply.png") });
  await app.close();
  app = await launch();
  page = await app.firstWindow();
  await page.waitForURL((url) => url.origin === origin, deadline);
  await page.goto(chatUrl);
  await page.getByText(expectedAnswer, { exact: true }).last().waitFor(deadline);
  assert.equal(streamedRequests.length, 2, "reading chat history did not repeat the model or skill call");
  console.log("Full workspace, Pi model selection, skill lookup and persisted answer passed.");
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
