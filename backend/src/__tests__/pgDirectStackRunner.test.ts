import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// scripts/test-pg-direct-stack.sh with everything it starts replaced: what it
// makes of Vitest's answers, and what of this shell reaches the scripts it runs.
const RUNNER = "backend/scripts/test-pg-direct-stack.sh";
const SCRIPTS = ["test-document-lifecycle-concurrency.mjs", "test-org-departure-locks.mjs"];
let root = "";
const write = (file: string, body: string, mode = 0o644) => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), body, { mode });
};

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "pg-direct-runner-"));
  write("scripts/pg-direct-stack.sh", `
if [ "$1" = up ]; then
  mkdir -p "$PG_DIRECT_DATA_DIR"
  printf 'SUPABASE_URL=http://127.0.0.1:1\\nSUPABASE_SECRET_KEY=x\\n' >"$PG_DIRECT_DATA_DIR/stack.env"
  printf 'DATABASE_URL=postgres://o:p@127.0.0.1:1/mike\\nSUPABASE_TEST_DB_URL=postgres://o:p@127.0.0.1:1/mike\\n' >"$PG_DIRECT_DATA_DIR/owner.env"
fi`);
  write(RUNNER, "");
  copyFileSync(path.resolve(__dirname, "../../scripts/test-pg-direct-stack.sh"), path.join(root, RUNNER));
  write("backend/src/one.postgres.test.ts", "");
  for (const name of SCRIPTS) {
    write(`backend/scripts/${name}`, `import { writeFileSync } from "node:fs"; writeFileSync("${name}.json", JSON.stringify(process.env));`);
  }
  write("bin/psql", "#!/bin/sh\n", 0o755);
  write("bin/curl", "#!/bin/sh\nprintf 502\n", 0o755);
  // Every test it is given passes, whatever Vitest then exits with.
  write("bin/npx", `#!/usr/bin/env node
const args = process.argv.slice(2);
const file = args.find((arg) => arg.startsWith("--outputFile=")).slice(13);
const testResults = args.filter((arg) => arg.startsWith("src/")).map((name) => ({
  name: "/repo/backend/" + name, message: "",
  assertionResults: [{ status: "passed" }, ...(name.includes("playbookRecovery") ? [{ status: "pending" }] : [])],
}));
require("node:fs").writeFileSync(file, JSON.stringify({ success: true, testResults }));
process.exit(Number(process.env.FAKE_VITEST_EXIT));
`, 0o755);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const run = (env: Record<string, string>) =>
  spawnSync("bash", [path.join(root, RUNNER)], {
    encoding: "utf8",
    env: { PATH: `${path.join(root, "bin")}:${process.env.PATH}`, TMPDIR: root, PG_DIRECT_TEST_PORT_BASE: "1", ...env },
  });

describe("the runner of the database suites", () => {
  it("passes when Vitest does, and keeps this shell's other databases out of the scripts it runs", () => {
    const elsewhere = { MIKE_TEST_POSTGRES_CONTAINER: "another", MIKE_TEST_POSTGRES_DATABASE: "mike_sql_another", PGSERVICE: "another", PGOPTIONS: "-c role=another" };
    const { status, stdout, stderr } = run({ FAKE_VITEST_EXIT: "0", ...elsewhere });
    expect({ status, failed: stdout.includes("FAIL") }, stdout + stderr).toEqual({ status: 0, failed: false });
    for (const name of SCRIPTS) {
      const seen = JSON.parse(readFileSync(path.join(root, "backend", `${name}.json`), "utf8"));
      expect(seen.SUPABASE_TEST_DB_URL).toBe("postgres://o:p@127.0.0.1:1/mike");
      expect(Object.keys(seen).filter((key) => key in elsewhere)).toEqual([]);
    }
  }, 60_000);

  it("fails when Vitest does, though every test in its report passed", () => {
    const { status, stdout } = run({ FAKE_VITEST_EXIT: "1" });
    expect(status).toBe(1);
    expect(stdout).toContain("vitest exited 1, though no test in its report failed");
  }, 60_000);
});
