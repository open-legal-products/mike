/**
 * The desktop app's backend must not load the AI SDK when its model calls
 * run on Pi. Vitest itself loads modules through its own runner and the
 * test files around this one import the AI SDK, so the check runs in a
 * fresh Node process (tsx, as `npm run dev` runs the backend): a module
 * resolve hook records every module the process loads, and the report must
 * name no `ai` or `@ai-sdk/*` file. The same turns under
 * MIKE_DESKTOP_MODEL_LAYER=ai-sdk must list them, and no Pi module.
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
      MIKE_DESKTOP_BACKEND: "1",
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
  };
  await rm(dir, { recursive: true, force: true });
  return {
    ...result,
    aiSdk: result.resolved.filter((url) => /\/node_modules\/(?:ai|@ai-sdk\/[^/]+)\//.test(url)),
    pi: result.resolved.filter((url) => url.includes("/node_modules/@earendil-works/pi-ai/")),
  };
}

describe("the desktop model layer", () => {
  it("answers through Pi, tool calls included, without loading any AI SDK module", async () => {
    const { streamed, ran, completed, aiSdk, pi } = await report({});

    expect(streamed).toBe("ok,ok,ok");
    expect(ran).toEqual(["read_document"]);
    expect(completed).toBe("ok");
    expect(pi.length).toBeGreaterThan(0);
    expect(aiSdk).toEqual([]);
  }, 60_000);

  it("answers through the AI SDK, and not Pi, under MIKE_DESKTOP_MODEL_LAYER=ai-sdk", async () => {
    const { streamed, ran, completed, aiSdk, pi } = await report({ MIKE_DESKTOP_MODEL_LAYER: "ai-sdk" });

    expect(streamed).toBe("ok,ok,ok");
    expect(ran).toEqual(["read_document"]);
    expect(completed).toBe("ok");
    expect(aiSdk.length).toBeGreaterThan(0);
    expect(pi).toEqual([]);
  }, 60_000);

  it("is checked by a report that does list the AI SDK once it is loaded", async () => {
    const { aiSdk } = await report({ FIXTURE_LOAD_AI_SDK: "1" });

    expect(aiSdk.length).toBeGreaterThan(0);
  }, 60_000);
});
