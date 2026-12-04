// The packaged Mac workspace against the real OpenAI API, through Pi: a
// rejected key, a plain answer, a workspace question, web search with a
// source, a question about an uploaded document with citations, a follow-up,
// Stop, a project chat, and the history after quitting and reopening.
//
//   MIKE_E2E_OPENAI_KEY=sk-... npm run e2e:pi-live
//
// The key is typed into Settings like a user would and is stored only in the
// run's temporary workspace, which is deleted afterwards. Without the
// variable the suite is skipped.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ARTIFACTS, ORIGIN, chooseModel, deadline, launchWorkspace, modelReady, openAssistant,
  screenshot, send, turnFinished,
} from "./pi-workspace.mjs";
import { textPdf } from "./text-pdf.mjs";

const key = process.env.MIKE_E2E_OPENAI_KEY;
if (!key) {
  console.log("Skipped: set MIKE_E2E_OPENAI_KEY to run the live OpenAI suite.");
  process.exit(0);
}
const model = process.env.MIKE_E2E_OPENAI_MODEL || "GPT-6 Luna";
const live = { timeout: 180_000 };
const userData = await mkdtemp(path.join(tmpdir(), "Mike live "));
const journalRoot = path.join(userData, "local", "pi-turn-journal");
const journals = () => (existsSync(journalRoot) ? readdirSync(journalRoot) : []);
const agreement = textPdf([
  "SERVICES AGREEMENT",
  "Between Harbour Lane Consulting Ltd (Supplier) and Brightwater Foods plc (Customer).",
  "1. Fees. The Customer shall pay a fixed fee of GBP 48,500 within 45 days of invoice.",
  "2. Liability. The Supplier's total liability is capped at GBP 250,000.",
  "3. Termination. Either party may terminate on 60 days' written notice.",
  "4. Governing law. This Agreement is governed by the laws of Scotland.",
]);
const timings = [];

let app;
let page;
const answer = () => page.locator("body");
const conversation = () => page.getByRole("main").first();
const newChat = async () => {
  await page.goto(`${ORIGIN}/assistant`);
  await modelReady(page, model);
};
/** Send a prompt and report when the answer started and ended. */
async function ask(name, prompt, firstText) {
  const sent = Date.now();
  await send(page, prompt);
  await answer().getByText(firstText).last().waitFor(live);
  const first = Date.now() - sent;
  await turnFinished(page);
  timings.push({ name, firstTextMs: first, completeMs: Date.now() - sent });
}
async function saveOpenAiKey(value) {
  await page.goto(`${ORIGIN}/settings/byok`);
  const manage = page.getByRole("button", { name: "Manage OpenAI", exact: true });
  const add = page.getByRole("button", { name: "Add OpenAI", exact: true });
  await manage.or(add).first().waitFor(deadline);
  const dialog = page.getByRole("dialog", { name: "OpenAI", exact: true });
  if (await manage.isVisible()) {
    await manage.click();
    await dialog.getByRole("button", { name: "Clear", exact: true }).click();
    await page.getByText("OpenAI API Key removed.").waitFor(deadline);
  }
  await add.click();
  await dialog.getByRole("textbox", { name: "OpenAI API Key" }).fill(value);
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await dialog.getByRole("button", { name: "Clear", exact: true }).waitFor(deadline);
}

try {
  app = await launchWorkspace(userData);
  page = await openAssistant(app);

  // 1. A key the provider rejects.
  await saveOpenAiKey("sk-proj-not-a-real-key-0000000000000000000000000000");
  await page.goto(`${ORIGIN}/assistant`);
  await chooseModel(page, "OpenAI", model);
  await send(page, "Hello");
  await answer().getByText(/The OpenAI API key was rejected\./).first().waitFor(live);
  await turnFinished(page);
  await screenshot(page, "live-01-rejected-key");
  console.log("A rejected OpenAI key is reported in the conversation.");

  // 2. The real key, saved through Settings. The field is masked once saved.
  await saveOpenAiKey(key);
  await page.getByRole("button", { name: "Dismiss notification" }).click();
  await screenshot(page, "live-02-key-saved");
  await page.getByRole("dialog", { name: "OpenAI", exact: true }).getByRole("button", { name: "Close" }).click();
  await page.goto(`${ORIGIN}/assistant`);
  await page.getByRole("button", { name: "Choose model", exact: true }).click(deadline);
  await page.getByRole("menuitem", { name: model, exact: true }).waitFor(deadline);
  await screenshot(page, "live-03-model-picker");
  await page.keyboard.press("Escape");

  // 3. A plain streamed answer.
  // The expected word is not in the prompt, so only the model's answer matches.
  await ask("plain answer", "Join the words PINE and APPLE into one upper-case word. Reply with that word only.", "PINEAPPLE");
  assert.match(page.url(), /\/assistant\/chat\/[^/]+$/);
  assert.deepEqual(journals(), [], "a finished turn leaves no journal behind");
  await screenshot(page, "live-04-plain-answer");
  console.log("A plain OpenAI answer streamed through Pi.");

  // 4. A question about the workspace. The model may answer from the workflow
  // list Mike gives it or call the lookup tool; section 6 requires a tool call.
  await newChat();
  await ask("workspace question", "Use your tools to list the workflows in my workspace, then name two of them.", /Proofread|Compare Documents|Extract Key Terms|Draft from Template/);
  await screenshot(page, "live-05-workspace-workflows");
  console.log("The model named workflows installed in this workspace.");

  // 5. Web search with a source.
  await page.goto(`${ORIGIN}/settings/features`);
  const webSearch = page.getByRole("switch", { name: "Enable web search" });
  await webSearch.waitFor(deadline);
  if ((await webSearch.getAttribute("aria-checked")) !== "true") await webSearch.click();
  await page.getByRole("button", { name: "OpenAI models" }).filter({ hasText: "OpenAI Search" }).waitFor(deadline);
  await screenshot(page, "live-06-web-search-setting");
  await newChat();
  const sent = Date.now();
  await send(page, "Search the web for the official website of the UK Supreme Court and give me its address with a source link.");
  await page.waitForURL(/\/assistant\/chat\/[^/]+$/, deadline);
  await conversation().getByRole("link").first().waitFor(live);
  await turnFinished(page);
  timings.push({ name: "web search", completeMs: Date.now() - sent });
  assert.match(await conversation().getByRole("link").first().getAttribute("href"), /^https?:\/\//);
  await screenshot(page, "live-07-web-search-answer");
  console.log("Web search returned an answer with a source link.");

  // 6. A question about an uploaded document, answered with citations.
  await newChat();
  await page.getByRole("button", { name: "Add to message" }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("menuitem", { name: "Upload Documents", exact: true }).click();
  await (await chooser).setFiles({ name: "services-agreement.pdf", mimeType: "application/pdf", buffer: agreement });
  await page.getByRole("button", { name: "Remove services-agreement.pdf" }).waitFor(deadline);
  await ask("document question", "What is the liability cap and the governing law in the attached agreement? Quote the clauses.", /250,000/);
  await answer().getByText(/Scotland/).first().waitFor();
  await answer().getByRole("button", { name: "Citation 1" }).first().waitFor();
  // The model can only quote the file by calling Mike's document tools.
  await answer().getByRole("button", { name: /^Completed in \d+ steps?$/ }).waitFor();
  const documentChat = page.url();
  await screenshot(page, "live-08-document-citations");
  console.log("A document question was answered with citations.");

  // 7. A follow-up that depends on the earlier turn and the document.
  await ask("follow-up", "And how much notice does either party need to give to terminate?", /60 days/);
  await screenshot(page, "live-09-follow-up");
  console.log("A follow-up used the conversation so far.");

  // 8. Stop during a long answer.
  await newChat();
  await send(page, "Write a 1,500 word memo on the history of contract law in England.");
  await page.waitForURL(/\/assistant\/chat\/[^/]+$/, deadline);
  await conversation().locator("p").nth(2).waitFor(live);
  await page.getByRole("button", { name: "Stop response", exact: true }).click();
  await page.getByText("Cancelled by user.", { exact: true }).waitFor(deadline);
  await page.getByRole("button", { name: "Send message", exact: true }).waitFor(deadline);
  await screenshot(page, "live-10-stopped");
  console.log("Stop ended a live answer and kept what was written.");

  // 9. A chat inside a project.
  await page.goto(`${ORIGIN}/projects`);
  await page.getByRole("button", { name: "New project", exact: true }).click(deadline);
  await page.getByPlaceholder("Add project name").fill("Brightwater matter");
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("dialog", { name: "Access", exact: true }).waitFor();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("dialog", { name: "Add Documents", exact: true })
    .getByRole("button", { name: "Create project", exact: true }).click(deadline);
  await page.waitForURL(/\/projects\/[^/]+$/, deadline);
  await page.getByRole("button", { name: "Chats", exact: true }).click();
  await page.getByRole("button", { name: "Create chat" }).click();
  await ask("project chat", "Join the words SUN and FLOWER into one upper-case word. Reply with that word only.", "SUNFLOWER");
  await screenshot(page, "live-11-project-chat");
  console.log("A project chat answered through Pi.");

  // 10. Quit and reopen: nothing is asked of the model again.
  assert.deepEqual(journals(), []);
  await app.close();
  app = await launchWorkspace(userData);
  page = await openAssistant(app);
  await page.goto(documentChat);
  await answer().getByText(/250,000/).first().waitFor(deadline);
  await answer().getByText(/60 days/).first().waitFor();
  await answer().getByRole("button", { name: "Citation 1" }).first().waitFor();
  await modelReady(page, model);
  await screenshot(page, "live-12-history-after-relaunch");
  console.log("The conversation, its citations and the chosen model survive a relaunch.");

  console.table(timings);
  console.log("Live OpenAI flows through the packaged Mac workspace passed.");
} catch (error) {
  await page?.screenshot({ path: path.join(ARTIFACTS, "live-failure.png"), timeout: 3000 }).catch(() => {});
  throw error;
} finally {
  try {
    await app?.close();
  } finally {
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
