#!/usr/bin/env node
// Does a fix's test prove the fix? Runs the tests a change adds or edits
// against the code as it was before the change. A test that passes there says
// nothing about the change: it would pass whether or not the bug is fixed.
//
// The check copies the changed test files, and nothing else, onto a checkout
// of the base commit and runs each one:
//
//   - at least one must run on the base and fail there (the bug is caught),
//   - every one must pass on the head (the fix works).
//
// A test that cannot load on the base (it imports a file the change adds)
// fails there whether or not the bug exists, so it proves nothing.
//
//   node scripts/factory/test-validity.mjs --base origin/main
//   node scripts/factory/test-validity.mjs --base origin/main --require
//   node scripts/factory/test-validity.mjs --base origin/main --installs
//
// --require also fails a change that edits or deletes source but no test.
// --installs only prints the directories that need `npm ci` first. See
// docs/factory.md. No dependencies: Node 22 only.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";

// Where unit tests live and how one file is run: `dir` is the directory the
// runner starts in, `match` the repository paths it runs. The frontend's
// Vitest also runs the shared packages' tests (frontend/vitest.config.ts). A
// changed test outside these (a Playwright spec, say) is reported as not
// checked.
// `unloaded` reads a failed run's output: did the file fail before any of its
// tests ran? Vitest then counts no failed test (it found none, or stopped
// before its summary); `node --test` reports the file itself as the failure,
// with the exit code of its process.
// `skipped` reads a passing run's output: did every test skip? Suites that
// need a service this check does not start skip cleanly, and prove nothing.
export const vitest = {
  command: (file) => ["npx", "vitest", "run", file],
  unloaded: (output) => !/^\s*Tests\s+.*\bfailed\b/m.test(output),
  skipped: (output) => /^\s*Tests\s+\d+ skipped \(\d+\)/m.test(output),
};
export const nodeTest = {
  command: (file) => ["node", "--test", "--test-reporter=tap", file],
  unloaded: (output) => /^\s+exitCode: [1-9]/m.test(output),
  skipped: (output) => /^# pass 0$/m.test(output) && /^# skipped [1-9]/m.test(output),
};
export const WORKSPACES = [
  { dir: "backend", match: /^backend\/src\/.*\.test\.ts$/, ...vitest, install: true },
  { dir: "frontend", match: /^(frontend|packages\/(ui|client))\/src\/.*\.test\.tsx?$/, ...vitest, install: true },
  { dir: "scripts", match: /^scripts\/.*\.test\.mjs$/, ...nodeTest, install: false },
  { dir: "word-addin", match: /^word-addin\/[^/]+\.test\.mjs$/, ...nodeTest, install: false },
  { dir: "desktop", match: /^desktop\/src\/.*\.test\.[cm]?js$/, ...nodeTest, install: true },
];

// A shell suite (`*.test.sh`) is a test too; no runner here checks it.
const TEST_FILE = /\.(test|spec)\.([cm]?[jt]sx?|sh)$/;
// Changes to these are not what a unit test proves: documents, workflows,
// and dependency versions (a bump is checked by the suite as a whole).
const NOT_SOURCE = /(^|\/)(docs\/|\.github\/|README|CHANGELOG|LICENSE|package\.json$|package-lock\.json$|bun\.lock$)|\.(md|txt|png|jpg|svg)$/;

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

export function classify(changed, workspaces = WORKSPACES) {
  const tests = [];
  const unchecked = [];
  const source = [];
  for (const file of changed) {
    if (!TEST_FILE.test(file)) {
      if (!NOT_SOURCE.test(file)) source.push(file);
      continue;
    }
    const workspace = workspaces.find((entry) => entry.match.test(file));
    if (workspace) tests.push({ file, workspace, relative: posix.relative(workspace.dir, file) });
    else unchecked.push(file);
  }
  return { tests, unchecked, source };
}

function run(root, test) {
  const [command, ...args] = test.workspace.command(test.relative);
  // Under `node --test` this variable makes a nested `node --test` report to
  // its parent and exit 0 whatever its tests did.
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const result = spawnSync(command, args, {
    cwd: join(root, test.workspace.dir),
    encoding: "utf8",
    env: { ...env, CI: "1", FORCE_COLOR: "0" },
    maxBuffer: 64 * 1024 * 1024,
  });
  // Colour codes sit between the words `unloaded` looks for.
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.replace(/\x1b\[[0-9;]*m/g, "");
  const passed = result.status === 0;
  return { passed, output, loaded: passed || !test.workspace.unloaded?.(output), skipped: passed && Boolean(test.workspace.skipped?.(output)) };
}

function tail(output, lines = 25) {
  return output.trimEnd().split("\n").slice(-lines).map((line) => `    ${line}`).join("\n");
}

// What the change did, from the merge base: the tests it adds or edits (the
// ones there are to run), and the source it touches. A deleted source file is
// a source change; a deleted test is not a test to run.
function changes(root, base, workspaces) {
  const mergeBase = git(root, "merge-base", base, "HEAD").trim();
  const names = (filter) => git(root, "diff", "--name-only", `--diff-filter=${filter}`, mergeBase, "HEAD").split("\n").filter(Boolean);
  const { tests, unchecked, source } = classify(names("AMR"), workspaces);
  return { mergeBase, tests, unchecked, source: [...source, ...classify(names("D"), workspaces).source] };
}

// The directories whose dependencies the changed tests need installed.
export function installs({ root, base, workspaces = WORKSPACES }) {
  const { tests } = changes(root, base, workspaces);
  return [...new Set(tests.filter((test) => test.workspace.install).map((test) => test.workspace.dir))];
}

export function check({ root, base, require = false, workspaces = WORKSPACES, log = console.log }) {
  const { mergeBase, tests, unchecked, source } = changes(root, base, workspaces);

  for (const file of unchecked) log(`not checked (no unit-test runner for it): ${file}`);

  if (source.length === 0) {
    log("No source file changed, so there is nothing for a test to prove. Skipped.");
    return { ok: true, outcome: "no-source" };
  }
  if (tests.length === 0 && unchecked.length > 0) {
    log("The change edits tests this check has no runner for (listed above); their own CI job covers them. Skipped.");
    return { ok: true, outcome: "unchecked-tests" };
  }
  if (tests.length === 0) {
    if (!require) {
      log("The change edits source but no unit test. Skipped (pass --require to fail on this).");
      return { ok: true, outcome: "no-tests" };
    }
    log(
      [
        "This change edits source files but adds or edits no unit test:",
        ...source.slice(0, 10).map((file) => `  ${file}`),
        "",
        "Add a test that fails without the change and passes with it.",
        "If no test can cover it, say why in the pull request and add the label `no-regression-test`.",
      ].join("\n"),
    );
    return { ok: false, outcome: "no-tests" };
  }

  const scratch = mkdtempSync(join(tmpdir(), "test-validity-"));
  const baseRoot = join(scratch, "base");
  try {
    git(root, "worktree", "add", "--detach", baseRoot, mergeBase);
    for (const workspace of new Set(tests.map((test) => test.workspace))) {
      if (!workspace.install) continue;
      const headModules = join(root, workspace.dir, "node_modules");
      if (!existsSync(headModules)) {
        throw new Error(`${workspace.dir}/node_modules is missing. Run \`npm ci\` in ${workspace.dir} first.`);
      }
      const lock = (at) => {
        const file = join(at, workspace.dir, "package-lock.json");
        return existsSync(file) ? readFileSync(file, "utf8") : "";
      };
      if (lock(root) === lock(baseRoot)) {
        symlinkSync(headModules, join(baseRoot, workspace.dir, "node_modules"), "dir");
      } else {
        log(`${workspace.dir}: dependencies changed, installing the base's own.`);
        const installed = spawnSync("npm", ["ci", "--ignore-scripts"], { cwd: join(baseRoot, workspace.dir), stdio: "inherit" });
        if (installed.status !== 0) throw new Error(`npm ci failed in the base checkout of ${workspace.dir}.`);
      }
    }
    for (const test of tests) {
      mkdirSync(dirname(join(baseRoot, test.file)), { recursive: true });
      cpSync(join(root, test.file), join(baseRoot, test.file));
    }

    const ran = tests.map((test) => ({ test, after: run(root, test) }));
    for (const { test } of ran.filter((entry) => entry.after.skipped)) {
      log(`not checked (every test in it is skipped here; it needs a service this check does not start): ${test.file}`);
    }
    if (ran.every((entry) => entry.after.skipped)) {
      log("None of the changed tests can run here, so this check proves nothing either way. Skipped.");
      return { ok: true, outcome: "skipped-tests" };
    }
    const results = ran.filter((entry) => !entry.after.skipped).map(({ test, after }) => {
      const before = run(baseRoot, test);
      const without = before.passed ? "passes" : before.loaded ? "fails" : "cannot load";
      log(`${test.file}: ${without} without the change, ${after.passed ? "passes" : "fails"} with it`);
      return { file: test.file, before, after };
    });

    const broken = results.filter((result) => !result.after.passed);
    if (broken.length > 0) {
      log(["", "These tests fail with the change applied:", ...broken.map((result) => `  ${result.file}\n${tail(result.after.output)}`)].join("\n"));
      return { ok: false, outcome: "fails-on-head", results };
    }
    const proving = results.filter((result) => !result.before.passed && result.before.loaded);
    const unloaded = results.filter((result) => !result.before.loaded);
    if (proving.length === 0 && unloaded.length > 0) {
      log(
        [
          "",
          "Inconclusive: these tests could not load on the old code, so they fail there whether or not the bug exists:",
          ...unloaded.map((result) => `  ${result.file}\n${tail(result.before.output)}`),
          "",
          "Usually the test imports a file this change adds. Assert the bug through code that exists on the base,",
          "so the test runs there and fails on what users saw.",
          "If no such test can be written, say why in the pull request and add the label `no-regression-test`.",
        ].join("\n"),
      );
      return { ok: false, outcome: "inconclusive", results };
    }
    if (proving.length === 0) {
      log(
        [
          "",
          "Every changed test passes without the change, so none of them proves it:",
          ...results.map((result) => `  ${result.file}`),
          "",
          "Make a test fail on the old code first: check out the base, copy the test over, and run it.",
          "A test that asserts the bug's own symptom (the error users saw, the wrong value) is the one to write.",
          "If the change is not a behaviour change, do not title it `fix`, or add the label `no-regression-test` and say why.",
        ].join("\n"),
      );
      return { ok: false, outcome: "passes-on-base", results };
    }
    log(["", "Proved by:", ...proving.map((result) => `  ${result.file}\n${tail(result.before.output, 8)}`)].join("\n"));
    if (unloaded.length > 0) log(["", "Could not load on the old code, so not counted:", ...unloaded.map((result) => `  ${result.file}`)].join("\n"));
    return { ok: true, outcome: "proved", results };
  } finally {
    spawnSync("git", ["worktree", "remove", "--force", baseRoot], { cwd: root });
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--base");
  const base = at >= 0 ? argv[at + 1] : "origin/main";
  const root = git(process.cwd(), "rev-parse", "--show-toplevel").trim();
  try {
    if (argv.includes("--installs")) console.log(installs({ root, base }).join("\n"));
    else process.exitCode = check({ root, base, require: argv.includes("--require") }).ok ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
