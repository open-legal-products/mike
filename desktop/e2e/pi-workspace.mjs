// Shared plumbing for the packaged suites that drive the full Mac workspace
// with Pi behind it (pi-recovery, pi-live).
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { _electron as electron } from "playwright-core";
import { LAUNCH_ARGS, completeOnboardingIfRequired, dismissFirstRunOverlay, packagedAppBinary } from "./helpers.mjs";

export const ORIGIN = "http://localhost:42815";
export const ARTIFACTS = path.join(import.meta.dirname, "artifacts");
export const deadline = { timeout: 90_000 };

export function launchWorkspace(userData, env = {}, args = []) {
  return electron.launch({
    executablePath: packagedAppBinary(path.join(import.meta.dirname, "..")),
    args: [...args, ...LAUNCH_ARGS],
    env: { ...process.env, MIKE_USER_DATA_DIR: userData, MIKE_SERVER_URL: "", ...env },
  });
}

/**
 * First launch: chooser → local guest → assistant. Later launches open the
 * assistant directly, or the sign-in page when the previous run was killed
 * before Chromium wrote its session cookie to disk.
 */
export async function openAssistant(app) {
  const page = await app.firstWindow();
  const local = page.getByRole("button", { name: /Start on this Mac/ });
  const guest = page.getByRole("button", { name: "Continue on this Mac" });
  const input = page.getByPlaceholder("How can I help?");
  await local.or(guest).or(input).first().waitFor({ timeout: 120_000 });
  if (await local.isVisible()) {
    await local.click({ timeout: 120_000 });
    await guest.or(input).first().waitFor({ timeout: 120_000 });
  }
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
  const main = app.process();
  const pids = [...descendants(main.pid), main.pid];
  for (const pid of pids) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  if (main.exitCode === null && main.signalCode === null) await once(main, "exit");
  // Children of the killed postmaster notice and exit on their own.
  await new Promise((resolve) => setTimeout(resolve, 2_000));
}

/**
 * A loopback stand-in for Ollama. Each streamed chat request is answered by
 * the next entry of `turns`: a function given `{ body, text, finish, response }`.
 */
export async function startModelFixture(model = "local-fixture") {
  const fixture = { model, turns: [], streamed: [], failure: undefined };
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
      fixture.streamed.push({ userAgent: request.headers["user-agent"], body });
      const turn = fixture.turns.shift();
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
