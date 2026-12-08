// The fixture is the real fortnight to 8 Dec 2026 (fork names and hosted build
// hashes replaced). A fix run on 3 Dec took the ten issues with the most
// events from this data: six were self-hosted-only, three were bursts that
// had already ended, and the upload worker's one failure was fixed for one of
// its eight error codes. Each test below is one of those mistakes.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { TASK_HEADINGS, familyOf, fetchRows, renderReport, triage } from "./sentry-triage.mjs";

const read = (name) => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));
const fixture = read("./fixtures/sentry-2026-12-08.json");
const overrides = read("./sentry-families.json");

const byIssue = (report, issue) => report.families.find((family) => family.issues.some((member) => member.issue === issue));
const member = (report, issue) => byIssue(report, issue).issues.find((entry) => entry.issue === issue);

// What Sentry would have shown at an earlier moment: later rows are gone and
// a row still arriving was last seen "now". Counts of ended rows are exact.
function asOf(rows, now) {
  const at = new Date(now);
  return rows
    .filter((row) => new Date(row.firstSeen) <= at)
    .map((row) => (new Date(row.lastSeen) > at ? { ...row, lastSeen: at.toISOString() } : row));
}

test("the most frequent issue of the week was a burst that had ended three days before the run", () => {
  const report = triage(asOf(fixture.rows, "2026-12-03T21:00:00Z"), { now: "2026-12-03T21:00:00Z", overrides });
  const top = [...report.families].sort((a, b) => b.events - a.events)[0];
  assert.equal(top.issues[0].issue, "MIKE-BACKEND-KJ");
  assert.equal(member(report, "MIKE-BACKEND-KJ").state, "burst-ended");
  assert.equal(byIssue(report, "MIKE-BACKEND-KC").decision, "skip");
  assert.equal(byIssue(report, "MIKE-FRONTEND-6D").decision, "skip");
});

test("stopped issues do not become tasks however many events they had", () => {
  const report = triage(fixture.rows, { now: fixture.capturedAt, overrides });
  for (const issue of ["MIKE-BACKEND-KC", "MIKE-FRONTEND-6D", "MIKE-FRONTEND-2D", "MIKE-BACKEND-4M"]) {
    assert.equal(byIssue(report, issue).decision, "skip", issue);
    assert.match(byIssue(report, issue).reason, /^ended/, issue);
  }
});

test("a fork's own crashes are left out", () => {
  const report = triage(fixture.rows, { now: fixture.capturedAt, overrides });
  for (const issue of ["MIKE-BACKEND-N9", "MIKE-BACKEND-N8", "MIKE-BACKEND-NA", "MIKE-BACKEND-7A"]) {
    assert.match(byIssue(report, issue).reason, /^fork-only/, issue);
  }
});

test("an issue a fork shares with our builds is not fork-only", () => {
  const report = triage(fixture.rows, { now: "2026-11-28T12:00:00Z", overrides });
  assert.equal(member(report, "MIKE-FRONTEND-6D").state, "active");
});

test("the upload worker's error codes are one task, not eight", () => {
  const report = triage(fixture.rows, { now: fixture.capturedAt, overrides });
  const family = byIssue(report, "MIKE-BACKEND-GE");
  assert.equal(family.decision, "task");
  assert.equal(family.route, "community");
  const issues = family.issues.map((entry) => entry.issue);
  for (const issue of ["E0", "GE", "GK", "4A", "MD", "DX", "4C", "H6"]) {
    assert.ok(issues.includes(`MIKE-BACKEND-${issue}`), issue);
  }
  // The code the first run fixed has stopped; the task still stands on the rest.
  assert.equal(member(report, "MIKE-BACKEND-E0").state, "stopped");
});

test("two distinct failures of one operation stay apart", () => {
  const row = (title) => ({ project: "mike-backend", title, culprit: "" });
  assert.notEqual(
    familyOf(row("AppError: Failure in chat.turn / chat-stream / chat.stream_failed / api_call / 404")),
    familyOf(row("AppError: Failure in chat.turn / chat-stream / chat.provider_unavailable / retry_exhausted / 503")),
  );
  assert.equal(
    familyOf(row("Error: Failure in upload-worker / iteration / ECONNRESET")),
    familyOf(row("Error: Failure in upload-worker / iteration / 57014")),
  );
});

test("a failure whose fix is waiting in an open pull request is not handed out again", () => {
  const openPullRequests = [
    { number: 1000, headRefName: "fix/sentry-mike-backend-b9", title: "fix(workflows): keep the installed catalog", body: "" },
  ];
  const without = triage(fixture.rows, { now: fixture.capturedAt, overrides });
  assert.equal(byIssue(without, "MIKE-BACKEND-B9").decision, "task");
  const report = triage(fixture.rows, { now: fixture.capturedAt, overrides, openPullRequests });
  assert.match(byIssue(report, "MIKE-BACKEND-B9").reason, /^fix-awaiting-merge/);
  // B9 must not match a pull request for B90.
  const near = triage(fixture.rows, {
    now: fixture.capturedAt,
    overrides,
    openPullRequests: [{ number: 1, headRefName: "fix/sentry-mike-backend-b90", title: "", body: "" }],
  });
  assert.equal(byIssue(near, "MIKE-BACKEND-B9").decision, "task");
});

test("tasks on the current hosted release come first", () => {
  const report = triage(fixture.rows, { now: fixture.capturedAt, overrides });
  assert.equal(report.currentHostedRelease, "mike@2.1.0+build13");
  const tasks = report.families.filter((family) => family.decision === "task");
  assert.ok(tasks[0].hostedOnCurrentRelease > 0);
  const firstWithout = tasks.findIndex((family) => family.hostedOnCurrentRelease === 0);
  assert.ok(tasks.slice(firstWithout).every((family) => family.hostedOnCurrentRelease === 0));
});

test("every task follows the task template's headings", () => {
  const template = readFileSync(new URL("../../.github/ISSUE_TEMPLATE/agent-task.md", import.meta.url), "utf8");
  const headings = [...template.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
  assert.deepEqual(headings, TASK_HEADINGS);
  const markdown = renderReport({ app: "mike", ...triage(fixture.rows, { now: fixture.capturedAt, overrides }) });
  const first = markdown.split("\n# Tasks\n")[1].split("\n## ")[1];
  assert.deepEqual([...first.matchAll(/^### (.+)$/gm)].map((match) => match[1]), TASK_HEADINGS);
});

test("the Sentry query follows pagination and names the fix when the token is refused", async () => {
  const pages = [
    { link: '<https://sentry.example/next>; rel="next"; results="true"; cursor="0:100:0"', data: [{ issue: "A-1", project: "p", title: "t", culprit: "c", environment: "production", release: "mike@1.0.0", "count()": 3, "min(timestamp)": "2026-12-01T00:00:00+00:00", "last_seen()": "2026-12-02T00:00:00+00:00" }] },
    { link: '<https://sentry.example/next>; rel="next"; results="false"; cursor="0:200:0"', data: [{ issue: "A-2", project: "p", title: "t", culprit: null, environment: "self-hosted", release: "mike@0.0.0", "count()": 1, "min(timestamp)": "2026-12-01T00:00:00+00:00", "last_seen()": "2026-12-02T00:00:00+00:00" }] },
  ];
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    const page = pages[seen.length - 1];
    return { ok: true, headers: new Headers({ link: page.link }), json: async () => ({ data: page.data }) };
  };
  const rows = await fetchRows({ org: "acme", token: "secret", url: "https://sentry.example", fetchImpl });
  assert.deepEqual(rows.map((row) => [row.issue, row.count, row.culprit]), [["A-1", 3, "c"], ["A-2", 1, ""]]);
  assert.match(seen[1].url, /cursor=0%3A100%3A0/);
  assert.equal(seen[0].init.headers.Authorization, "Bearer secret");
  await assert.rejects(
    fetchRows({ org: "acme", token: "bad", fetchImpl: async () => ({ ok: false, status: 403 }) }),
    /org:read/,
  );
});
