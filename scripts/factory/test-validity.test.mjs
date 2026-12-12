import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { check, classify, installs, nodeTest, vitest } from "./test-validity.mjs";

const workspaces = [{ dir: "lib", match: /^lib\/.*\.test\.mjs$/, ...nodeTest, install: false }];

// A repository whose base has a bug: half(3) answers 1.
function repository(change) {
  const root = mkdtempSync(join(tmpdir(), "test-validity-fixture-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const write = (file, text) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  write("lib/half.mjs", "export const half = (n) => Math.floor(n / 2);\n");
  write("lib/half.test.mjs", 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { half } from "./half.mjs";\ntest("even", () => assert.equal(half(4), 2));\n');
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "change");
  for (const [file, text] of Object.entries(change)) {
    if (text === null) rmSync(join(root, file));
    else write(file, text);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "change");
  return root;
}

const fixed = "export const half = (n) => n / 2;\n";
const testOf = (assertion) =>
  `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { half } from "./half.mjs";\ntest("case", () => ${assertion});\n`;

function outcome(change, options = {}) {
  const root = repository(change);
  const lines = [];
  try {
    return { ...check({ root, base: "main", workspaces, log: (line) => lines.push(line), ...options }), log: lines.join("\n") };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a test that fails on the old code and passes on the new proves the fix", () => {
  const result = outcome({ "lib/half.mjs": fixed, "lib/half.test.mjs": testOf("assert.equal(half(3), 1.5)") });
  assert.equal(result.outcome, "proved");
  assert.equal(result.ok, true);
});

test("a test that already passed on the old code is refused, and the message says what to do", () => {
  const result = outcome({ "lib/half.mjs": fixed, "lib/half.test.mjs": testOf("assert.equal(half(8), 4)") });
  assert.equal(result.outcome, "passes-on-base");
  assert.equal(result.ok, false);
  assert.match(result.log, /Make a test fail on the old code first/);
});

test("a test that fails with the change applied is refused", () => {
  const result = outcome({ "lib/half.mjs": fixed, "lib/half.test.mjs": testOf("assert.equal(half(3), 2)") });
  assert.equal(result.outcome, "fails-on-head");
  assert.equal(result.ok, false);
});

const usingHelper = `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { half } from "./half.mjs";\nimport { close } from "./helper.mjs";\ntest("case", () => assert.ok(close(half(8), 4)));\n`;
const helper = "export const close = (a, b) => Math.abs(a - b) < 0.01;\n";

test("a test that cannot load on the old code is inconclusive, and the error is printed", () => {
  const result = outcome({ "lib/half.mjs": fixed, "lib/helper.mjs": helper, "lib/half.test.mjs": usingHelper }, { require: true });
  assert.equal(result.outcome, "inconclusive");
  assert.equal(result.ok, false);
  assert.match(result.log, /lib\/half\.test\.mjs: cannot load without the change, passes with it/);
  assert.match(result.log, /ERR_MODULE_NOT_FOUND/);
  assert.match(result.log, /helper\.mjs/);
  assert.doesNotMatch(result.log, /Proved by/);
});

test("a test that cannot load does not count, but another that runs and fails still proves the fix", () => {
  const result = outcome({
    "lib/half.mjs": fixed,
    "lib/helper.mjs": helper,
    "lib/half.test.mjs": usingHelper,
    "lib/odd.test.mjs": testOf("assert.equal(half(3), 1.5)"),
  });
  assert.equal(result.outcome, "proved");
  assert.match(result.log, /Proved by:\n  lib\/odd\.test\.mjs/);
  assert.match(result.log, /Could not load on the old code, so not counted:\n  lib\/half\.test\.mjs/);
});

test("one proving test is enough when other edited tests also pass on the old code", () => {
  const result = outcome({
    "lib/half.mjs": fixed,
    "lib/half.test.mjs": testOf("assert.equal(half(8), 4)"),
    "lib/odd.test.mjs": testOf("assert.equal(half(3), 1.5)"),
  });
  assert.equal(result.outcome, "proved");
});

test("a source change with no test passes unless a test is required", () => {
  assert.equal(outcome({ "lib/half.mjs": fixed }).ok, true);
  const required = outcome({ "lib/half.mjs": fixed }, { require: true });
  assert.equal(required.ok, false);
  assert.match(required.log, /no-regression-test/);
});

test("a fix covered only by a test this check cannot run is skipped, not refused", () => {
  const result = outcome({ "lib/half.mjs": fixed, "lib/half.test.sh": "exit 0\n" }, { require: true });
  assert.equal(result.ok, true);
  assert.equal(result.outcome, "unchecked-tests");
});

test("deleting source is a source change, so it needs a test too", () => {
  assert.equal(outcome({ "lib/half.mjs": null }).outcome, "no-tests");
  const required = outcome({ "lib/half.mjs": null }, { require: true });
  assert.equal(required.ok, false);
  assert.match(required.log, /lib\/half\.mjs/);
});

test("a deleted test is not run, and deleting only tests has nothing to prove", () => {
  assert.equal(outcome({ "lib/half.test.mjs": null }, { require: true }).outcome, "no-source");
});

test("a change to tests or docs alone has nothing to prove", () => {
  assert.equal(outcome({ "lib/half.test.mjs": testOf("assert.equal(half(8), 4)") }, { require: true }).outcome, "no-source");
  assert.equal(outcome({ "docs/half.md": "# half\n" }, { require: true }).outcome, "no-source");
});

test("the base checkout is removed afterwards", () => {
  const root = repository({ "lib/half.mjs": fixed, "lib/half.test.mjs": testOf("assert.equal(half(3), 1.5)") });
  try {
    check({ root, base: "main", workspaces, log: () => {} });
    const worktrees = execFileSync("git", ["worktree", "list"], { cwd: root, encoding: "utf8" }).trim().split("\n");
    assert.equal(worktrees.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("changed files are sorted into unit tests, other tests and source", () => {
  const result = classify([
    "backend/src/lib/a.test.ts",
    "backend/src/lib/a.ts",
    "frontend/src/app/b.test.tsx",
    "e2e/login.spec.ts",
    "scripts/factory/x.test.mjs",
    "docs/factory.md",
    ".github/workflows/ci.yml",
    "frontend/package.json",
    "frontend/package-lock.json",
    "packages/ui/src/Button.test.tsx",
    "packages/client/src/releaseName.test.ts",
    "packages/contracts/src/c.test.ts",
    "word-addin/server.test.mjs",
    "desktop/src/file-access.test.js",
    "scripts/stack.test.sh",
    "scripts/stack.sh",
  ]);
  assert.deepEqual(result.tests.map((entry) => [entry.workspace.dir, entry.relative]), [
    ["backend", "src/lib/a.test.ts"],
    ["frontend", "src/app/b.test.tsx"],
    ["scripts", "factory/x.test.mjs"],
    ["frontend", "../packages/ui/src/Button.test.tsx"],
    ["frontend", "../packages/client/src/releaseName.test.ts"],
    ["word-addin", "server.test.mjs"],
    ["desktop", "src/file-access.test.js"],
  ]);
  assert.deepEqual(result.unchecked, ["e2e/login.spec.ts", "packages/contracts/src/c.test.ts", "scripts/stack.test.sh"]);
  assert.deepEqual(result.source, ["backend/src/lib/a.ts", "scripts/stack.sh"]);
});

test("a test outside the runner's directory is run from it, and counts for its install", () => {
  const shared = (install) => [{ dir: "lib", match: /^(lib|shared)\/.*\.test\.mjs$/, ...nodeTest, install }];
  const change = { "lib/half.mjs": fixed, "shared/half.test.mjs": testOf("assert.equal(half(3), 1.5)").replace("./half.mjs", "../lib/half.mjs") };
  const result = outcome(change, { workspaces: shared(false), require: true });
  assert.equal(result.outcome, "proved");
  assert.match(result.log, /shared\/half\.test\.mjs: fails without the change, passes with it/);
  const root = repository(change);
  try {
    assert.deepEqual(installs({ root, base: "main", workspaces: shared(true) }), ["lib"]);
    assert.deepEqual(installs({ root, base: "main", workspaces: shared(false) }), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Vitest run with no failed test did not prove anything, and an all-skipped run is not a pass", () => {
  assert.equal(vitest.unloaded(" Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)\n"), false);
  assert.equal(vitest.unloaded(" Test Files  1 failed (1)\n      Tests  no tests\n"), true);
  assert.equal(vitest.unloaded("No test files found, exiting with code 1\n"), true);
  assert.equal(vitest.unloaded("failed to load config from vitest.config.ts\n"), true);
  assert.equal(vitest.skipped(" Test Files  1 skipped (1)\n      Tests  4 skipped (4)\n"), true);
  assert.equal(vitest.skipped("      Tests  3 passed | 1 skipped (4)\n"), false);
  assert.equal(nodeTest.skipped("# tests 1\n# pass 0\n# fail 0\n# skipped 1\n"), true);
  assert.equal(nodeTest.skipped("# tests 2\n# pass 1\n# fail 0\n# skipped 1\n"), false);
});
