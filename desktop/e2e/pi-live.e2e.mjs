// The packaged Mac workspace against a real provider's API, through Pi: a
// rejected key, a plain answer, a workspace question, web search on a fresh
// install with nothing set up (the provider's own search where it has one), a question about an uploaded document with
// citations, a follow-up, Stop, a project chat, and the history after
// quitting and reopening.
//
//   MIKE_E2E_OPENAI_KEY=sk-... npm run e2e:pi-live
//   MIKE_E2E_PROVIDER=anthropic MIKE_E2E_PROVIDER_KEY=... npm run e2e:pi-live
//
// Providers, models and the other variables are in live-providers.mjs. The
// key is typed into Settings like a user would and is stored only in the
// run's temporary workspace, which is deleted afterwards. Without a key the
// suite is skipped.
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ARTIFACTS, ORIGIN, chooseModel, deadline, launchWorkspace, modelReady, openAssistant,
  screenshot, send, turnFinished, webSearchOutcome,
} from "./pi-workspace.mjs";
import { liveProviderFromEnv, rejectedKeyMessage, saveProviderKey } from "./live-providers.mjs";
import { textPdf } from "./text-pdf.mjs";
import { printVideos } from "./video.mjs";

const provider = liveProviderFromEnv();
const { secret: key, model } = provider;
if (!key) {
  console.log(`Skipped: set MIKE_E2E_PROVIDER_KEY (or MIKE_E2E_OPENAI_KEY for openai) to run the live ${provider.key} suite.`);
  process.exit(0);
}
console.log(`Provider ${provider.id}, model ${model}${provider.confirmed ? "" : " (this provider's names are read from code; not yet run through this suite)"}.`);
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
// Providers whose own search the desktop app uses by default
// (DESKTOP_WEB_SEARCH_SETTINGS in backend/src/lib/webSearch/settings.ts).
const PROVIDER_SEARCH = new Set(["openai", "anthropic", "openrouter"]);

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
const saveKey = (value) => saveProviderKey(page, ORIGIN, provider, value);

try {
  app = await launchWorkspace(userData);
  page = await openAssistant(app);

  // 1. A key the provider rejects.
  await saveKey(provider.fakeKey);
  await page.goto(`${ORIGIN}/assistant`);
  await chooseModel(page, provider.group, provider.pickName);
  await send(page, "Hello");
  await answer().getByText(rejectedKeyMessage(provider)).first().waitFor(live);
  await turnFinished(page);
  await screenshot(page, "live-01-rejected-key");
  console.log(`A rejected ${provider.key} key is reported in the conversation.`);

  // 2. The real key, saved through Settings. The field is masked once saved.
  const keyDialog = await saveKey(key);
  const dismiss = page.getByRole("button", { name: "Dismiss notification" });
  // Adding a router's model takes long enough for the notice to go by itself.
  if (provider.router) await dismiss.click({ timeout: 5_000 }).catch(() => {});
  else await dismiss.click();
  await screenshot(page, "live-02-key-saved");
  await keyDialog.getByRole("button", { name: "Close" }).click();
  await page.goto(`${ORIGIN}/assistant`);
  await page.getByRole("button", { name: "Choose model", exact: true }).click(deadline);
  await page.getByRole("menuitem", { name: provider.pickName, exact: true }).waitFor(deadline);
  await screenshot(page, "live-03-model-picker");
  await page.keyboard.press("Escape");

  // 3. A plain streamed answer.
  // The expected word is not in the prompt, so only the model's answer matches.
  await ask("plain answer", "Join the words PINE and APPLE into one upper-case word. Reply with that word only.", "PINEAPPLE");
  assert.match(page.url(), /\/assistant\/chat\/[^/]+$/);
  assert.deepEqual(journals(), [], "a finished turn leaves no journal behind");
  await screenshot(page, "live-04-plain-answer");
  console.log(`A plain ${provider.key} answer streamed through Pi.`);

  // 4. A question about the workspace. The model may answer from the workflow
  // list Mike gives it or call the lookup tool; section 6 requires a tool call.
  await newChat();
  await ask("workspace question", "Use your tools to list the workflows in my workspace, then name two of them.", /Proofread|Compare Documents|Extract Key Terms|Draft from Template/);
  await screenshot(page, "live-05-workspace-workflows");
  console.log("The model named workflows installed in this workspace.");

  // 5. Web search on a fresh install: nothing in Settings was touched.
  // OpenAI, Anthropic and OpenRouter models search with the provider's own
  // search by default, so they must answer with a source link. Other models
  // search DuckDuckGo, which may refuse automated searches, so for them the
  // app's "search unavailable" notice with the turn ending normally also passes.
  await newChat();
  const sent = Date.now();
  await send(page, "Search the web for the official website of the UK Supreme Court and give me its address with a source link.");
  await page.waitForURL(/\/assistant\/chat\/[^/]+$/, deadline);
  const search = await webSearchOutcome(page, conversation());
  const providerSearch = PROVIDER_SEARCH.has(provider.id);
  if (search.outcome === "other" || (providerSearch && search.outcome !== "answered-with-source")) {
    await screenshot(page, "live-07-web-search-unexpected");
    throw new Error(`Web search ended in an unexpected outcome: ${JSON.stringify(search)}`);
  }
  if (providerSearch) assert.ok(search.sources >= 1, "the provider's search answer links at least one source");
  const searchOutcome = search.outcome;
  timings.push({ name: `web search (${searchOutcome})`, completeMs: Date.now() - sent });
  await screenshot(page, `live-07-web-search-${searchOutcome}`);
  console.log(searchOutcome === "answered-with-source"
    ? `Web search (${providerSearch ? `${provider.key}'s own search` : "DuckDuckGo"}) returned an answer with ${search.sources} source link(s).`
    : "Web search was unavailable; the app said so and the turn ended normally.");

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
  console.log(`Live ${provider.key} flows through the packaged Mac workspace passed.`);
} catch (error) {
  await page?.screenshot({ path: path.join(ARTIFACTS, "live-failure.png"), timeout: 3000 }).catch(() => {});
  throw error;
} finally {
  try {
    await app?.close();
  } finally {
    await rm(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await printVideos();
  }
}
