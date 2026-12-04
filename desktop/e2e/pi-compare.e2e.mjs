// Speed of the two model layers in the packaged Mac app: the same scripted
// session run once per layer per round, alternating which layer goes first.
// Only MIKE_DESKTOP_MODEL_LAYER differs between the two launches: unset runs
// Pi, "ai-sdk" runs the previous layer. Manual; not part of CI.
//
//   MIKE_E2E_OPENAI_KEY=sk-... npm run e2e:pi-compare
//   MIKE_E2E_PROVIDER=anthropic MIKE_E2E_PROVIDER_KEY=... npm run e2e:pi-compare
//   npm run e2e:pi-compare -- --fixture        (no key: the local model fixture)
//
//   MIKE_E2E_COMPARE_ROUNDS  rounds per layer (default 10)
//   MIKE_E2E_COMPARE_FIXTURE=1 is the same as --fixture
//   Provider and model variables: see live-providers.mjs.
//
// Each layer keeps its own temporary profile for the whole run. The first
// launch of each is a fresh install (timed separately as a cold start); later
// rounds relaunch on it, so every round starts warm, the key is typed once,
// and neither layer reads chats the other wrote. A fresh profile per launch
// would make each round mostly database set-up and onboarding, which is the
// same code for both layers and would bury the difference being measured.
//
// The fixture mode answers every model request from a loopback server with no
// delay, so what remains is each layer's own overhead. It also checks that the
// layer asked for is the one that ran: Pi's requests carry the user agent
// "pi", the previous layer's do not.
//
// Output: a Markdown table (printed, and written to artifacts/pi-compare.md,
// or pi-compare-fixture.md) and the raw samples as JSON beside it.
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import path from "node:path";
import { liveProviderFromEnv, saveProviderKey } from "./live-providers.mjs";
import {
  ARTIFACTS, ORIGIN, chooseModel, deadline, launchWorkspace, modelReady, openAssistant,
  screenshot, send, serviceProcess, startModelFixture, webSearchOutcome,
} from "./pi-workspace.mjs";
import { textPdf } from "./text-pdf.mjs";
import { printVideos } from "./video.mjs";

const fixtureMode = process.argv.includes("--fixture") || process.env.MIKE_E2E_COMPARE_FIXTURE === "1";
const rounds = Number(process.env.MIKE_E2E_COMPARE_ROUNDS || 10);
if (!Number.isInteger(rounds) || rounds < 1) throw new Error("MIKE_E2E_COMPARE_ROUNDS must be a whole number of at least 1");

const provider = fixtureMode
  ? { id: "fixture", key: "Local fixture", group: "Local", model: "Local Fixture", pickName: "Local Fixture" }
  : liveProviderFromEnv();
if (!fixtureMode && !provider.secret) {
  console.log("Skipped: set MIKE_E2E_PROVIDER_KEY (or MIKE_E2E_OPENAI_KEY), or pass --fixture to compare without a key.");
  process.exit(0);
}
const LAYERS = ["pi", "ai-sdk"];
const LAYER_NAMES = { pi: "Pi", "ai-sdk": "AI SDK" };
// Unset in the shell or not, each launch states its layer.
const layerEnv = (layer) => ({ MIKE_DESKTOP_MODEL_LAYER: layer === "ai-sdk" ? "ai-sdk" : "" });
const live = { timeout: 300_000 };
const WORKFLOWS = /Proofread|Compare Documents|Extract Key Terms|Draft from Template/;
const JOINS = [
  ["BLUE", "BIRD"], ["SNOW", "FLAKE"], ["MOON", "LIGHT"], ["RAIN", "BOW"], ["FIRE", "WORK"],
  ["STAR", "FISH"], ["HONEY", "COMB"], ["BOOK", "SHELF"], ["LIGHT", "HOUSE"], ["WATER", "FALL"],
  ["BUTTER", "FLY"], ["DRAGON", "FLY"], ["GRASS", "HOPPER"], ["THUNDER", "STORM"], ["FOOT", "BALL"],
  ["SEA", "SHELL"], ["TOOTH", "BRUSH"], ["CUP", "CAKE"], ["EAR", "RING"], ["PAN", "CAKE"],
];
const agreement = textPdf([
  "SERVICES AGREEMENT",
  "Between Harbour Lane Consulting Ltd (Supplier) and Brightwater Foods plc (Customer).",
  "1. Fees. The Customer shall pay a fixed fee of GBP 48,500 within 45 days of invoice.",
  "2. Liability. The Supplier's total liability is capped at GBP 250,000.",
  "3. Termination. Either party may terminate on 60 days' written notice.",
  "4. Governing law. This Agreement is governed by the laws of Scotland.",
]);

// ---------------------------------------------------------------------------
// The fixture model: answers each prompt the session sends, calling Mike's
// tools where the scenario needs them.
// ---------------------------------------------------------------------------

let toolCallCount = 0;
const messageText = (message) => (typeof message?.content === "string"
  ? message.content
  : Array.isArray(message?.content) ? message.content.map((part) => part?.text ?? "").join("") : "");
const LONG_ANSWER = Array.from({ length: 40 }, (_, i) =>
  `Paragraph ${i + 1} of the history: the Court of Chancery grew from the Lord Chancellor's office and its equity softened the common law's rigour. `);

function fixtureAnswer({ body, text, finish, callTool }) {
  const messages = body.messages ?? [];
  const lastUser = messages.findLastIndex((message) => message.role === "user");
  const prompt = messageText(messages[lastUser]);
  const toolResults = messages.slice(lastUser + 1).filter((message) => message.role === "tool").map(messageText);
  const offered = new Set((body.tools ?? []).map((tool) => tool.function?.name));
  const call = (name, args) => {
    if (!offered.has(name)) throw new Error(`The fixture needed the ${name} tool, which this turn did not offer`);
    callTool(`call-${++toolCallCount}`, name, args);
  };
  const reply = (...parts) => { for (const part of parts) text(part); finish(); };
  // A title or other one-off request that happens to stream.
  if (offered.size === 0) return reply("Fixture chat");
  const join = prompt.match(/(?:Join the words|joining) ([A-Z]+) and ([A-Z]+)/);

  if (/800 words/.test(prompt) && join) return reply(`${join[1]}${join[2]}\n\n`, ...LONG_ANSWER);
  if (join) return reply(`${join[1]}${join[2]}`, /due date/.test(prompt) ? "\n\nThe fee is due on 17 April 2025." : "");
  if (/three separate steps/.test(prompt)) {
    const steps = ["list_workflows", "list_playbooks", "list_documents"].filter((name) => offered.has(name));
    while (steps.length < 3) steps.push("list_workflows");
    if (toolResults.length < 3) return call(steps[toolResults.length], {});
    const names = [...new Set(toolResults[0].match(new RegExp(WORKFLOWS, "g")) ?? [])];
    return reply(`Two workflows are ${names[0]} and ${names[1] ?? names[0]}.`);
  }
  if (/list the workflows/.test(prompt)) {
    if (toolResults.length === 0) return call("list_workflows", {});
    const names = [...new Set(toolResults[0].match(new RegExp(WORKFLOWS, "g")) ?? [])];
    return reply(`Two workflows are ${names[0]} and ${names[1] ?? names[0]}.`);
  }
  if (/liability cap/.test(prompt)) {
    const docId = JSON.stringify(messages).match(/doc-\d+/)?.[0] ?? "doc-0";
    if (toolResults.length === 0) return call("read_document", { doc_id: docId });
    if (toolResults.length === 1) {
      const quote = toolResults[0].match(/The Supplier's total liability is capped at GBP 250,000/)?.[0]
        ?? "The Supplier's total liability is capped at GBP 250,000";
      return call("cite_sources", {
        citations: [{ ref: 1, doc_id: docId, quote, ...(/\[Page 1\]/.test(toolResults[0]) ? { page: "1" } : {}) }],
      });
    }
    return reply("The liability cap is GBP 250,000 [1].");
  }
  return reply("Fixture reply.");
}

// ---------------------------------------------------------------------------
// One timed turn: from pressing Enter to the first expected text, and to the
// end of the turn, measured as pi-live measures them.
// ---------------------------------------------------------------------------

const conversation = (page) => page.getByRole("main").first();
const stopHidden = (page) => page.getByRole("button", { name: "Stop response", exact: true }).waitFor({ state: "hidden", ...live });

async function timedTurn(page, prompt, firstText) {
  const sent = Date.now();
  await send(page, prompt);
  await page.waitForURL(/\/assistant\/chat\/[^/]+$/, deadline);
  await conversation(page).getByText(firstText).last().waitFor(live);
  const firstTextMs = Date.now() - sent;
  await stopHidden(page);
  return { firstTextMs, totalMs: Date.now() - sent };
}

/** The tokens the last answer used, from its saved response details: no model call. */
async function lastAnswerUsage(page) {
  const chatId = page.url().match(/\/assistant\/chat\/([^/?#]+)/)?.[1];
  if (!chatId) return null;
  return page.evaluate(async (id) => {
    const response = await fetch(`/api/chat/${id}`, { credentials: "include", headers: { Accept: "application/json" } });
    if (!response.ok) return null;
    const { messages = [] } = await response.json();
    const answer = [...messages].reverse().find((message) => message.role === "assistant");
    const details = Array.isArray(answer?.content)
      ? answer.content.find((event) => event?.type === "response_details")
      : null;
    return details?.usage ?? null;
  }, chatId).catch(() => null);
}

async function newChat(page) {
  await page.goto(`${ORIGIN}/assistant`);
  await modelReady(page, provider.model);
}

/**
 * Set the composer's reasoning level: "lowest" or a label such as "High".
 * Returns the level set, or null when the picker has no reasoning control.
 */
async function setReasoning(page, target) {
  await page.getByRole("button", { name: "Choose model", exact: true }).click(deadline);
  const slider = page.getByRole("slider", { name: "Reasoning level" });
  try {
    await page.getByRole("menu").first().waitFor(deadline);
    if (!(await slider.count())) return null;
    await slider.focus();
    await slider.press("Home");
    for (let i = 0; target !== "lowest" && i < 6 && (await slider.getAttribute("aria-valuetext")) !== target; i++) {
      await slider.press("ArrowRight");
    }
    return await slider.getAttribute("aria-valuetext");
  } finally {
    await page.keyboard.press("Escape");
  }
}

function rssMb(app) {
  try {
    const pid = serviceProcess(app, /dist\/index\.js/);
    return Math.round(Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim()) / 1024);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The scripted session. Each scenario starts a new chat and returns samples.
// ---------------------------------------------------------------------------

const SCENARIOS = [
  {
    name: "short plain answer",
    run: async (page) => [await timedTurn(page, "Join the words PINE and APPLE into one upper-case word. Reply with that word only.", /PINEAPPLE/)],
  },
  {
    name: "long answer (~800 words)",
    run: async (page) => [await timedTurn(page,
      "Write about 800 words on the history of the English Court of Chancery. Begin with the single upper-case word made by joining NORTH and STAR, then a blank line, then the essay.",
      /NORTHSTAR/)],
  },
  {
    name: "reasoning on (High)",
    reasoning: "High",
    run: async (page) => [await timedTurn(page,
      "A contract signed on 3 March 2025 says the fee is payable 45 days after signature. Work out the due date. Start your reply with the single upper-case word made by joining SUN and RISE, then give the date.",
      /SUNRISE/)],
  },
  {
    name: "one tool call",
    run: async (page) => [await timedTurn(page, "Use your tools to list the workflows in my workspace, then name two of them.", WORKFLOWS)],
  },
  {
    name: "multi-step tool run",
    run: async (page) => {
      const sample = await timedTurn(page,
        "Use your tools in three separate steps: first list the workflows in my workspace, then list the playbooks, then list my documents. Then name two of the workflows.",
        WORKFLOWS);
      const label = await conversation(page).getByRole("button", { name: /^Completed in \d+ steps?$/ }).last()
        .textContent({ timeout: 5_000 }).catch(() => null);
      const steps = Number(label?.match(/\d+/)?.[0]) || null;
      return [{ ...sample, steps, perStepMs: steps ? Math.round(sample.totalMs / steps) : null }];
    },
  },
  {
    name: "document question with citations",
    run: async (page) => {
      await page.getByRole("button", { name: "Add to message" }).click();
      const chooser = page.waitForEvent("filechooser");
      await page.getByRole("menuitem", { name: "Upload Documents", exact: true }).click();
      await (await chooser).setFiles({ name: "services-agreement.pdf", mimeType: "application/pdf", buffer: agreement });
      await page.getByRole("button", { name: "Remove services-agreement.pdf" }).waitFor(deadline);
      const sample = await timedTurn(page, "What is the liability cap in the attached agreement? Quote the clause.", /250,000/);
      const cited = await conversation(page).getByRole("button", { name: "Citation 1" }).first()
        .waitFor({ timeout: 10_000 }).then(() => true, () => false);
      if (!cited) throw new Error("the answer showed no citation");
      return [sample];
    },
  },
  {
    name: "20-turn conversation",
    run: async (page) => {
      const started = Date.now();
      const turns = [];
      for (const [i, [a, b]] of JOINS.entries()) {
        const turn = await timedTurn(page, `Turn ${i + 1}. Join the words ${a} and ${b} into one upper-case word. Reply with that word only.`, new RegExp(`${a}${b}`));
        turns.push({ ...turn, tokens: await lastAnswerUsage(page), scenario: "20-turn conversation (per turn)" });
      }
      return [...turns, { scenario: "20-turn conversation (whole)", totalMs: Date.now() - started }];
    },
  },
];

async function setWebSearch(page, on) {
  await page.goto(`${ORIGIN}/settings/features`);
  const toggle = page.getByRole("switch", { name: "Enable web search", exact: true });
  await toggle.waitFor(deadline);
  if ((await toggle.isChecked()) !== on) {
    await toggle.click();
    await page.waitForFunction(
      ([name, want]) => document.querySelector(`[aria-label="${name}"]`)?.getAttribute("aria-checked") === String(want)
        && document.querySelector(`[aria-label="${name}"]`)?.getAttribute("aria-busy") !== "true",
      ["Enable web search", on], deadline,
    );
  }
  await page.goto(`${ORIGIN}/assistant`);
}

const SEARCH_PROMPT = "Search the web for the official website of the UK Supreme Court and give me its address with a source link.";

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

const results = {
  mode: fixtureMode ? "fixture" : "live",
  provider: provider.id,
  model: provider.model,
  rounds,
  startedAt: new Date().toISOString(),
  machine: { platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model, cores: cpus().length, node: process.version },
  launches: [],
  samples: [],
  search: [],
  notes: [],
};
const note = (text) => { results.notes.push(text); console.log(`Note: ${text}`); };
const fixture = fixtureMode ? await startModelFixture() : null;
if (fixture) fixture.respond = fixtureAnswer;
const profiles = {};
let failures = 0;
let reasoningAvailable = true;
let app;

async function session(layer, round) {
  const cold = !profiles[layer];
  profiles[layer] ??= await mkdtemp(path.join(tmpdir(), `Mike compare ${layer} `));
  const streamedBefore = fixture?.streamed.length ?? 0;
  const launchedAt = Date.now();
  app = await launchWorkspace(profiles[layer], { ...layerEnv(layer), ...(fixture?.env ?? {}) });
  const page = await openAssistant(app);
  const readyMs = Date.now() - launchedAt;
  const launch = { layer, round, cold, readyMs, backendRssMbAfterStart: rssMb(app) };
  console.log(`Round ${round} ${LAYER_NAMES[layer]}: assistant ready ${readyMs} ms${cold ? " (fresh install)" : ""}.`);
  if (cold && !fixtureMode) {
    const dialog = await saveProviderKey(page, ORIGIN, provider, provider.secret);
    await dialog.getByRole("button", { name: "Close" }).click();
    await page.goto(`${ORIGIN}/assistant`);
  }
  // The layers search differently (DuckDuckGo tools on Pi, the provider's own
  // search on the AI SDK), which changes the request itself. Off for the timed
  // scenarios, so they compare the layers and nothing else.
  if (!fixtureMode) await setWebSearch(page, false);
  await chooseModel(page, provider.group, provider.pickName);

  for (const scenario of SCENARIOS) {
    if (scenario.reasoning && !reasoningAvailable) continue;
    try {
      await newChat(page);
      const reasoning = await setReasoning(page, scenario.reasoning ?? "lowest");
      if (reasoning === null && reasoningAvailable) {
        reasoningAvailable = false;
        note("The model picker shows no reasoning control for this model; the reasoning scenario was skipped.");
      }
      if (scenario.reasoning && reasoning === null) continue;
      for (const sample of await scenario.run(page)) {
        const tokens = sample.tokens !== undefined ? sample.tokens : sample.firstTextMs !== undefined ? await lastAnswerUsage(page) : null;
        results.samples.push({ layer, round, scenario: sample.scenario ?? scenario.name, reasoning, ...sample, tokens });
      }
      if (fixture?.failure) throw fixture.failure;
    } catch (error) {
      failures += 1;
      const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
      results.samples.push({ layer, round, scenario: scenario.name, error: message });
      console.log(`  ${scenario.name}: failed (${message})`);
      if (fixture) fixture.failure = undefined;
      await screenshot(page, `compare-failure-${layer}-r${round}-${scenario.name.replace(/\W+/g, "-")}`).catch(() => {});
      const stop = page.getByRole("button", { name: "Stop response", exact: true });
      if (await stop.isVisible().catch(() => false)) await stop.click().catch(() => {});
    }
  }

  // Search differs by design between the layers, so it is asked once per
  // layer, untimed against the rest, and only its outcome is kept.
  if (cold && !fixtureMode) {
    try {
      await setWebSearch(page, true);
      await chooseModel(page, provider.group, provider.pickName);
      await newChat(page);
      await setReasoning(page, "lowest");
      const sent = Date.now();
      await send(page, SEARCH_PROMPT);
      await page.waitForURL(/\/assistant\/chat\/[^/]+$/, deadline);
      const outcome = await webSearchOutcome(page, conversation(page));
      results.search.push({ layer, ...outcome, totalMs: Date.now() - sent });
      await screenshot(page, `compare-search-${layer}-${outcome.outcome}`);
    } catch (error) {
      results.search.push({ layer, outcome: "error", error: error instanceof Error ? error.message.split("\n")[0] : String(error) });
    }
  }

  launch.backendRssMbAfterSession = rssMb(app);
  results.launches.push(launch);
  if (fixture) {
    const agents = fixture.streamed.slice(streamedBefore).map((request) => request.userAgent);
    const ranPi = agents.length > 0 && agents.every((agent) => agent === "pi");
    const ranOther = agents.length > 0 && agents.every((agent) => agent !== "pi");
    if (layer === "pi" ? !ranPi : !ranOther) {
      failures += 1;
      note(`Round ${round}: the ${LAYER_NAMES[layer]} launch's model requests had user agents ${JSON.stringify([...new Set(agents)])}, so it may not have run the ${LAYER_NAMES[layer]} layer.`);
    }
  }
  await app.close();
  app = undefined;
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

function stats(values) {
  const sorted = values.filter((value) => typeof value === "number").sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  return { n: sorted.length, median: percentile(sorted, 0.5), p90: percentile(sorted, 0.9), min: sorted[0], max: sorted.at(-1) };
}

const seconds = (ms) => (ms === undefined || ms === null ? "–" : (ms / 1000).toFixed(2));

// Fewer samples than this per layer and no difference is called at all.
const MIN_SAMPLES = 5;

function comparison(pi, aiSdk) {
  if (!pi || !aiSdk) return "–";
  const change = ((pi.median - aiSdk.median) / aiSdk.median) * 100;
  const relative = `${change >= 0 ? "+" : ""}${change.toFixed(0)}%`;
  if (pi.n < MIN_SAMPLES || aiSdk.n < MIN_SAMPLES) return `${relative}; too few samples to tell`;
  if (pi.min <= aiSdk.max && aiSdk.min <= pi.max) return `${relative}; within noise (ranges overlap)`;
  const verdict = change > 0 ? "Pi slower" : "Pi faster";
  return `${relative}; ${verdict}${change > 10 ? " (more than 10%)" : ""}`;
}

function timingRows(metric, label) {
  const scenarios = [...new Set(results.samples.map((sample) => sample.scenario))];
  return scenarios.flatMap((scenario) => {
    const of = (layer) => stats(results.samples.filter((sample) => sample.layer === layer && sample.scenario === scenario && !sample.error).map((sample) => sample[metric]));
    const [pi, aiSdk] = [of("pi"), of("ai-sdk")];
    if (!pi && !aiSdk) return [];
    const errors = (layer) => results.samples.filter((sample) => sample.layer === layer && sample.scenario === scenario && sample.error).length;
    const cell = (s) => (s ? `${seconds(s.median)} / ${seconds(s.p90)} (n=${s.n}, ${seconds(s.min)}–${seconds(s.max)})` : "–");
    return [`| ${scenario} | ${label} | ${cell(pi)} | ${cell(aiSdk)} | ${errors("pi")} / ${errors("ai-sdk")} | ${comparison(pi, aiSdk)} |`];
  });
}

function tokenRows() {
  const scenarios = [...new Set(results.samples.filter((sample) => sample.tokens).map((sample) => sample.scenario))];
  return scenarios.map((scenario) => {
    const cell = (layer) => {
      const usages = results.samples.filter((sample) => sample.layer === layer && sample.scenario === scenario && sample.tokens).map((sample) => sample.tokens);
      if (usages.length === 0) return "–";
      const median = (field) => stats(usages.map((usage) => usage[field]))?.median;
      return `${median("input_tokens") ?? "–"} / ${median("output_tokens") ?? "–"} / ${median("cache_read_tokens") ?? "–"} (n=${usages.length})`;
    };
    return `| ${scenario} | ${cell("pi")} | ${cell("ai-sdk")} |`;
  });
}

function errorRows() {
  const failed = results.samples.filter((sample) => sample.error);
  const keys = [...new Set(failed.map((sample) => `${sample.scenario}\u0000${sample.layer}`))];
  return keys.map((key) => {
    const [scenario, layer] = key.split("\u0000");
    const matching = failed.filter((sample) => sample.scenario === scenario && sample.layer === layer);
    return `| ${scenario} | ${LAYER_NAMES[layer]} | ${matching.length} | ${matching[0].error.replace(/\|/g, "\\|")} |`;
  });
}

function report() {
  const launches = (layer, cold) => stats(results.launches.filter((launch) => launch.layer === layer && launch.cold === cold).map((launch) => launch.readyMs));
  const memory = (layer, field) => stats(results.launches.filter((launch) => launch.layer === layer).map((launch) => launch[field]));
  const mb = (s) => (s ? `${s.median} MB (n=${s.n}, ${s.min}–${s.max})` : "–");
  const tokens = tokenRows();
  return [
    `# Model layer comparison (${results.mode === "fixture" ? "local model fixture" : `${provider.key}, ${provider.model}`})`,
    "",
    `${rounds} round${rounds === 1 ? "" : "s"} per layer, alternating which layer runs first. Started ${results.startedAt}. ` +
      `${results.machine.cpu ?? "unknown CPU"}, ${results.machine.cores} cores, ${results.machine.platform}/${results.machine.arch}.`,
    "",
    "Times are seconds: median / 90th percentile, then the sample count and the range (fastest–slowest). " +
      "First text is from pressing Enter to the first expected words of the answer; total is to the end of the turn. " +
      `A difference is only called when each layer has at least ${MIN_SAMPLES} samples and the two ranges do not overlap; otherwise it is within noise. ` +
      "Relative difference is Pi's median against the AI SDK's (negative: Pi faster).",
    "",
    "| Scenario | Measure | Pi | AI SDK | Errors (Pi / AI SDK) | Pi vs AI SDK |",
    "| --- | --- | --- | --- | --- | --- |",
    ...timingRows("firstTextMs", "first text"),
    ...timingRows("totalMs", "total"),
    ...timingRows("perStepMs", "per step"),
    "",
    "## Start-up and memory",
    "",
    "| Measure | Pi | AI SDK | Pi vs AI SDK |",
    "| --- | --- | --- | --- |",
    `| Launch to assistant ready, fresh install | ${seconds(launches("pi", true)?.median)} s (n=${launches("pi", true)?.n ?? 0}) | ${seconds(launches("ai-sdk", true)?.median)} s (n=${launches("ai-sdk", true)?.n ?? 0}) | one sample each; not compared |`,
    `| Launch to assistant ready, warm | ${seconds(launches("pi", false)?.median)} s (n=${launches("pi", false)?.n ?? 0}) | ${seconds(launches("ai-sdk", false)?.median)} s (n=${launches("ai-sdk", false)?.n ?? 0}) | ${comparison(launches("pi", false), launches("ai-sdk", false))} |`,
    `| Backend memory after start | ${mb(memory("pi", "backendRssMbAfterStart"))} | ${mb(memory("ai-sdk", "backendRssMbAfterStart"))} | |`,
    `| Backend memory after the session | ${mb(memory("pi", "backendRssMbAfterSession"))} | ${mb(memory("ai-sdk", "backendRssMbAfterSession"))} | |`,
    "",
    "## Tokens",
    "",
    tokens.length
      ? ["Median input / output / cache-read tokens per answer, from the response details Mike saves with each answer.", "",
        "| Scenario | Pi | AI SDK |", "| --- | --- | --- |", ...tokens].join("\n")
      : results.mode === "fixture"
        ? "The fixture model reports no token usage, so tokens are left out."
        : "No saved answer carried token usage (its response details had none, or could not be read), so tokens are left out.",
    "",
    ...(results.search.length
      ? ["## Web search (a search comparison, not a layer comparison)", "",
        "Web search is off for every timed scenario above. Here it is on, asked once per layer: the two layers search differently.", "",
        "| Layer | Outcome | Time |", "| --- | --- | --- |",
        ...results.search.map((entry) => `| ${LAYER_NAMES[entry.layer]} | ${entry.outcome}${entry.error ? ` (${entry.error})` : ""} | ${seconds(entry.totalMs)} s |`), ""]
      : []),
    ...(errorRows().length
      ? ["## Errors", "", "Failed samples are left out of the timings above.", "",
        "| Scenario | Layer | Failures | First message |", "| --- | --- | --- | --- |", ...errorRows(), ""]
      : []),
    ...(results.notes.length ? ["## Notes", "", ...results.notes.map((text) => `- ${text}`), ""] : []),
  ].join("\n");
}

try {
  if (!fixtureMode) note("Live mode cannot check which layer a launch ran; run with --fixture once to confirm the switch works.");
  for (let round = 1; round <= rounds; round++) {
    for (const layer of round % 2 ? LAYERS : [...LAYERS].reverse()) await session(layer, round);
  }
} catch (error) {
  failures += 1;
  note(`The run stopped early: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  if (app) {
    const page = await app.firstWindow().catch(() => null);
    await page?.screenshot({ path: path.join(ARTIFACTS, "compare-failure.png"), timeout: 3000 }).catch(() => {});
  }
} finally {
  try {
    await app?.close();
  } finally {
    await fixture?.close();
    for (const profile of Object.values(profiles)) await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    results.finishedAt = new Date().toISOString();
    const markdown = report();
    const base = path.join(ARTIFACTS, fixtureMode ? "pi-compare-fixture" : "pi-compare");
    await mkdir(ARTIFACTS, { recursive: true });
    await writeFile(`${base}.md`, `${markdown}\n`);
    await writeFile(`${base}.json`, `${JSON.stringify(results, null, 2)}\n`);
    console.log(`\n${markdown}`);
    console.log(`Written: ${base}.md, ${base}.json`);
    await printVideos();
    if (failures) process.exitCode = 1;
  }
}
