// Shared plumbing for the packaged suites that drive the full workspace
// with Pi behind it (pi-recovery, pi-live).
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { _electron as electron } from "playwright-core";
import { CONTINUE_LOCAL, FILE_ACCESS_HEADING, LAUNCH_ARGS, completeOnboardingIfRequired, continueSetup, dismissFirstRunOverlay, packagedAppBinary } from "./helpers.mjs";
import { watchStartup } from "./boot-diagnostics.mjs";
import { markKilled, recordLaunch, videoOptions } from "./video.mjs";

export const ORIGIN = "http://localhost:42815";
export const ARTIFACTS = path.join(import.meta.dirname, "artifacts");
export const deadline = { timeout: 90_000 };

export async function launchWorkspace(userData, env = {}, args = []) {
  const app = await electron.launch({
    executablePath: packagedAppBinary(path.join(import.meta.dirname, "..")),
    args: [...args, ...LAUNCH_ARGS],
    env: { ...process.env, MIKE_USER_DATA_DIR: userData, MIKE_SERVER_URL: "", ...env },
    ...videoOptions(),
  });
  return recordLaunch(watchStartup(app, userData));
}

/**
 * First launch: set-up screen → local guest → assistant. The screen is
 * answered with Continue; under MIKE_USER_DATA_DIR its folder lies
 * inside the test profile and its login item is a stub. Later launches open the assistant
 * directly, or the sign-in page when the previous run was killed before
 * Chromium wrote its session cookie to disk.
 */
export async function openAssistant(app) {
  const page = await app.firstWindow();
  const setup = page.getByRole("heading", { name: FILE_ACCESS_HEADING });
  const guest = page.getByRole("button", { name: CONTINUE_LOCAL });
  const input = page.getByPlaceholder("How can I help?");
  const connection = page.getByRole("heading", { name: "Connect to a Mike server" });
  const waitForScreen = async (screens) => {
    await screens.or(connection).first().waitFor({ timeout: 120_000 });
    if (await connection.isVisible()) throw new Error("Local startup returned to the connection screen");
  };
  await waitForScreen(setup.or(guest).or(input));
  if (await setup.isVisible()) await continueSetup(page).catch(() => {});
  // A caller may have pressed Continue itself, so the screen can go between
  // the two checks above; either way wait for what follows it.
  await waitForScreen(guest.or(input));
  if (!(await input.isVisible())) {
    await guest.click(deadline);
    await completeOnboardingIfRequired(page);
    await dismissFirstRunOverlay(page);
  }
  await input.waitFor(deadline);
  return page;
}

/** Choose a model through the product's own picker. */
export async function chooseModel(page, group, name) {
  await page.getByRole("button", { name: "Choose model", exact: true }).click(deadline);
  const section = page.getByRole("menuitem", { name: group, exact: true });
  if ((await section.getAttribute("aria-expanded")) !== "true") await section.click();
  await page.getByRole("menuitem", { name, exact: true }).click();
  await page.keyboard.press("Escape");
  await modelReady(page, name);
}

/** The composer has loaded its models and shows the selected one. */
export function modelReady(page, name) {
  return page.getByRole("button", { name: "Choose model", exact: true }).filter({ hasText: name }).waitFor(deadline);
}

export async function send(page, prompt) {
  const input = page.getByPlaceholder("How can I help?");
  await input.fill(prompt);
  await input.press("Enter");
}

export function turnFinished(page) {
  return page.getByRole("button", { name: "Stop response", exact: true }).waitFor({ state: "hidden", ...deadline });
}

export async function screenshot(page, name) {
  await mkdir(ARTIFACTS, { recursive: true });
  await page.screenshot({ scale: "css", animations: "disabled", caret: "hide", path: path.join(ARTIFACTS, `${name}.png`) });
  console.log(`  screenshot ${name}`);
}

function descendants(pid) {
  let children = [];
  try {
    children = execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).split("\n").filter(Boolean).map(Number);
  } catch { /* no children */ }
  return children.flatMap((child) => [child, ...descendants(child)]);
}

export function serviceProcess(app, pattern) {
  for (const pid of descendants(app.process().pid)) {
    const command = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    if (pattern.test(command)) return pid;
  }
  throw new Error(`No running service matches ${pattern}`);
}

/** A power cut: nothing in the app or its services gets to clean up. */
export async function killWithoutCleanup(app) {
  markKilled(app);
  const main = app.process();
  const pids = [...descendants(main.pid), main.pid];
  for (const pid of pids) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  if (main.exitCode === null && main.signalCode === null) await once(main, "exit");
  // Children of the killed postmaster notice and exit on their own.
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  releaseSharedMemory(pids);
}

/**
 * A killed postmaster leaves its shared-memory segment behind, and macOS
 * allows only 32: once they are used up no database can start.
 */
function releaseSharedMemory(creators) {
  let rows = "";
  try { rows = execFileSync("ipcs", ["-m", "-a"], { encoding: "utf8" }); } catch { return; }
  for (const row of rows.split("\n")) {
    const fields = row.trim().split(/\s+/);
    if (fields[0] !== "m") continue;
    const [, id, , , , , , , attached, , creator] = fields;
    if (attached !== "0" || !creators.includes(Number(creator))) continue;
    try { execFileSync("ipcrm", ["-m", id]); } catch { /* already released */ }
  }
}

/**
 * A loopback stand-in for Ollama. Each streamed chat request is answered by
 * the next entry of `turns`, or by `respond` when no turn is queued: a
 * function given `{ body, text, finish, callTool, response }`.
 */
export async function startModelFixture(model = "local-fixture") {
  const fixture = { model, turns: [], respond: undefined, streamed: [], failure: undefined };
  const server = createServer(async (request, response) => {
    try {
      if (request.url === "/v1/models") {
        response.writeHead(200, { "Content-Type": "application/json" });
        return response.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
      }
      if (request.url !== "/v1/chat/completions" || request.method !== "POST") return response.writeHead(404).end();
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      if (!body.stream) {
        response.writeHead(200, { "Content-Type": "application/json" });
        return response.end(JSON.stringify({
          id: "title", object: "chat.completion", created: 1, model,
          choices: [{ index: 0, message: { role: "assistant", content: "Fixture chat" }, finish_reason: "stop" }],
        }));
      }
      // A one-shot request, such as a chat title, which Pi also streams. A
      // chat step always offers tools.
      if (!body.tools?.length) {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({
          id: "title", object: "chat.completion.chunk", created: 1, model,
          choices: [{ index: 0, delta: { role: "assistant", content: "Fixture chat" }, finish_reason: "stop" }],
        })}\n\n`);
        return response.end("data: [DONE]\n\n");
      }
      fixture.streamed.push({ userAgent: request.headers["user-agent"], body });
      const turn = fixture.turns.shift() ?? fixture.respond;
      if (!turn) throw new Error("The model fixture received a turn the test did not script");
      let started = false;
      const write = (delta, finishReason = null) => {
        if (!started) response.writeHead(200, { "Content-Type": "text/event-stream" });
        started = true;
        response.write(`data: ${JSON.stringify({
          id: "turn", object: "chat.completion.chunk", created: 1, model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`);
      };
      await turn({
        body, response,
        text: (content) => write({ role: "assistant", content }),
        finish: () => { write({}, "stop"); response.end("data: [DONE]\n\n"); },
        callTool: (id, name, args = {}) => {
          write({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
          write({}, "tool_calls");
          response.end("data: [DONE]\n\n");
        },
      });
    } catch (error) {
      fixture.failure = error;
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  fixture.env = { MIKE_E2E_OLLAMA_PORT: String(server.address().port) };
  fixture.close = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };
  return fixture;
}

export const reply = (answer) => ({ text, finish }) => { text(answer); finish(); };

// The labels of a failed search in the conversation (WebActivityBlock.tsx),
// anchored so the model's own prose about search does not count.
const SEARCH_UNAVAILABLE = /^Web search (?:failed for|unavailable$)/;

/**
 * Wait for a web search turn to end and say how it went: "answered-with-source"
 * (a search ran and the answer links a source), "search-unavailable" (the app
 * showed its search-unavailable notice, no search succeeded, and the turn
 * ended normally), or "other" with what was seen. A turn that fails, or never
 * ends, throws.
 */
export async function webSearchOutcome(page, conversation, timeout = 180_000) {
  const sources = conversation.locator('a[href^="http://"], a[href^="https://"]');
  const searched = conversation.getByText(/^Searched the web/);
  const unavailable = conversation.getByText(SEARCH_UNAVAILABLE);
  const failed = conversation.getByText("Sorry, something went wrong.", { exact: true });
  // The turn's activity is folded away once it finishes, so wait for the
  // answer's Copy button, not for a search label.
  await conversation.getByRole("button", { name: "Copy response", exact: true }).or(failed).last().waitFor({ timeout });
  await page.getByRole("button", { name: "Stop response", exact: true }).waitFor({ state: "hidden", timeout });
  if (await failed.count()) throw new Error("The web search turn failed instead of answering or saying search was unavailable");
  // A finished turn folds its activity away; the search labels are inside.
  const steps = conversation.getByRole("button", { name: /^Completed in \d+ steps?$/ }).last();
  if (await steps.count() && (await steps.getAttribute("aria-expanded")) !== "true") await steps.click();
  const seen = {
    sources: await sources.count(),
    searched: await searched.count(),
    unavailable: await unavailable.count(),
  };
  if (seen.searched && seen.sources) return { outcome: "answered-with-source", ...seen };
  if (seen.unavailable && !seen.searched) {
    await page.getByPlaceholder("How can I help?").waitFor(deadline);
    return { outcome: "search-unavailable", ...seen };
  }
  return { outcome: "other", ...seen };
}
