import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { judge } from "./investigator-outcome.mjs";
import { task } from "./investigator-task.mjs";
import { triage } from "./sentry-triage.mjs";

const fix = { kind: "fix", title: "fix(uploads): retry the job claim when its connection drops", body: "## Summary\n\n…" };
const source = "backend/src/modules/uploads/uploads.processing.ts";
const testFile = "backend/src/modules/uploads/__tests__/uploads.processing.test.ts";

test("a fix with a test, in code the investigator may change, becomes a pull request", () => {
  assert.equal(judge({ outcome: fix, files: [source, testFile] }).kind, "fix");
});

test("a fix that touches what a person must change is published as a diagnosis instead", () => {
  for (const file of [
    ".github/workflows/ci.yml",
    "backend/package.json",
    "backend/migrations/20261208_01_x.sql",
    "backend/src/modules/auth/auth.routes.ts",
    "backend/src/lib/billing/stripe.ts",
    "frontend/wrangler.toml",
    "backend/.env.example",
    "scripts/factory/fix-scope.mjs",
  ]) {
    const result = judge({ outcome: fix, files: [source, testFile, file] });
    assert.equal(result.kind, "diagnosis", file);
    assert.match(result.outcome.body, new RegExp(file.replaceAll(".", "\\.")), file);
    assert.doesNotMatch(result.outcome.title, /^fix/);
  }
});

test("a fix without a test, or that only changes reporting, is not opened as a pull request", () => {
  assert.match(judge({ outcome: fix, files: [source] }).outcome.body, /added no test/);
  const reporting = { ...fix, title: "fix(sentry): steadier fingerprint for upload failures" };
  assert.match(judge({ outcome: reporting, files: [source, testFile] }).outcome.body, /chore\(observability\)/);
  assert.equal(judge({ outcome: fix, files: [] }).kind, "diagnosis");
});

test("a diagnosis is published as written, and a missing outcome stops the run", () => {
  const diagnosis = { kind: "diagnosis", title: "Uploads fail when the provider is down", body: "…" };
  assert.deepEqual(judge({ outcome: diagnosis, files: [source] }).outcome, diagnosis);
  assert.equal(judge({ outcome: null, files: [] }).ok, false);
  assert.equal(judge({ outcome: { kind: "merge", title: "x", body: "y" }, files: [] }).ok, false);
});

test("the task handed to the investigator is the triage's Nth, or nothing", () => {
  const read = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));
  const fixture = read("./fixtures/sentry-2026-12-08.json");
  const report = { app: "mike", ...triage(fixture.rows, { now: fixture.capturedAt, overrides: read("./sentry-families.json") }) };
  assert.match(task(report, 1), /^## mike-frontend: api unreachable from the browser\n/);
  assert.match(task(report, 1), /\| MIKE-FRONTEND-9 \| active/);
  assert.equal(task(report, 99), "");
});
