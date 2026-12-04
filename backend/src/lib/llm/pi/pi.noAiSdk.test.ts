/**
 * The desktop app ships without the AI SDK packages, so its backend must
 * never load them. Vitest itself loads modules through its own runner and the
 * test files around this one import the AI SDK, so the check runs in a
 * fresh Node process (tsx, as `npm run dev` runs the backend): a module
 * resolve hook records every module the process loads and, for the desktop,
 * makes resolving an AI SDK package throw, as in the shipped app. The same
 * turns on the web backend must load the AI SDK, and no Pi module.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const BACKEND = path.resolve(__dirname, "../../../..");
const FIXTURE = path.resolve(__dirname, "../__tests__/noAiSdk.fixture.ts");

async function report(env: Record<string, string>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mike-no-ai-sdk-"));
  const reportFile = path.join(dir, "report.json");
  await run(process.execPath, ["--import", "tsx", FIXTURE], {
    cwd: BACKEND,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      NODE_ENV: "test",
      FIXTURE_REPORT: reportFile,
      ...env,
    },
    timeout: 60_000,
  });
  const result = JSON.parse(await readFile(reportFile, "utf8")) as {
    streamed: string;
    ran: string[];
    completed: string;
    resolved: string[];
    blocked: string[];
  };
  await rm(dir, { recursive: true, force: true });
  return {
    ...result,
    aiSdk: result.resolved.filter((url) => /\/node_modules\/(?:ai|@ai-sdk\/[^/]+|@openrouter\/ai-sdk-provider)\//.test(url)),
    pi: result.resolved.filter((url) => url.includes("/node_modules/@earendil-works/pi-ai/")),
  };
}

const DESKTOP = { MIKE_DESKTOP_BACKEND: "1", FIXTURE_BLOCK_AI_SDK: "1" };

describe("the desktop model layer", () => {
  it("answers through Pi, tool calls included, with the AI SDK absent", async () => {
    const { streamed, ran, completed, aiSdk, pi, blocked } = await report(DESKTOP);

    expect(streamed).toBe("ok,ok,ok");
    expect(ran).toEqual(["read_document"]);
    expect(completed).toBe("ok");
    expect(pi.length).toBeGreaterThan(0);
    expect(blocked).toEqual([]);
    expect(aiSdk).toEqual([]);
  }, 60_000);

  it("is checked in a process where loading the AI SDK fails", async () => {
    await expect(report({ ...DESKTOP, FIXTURE_LOAD_AI_SDK: "1" })).rejects.toMatchObject({
      stderr: expect.stringContaining("Cannot find package 'ai'"),
    });
  }, 60_000);

  it("is checked by a report that lists the AI SDK, and no Pi module, on the web backend", async () => {
    const { streamed, ran, completed, aiSdk, pi } = await report({});

    expect(streamed).toBe("ok,ok,ok");
    expect(ran).toEqual(["read_document"]);
    expect(completed).toBe("ok");
    expect(aiSdk.length).toBeGreaterThan(0);
    expect(pi).toEqual([]);
  }, 60_000);
});
