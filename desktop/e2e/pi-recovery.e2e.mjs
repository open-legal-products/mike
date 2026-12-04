// What a user sees when a turn does not end normally, in the packaged Mac
// workspace with only the model service replaced: the app dies mid-answer, the
// app dies after the answer was produced but before the database had it, the
// user presses Stop, and the provider refuses or fails the request.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ARTIFACTS, chooseModel, deadline, modelReady, killWithoutCleanup, launchWorkspace, openAssistant, reply,
  screenshot, send, serviceProcess, startModelFixture, turnFinished,
} from "./pi-workspace.mjs";
import { isRecording, printVideos } from "./video.mjs";

const interruptedNotice = "Mike closed before this response finished. You can continue the conversation.";
const userData = await mkdtemp(path.join(tmpdir(), "Mike recovery "));
const journalRoot = path.join(userData, "local", "pi-turn-journal");
const journals = () => (existsSync(journalRoot) ? readdirSync(journalRoot) : []);
const journalText = () => journals().flatMap((turn) => {
  const directory = path.join(journalRoot, turn);
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "utf8"));
}).join("\n");
const until = async (condition, what) => {
  const end = Date.now() + 60_000;
  while (!(await condition())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
};

const fixture = await startModelFixture();
const launch = () => launchWorkspace(userData, fixture.env);
let app;
let page;
try {
  app = await launch();
  page = await openAssistant(app);
  await chooseModel(page, "Local", "Local Fixture");

  // 1. The app dies while the model is still answering.
  fixture.turns.push(({ text }) => { text("The first half of an answer"); return new Promise(() => {}); });
  await send(page, "Summarise the indemnity clause.");
  await page.waitForURL(/\/assistant\/chat\/[^/]+$/, deadline);
  await page.getByText("The first half of an answer").last().waitFor(deadline);
  await until(() => journals().length === 1, "the turn's journal");
  const interruptedChat = page.url();
  await screenshot(page, "recovery-01-streaming-before-kill");
  await killWithoutCleanup(app);

  app = await launch();
  page = await openAssistant(app);
  await page.goto(interruptedChat);
  await page.getByText(interruptedNotice, { exact: true }).waitFor(deadline);
  assert.deepEqual(journals(), [], "a recovered turn leaves no journal behind");
  assert.equal(fixture.streamed.length, 1, "recovery did not call the model again");
  await modelReady(page, "Local Fixture");
  await screenshot(page, "recovery-02-interrupted-notice");
  console.log("An answer cut off by the app closing is shown as interrupted.");

  fixture.turns.push(reply("Here is the whole answer after the interruption."));
  await send(page, "Please continue.");
  await page.getByText("Here is the whole answer after the interruption.", { exact: true }).last().waitFor(deadline);
  await turnFinished(page);
  await screenshot(page, "recovery-03-continued");
  console.log("The interrupted conversation continues.");

  // 2. The model finished, but the app dies before the database has the answer.
  const finalAnswer = "The limitation period is six years from the breach.";
  let releaseAnswer;
  const answerHeld = new Promise((resolve) => { releaseAnswer = resolve; });
  fixture.turns.push(async ({ text, finish }) => { text(finalAnswer); await answerHeld; finish(); });
  await page.goto("http://localhost:42815/assistant");
  await chooseModel(page, "Local", "Local Fixture");
  await send(page, "What is the limitation period?");
  await page.waitForURL(/\/assistant\/chat\/[^/]+$/, deadline);
  await page.getByText(finalAnswer, { exact: true }).last().waitFor(deadline);
  const unsavedChat = page.url();
  const database = serviceProcess(app, /postgrest/);
  process.kill(database, "SIGSTOP");
  releaseAnswer();
  await until(() => journalText().includes(finalAnswer), "the answer in the journal");
  await screenshot(page, "recovery-04-answer-before-database-write");
  await killWithoutCleanup(app);

  const modelCalls = fixture.streamed.length;
  app = await launch();
  page = await openAssistant(app);
  await page.goto(unsavedChat);
  await page.getByText(finalAnswer, { exact: true }).last().waitFor(deadline);
  assert.equal(await page.getByText(interruptedNotice, { exact: true }).count(), 0);
  assert.deepEqual(journals(), []);
  assert.equal(fixture.streamed.length, modelCalls, "the saved answer came from the journal, not a second model call");
  await modelReady(page, "Local Fixture");
  await screenshot(page, "recovery-05-answer-restored");
  console.log("An answer the database never received is restored from the journal.");

  // 3. Stop keeps what was written so far.
  fixture.turns.push(async ({ text, response }) => {
    text("Paragraph one of a long answer.");
    await new Promise((resolve) => response.on("close", resolve));
  });
  await page.goto("http://localhost:42815/assistant");
  await chooseModel(page, "Local", "Local Fixture");
  await send(page, "Write a long memo.");
  await page.getByText("Paragraph one of a long answer.").last().waitFor(deadline);
  await screenshot(page, "recovery-06-stop-available");
  await page.getByRole("button", { name: "Stop response", exact: true }).click();
  await page.getByRole("button", { name: "Send message", exact: true }).waitFor(deadline);
  await until(() => journals().length === 0, "the stopped turn's journal to be retired");
  await page.reload();
  await page.getByText("Paragraph one of a long answer.").last().waitFor(deadline);
  await page.getByText("Cancelled by user.", { exact: true }).waitFor();
  await modelReady(page, "Local Fixture");
  await screenshot(page, "recovery-07-stopped-answer-kept");
  console.log("Stop ends the turn and keeps the partial answer.");

  // 4. The provider refuses, then fails.
  for (const [name, status, error, notice] of [
    ["quota", 429, { message: "You exceeded your current quota.", type: "insufficient_quota", code: "insufficient_quota" },
      "The Ollama account this server uses is out of credits. Select another model, or contact support."],
    ["server-error", 500, { message: "The server had an error.", type: "server_error" }, "Sorry, something went wrong."],
  ]) {
    fixture.turns.push(({ response }) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error }));
    });
    // The backend may retry a failed request; give it the same refusal.
    const refusal = fixture.turns.at(-1);
    fixture.turns.push(refusal, refusal, refusal);
    await page.goto("http://localhost:42815/assistant");
    await chooseModel(page, "Local", "Local Fixture");
    await send(page, `Trigger ${name}.`);
    await page.waitForURL(/\/assistant\/chat\/[^/]+$/, deadline);
    // Shown in the conversation and, for some refusals, as a notice too.
    await page.getByRole("main").first().getByText(notice, { exact: true }).waitFor(deadline);
    await turnFinished(page);
    await screenshot(page, `recovery-08-provider-${name}`);
    fixture.turns.length = 0;
    await until(() => journals().length === 0, "the failed turn's journal to be retired");
  }
  console.log("Provider refusals and failures are shown in the conversation.");
  assert.ifError(fixture.failure);
  console.log("Interrupted, unsaved, stopped and refused turns passed.");
} catch (error) {
  const failed = await app?.firstWindow().catch(() => page);
  await failed?.screenshot({ path: path.join(ARTIFACTS, "recovery-failure.png"), timeout: 3000 }).catch(() => {});
  throw fixture.failure || error;
} finally {
  try {
    // A recording is only finished by a clean close, so try one first.
    const closed = app && isRecording() && await Promise.race([
      app.close().then(() => true),
      new Promise((resolve) => setTimeout(resolve, 30_000, false)),
    ]).catch(() => false);
    if (app && !closed) await killWithoutCleanup(app).catch(() => {});
  } finally {
    await fixture.close();
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await printVideos();
  }
}
