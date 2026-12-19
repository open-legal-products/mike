import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// A real process and a real worker thread, each loading scopeRoleSecrets the
// way instrument.ts does, report which variables they are left with.
const SCOPE = path.resolve(__dirname, "scopeRoleSecrets.ts");
const TSX = require.resolve("tsx/cjs");

const PROGRAM = `
require(${JSON.stringify(TSX)});
require(${JSON.stringify(SCOPE)});
const { Worker, isMainThread, parentPort } = require("node:worker_threads");
if (isMainThread) {
  const thread = new Worker(__filename);
  thread.once("message", (threadNames) => {
    process.stdout.write(JSON.stringify({ main: Object.keys(process.env), thread: threadNames }));
  });
} else {
  parentPort.postMessage(Object.keys(process.env));
}
`;

describe("scopeRoleSecrets", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "scope-role-"));
    for (const entry of ["index.cjs", "worker.cjs", "syncSkills.cjs", "storageBroker.cjs"]) {
      writeFileSync(path.join(dir, entry), PROGRAM);
    }
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function start(entry: string, extra: NodeJS.ProcessEnv = {}) {
    const result = spawnSync(process.execPath, [path.join(dir, entry)], {
      env: {
        PATH: process.env.PATH,
        AUTH_HANDOFF_ENCRYPTION_SECRET: "handoff",
        ANTHROPIC_API_KEY: "model",
        MIKE_SKILLS_GITHUB_TOKEN: "github",
        DATABASE_URL: "postgres://user:password@db/postgres",
        SUPABASE_SECRET_KEY: "service",
        ...extra,
      },
      encoding: "utf8",
    });
    expect(result.stderr).toBe("");
    return JSON.parse(result.stdout) as { main: string[]; thread: string[] };
  }

  it("leaves the API what it and its worker threads read, and the thread only its own", () => {
    const { main, thread } = start("index.cjs");
    expect(main).toEqual(expect.arrayContaining(["AUTH_HANDOFF_ENCRYPTION_SECRET", "ANTHROPIC_API_KEY", "SUPABASE_SECRET_KEY"]));
    expect(main).not.toContain("DATABASE_URL");
    expect(main).not.toContain("MIKE_SKILLS_GITHUB_TOKEN");
    expect(thread).toEqual(expect.arrayContaining(["ANTHROPIC_API_KEY", "SUPABASE_SECRET_KEY"]));
    expect(thread).not.toContain("AUTH_HANDOFF_ENCRYPTION_SECRET");
  });

  it("leaves a worker process without the API's sign-in secret", () => {
    const { main } = start("worker.cjs");
    expect(main).toContain("ANTHROPIC_API_KEY");
    expect(main).not.toContain("AUTH_HANDOFF_ENCRYPTION_SECRET");
  });

  it("leaves the skill sync its GitHub token and no model key", () => {
    const { main } = start("syncSkills.cjs");
    expect(main).toContain("MIKE_SKILLS_GITHUB_TOKEN");
    expect(main).not.toContain("ANTHROPIC_API_KEY");
  });

  it("refuses to start an API told to use the storage broker that still holds a bucket key", () => {
    const result = spawnSync(process.execPath, [path.join(dir, "index.cjs")], {
      env: {
        PATH: process.env.PATH,
        WORKERS_MODE: "none",
        STORAGE_BROKER_URL: "http://storage-broker:3002",
        R2_SECRET_ACCESS_KEY: "storage",
      },
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/R2_SECRET_ACCESS_KEY must not be set for the API/);
    expect(result.stderr).not.toContain("storage\n");
  });

  it("starts an API that uses the broker and holds no storage secret", () => {
    const { main } = start("index.cjs", {
      WORKERS_MODE: "none",
      STORAGE_BROKER_URL: "http://storage-broker:3002",
    });
    expect(main).toContain("STORAGE_BROKER_URL");
  });

  it("leaves the broker its storage keys and no database secret key", () => {
    const { main } = start("storageBroker.cjs", {
      R2_SECRET_ACCESS_KEY: "storage",
      DOWNLOAD_SIGNING_SECRET: "download",
      SUPABASE_GATE_SECRET: "gate",
    });
    expect(main).toEqual(expect.arrayContaining(["R2_SECRET_ACCESS_KEY", "DOWNLOAD_SIGNING_SECRET", "SUPABASE_GATE_SECRET"]));
    expect(main).not.toContain("SUPABASE_SECRET_KEY");
    expect(main).not.toContain("ANTHROPIC_API_KEY");
    expect(main).not.toContain("DATABASE_URL");
  });
});
