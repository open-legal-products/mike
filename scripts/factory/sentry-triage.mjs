#!/usr/bin/env node
// Turns Sentry's error events into a short list of tasks worth an engineer's
// (or an agent's) time, and says why everything else was left out.
//
// Ranking issues by raw event count picks the wrong work: a burst that ended
// last week outranks a failure users hit today, a fork's broken build looks
// like ours, and one failure reported under eight error codes looks like
// eight small problems. This script applies the same rules on every run:
//
//   1. Group issues that are one failure (same operation, different code).
//   2. Leave out what only a fork reports.
//   3. Leave out what has stopped.
//   4. Leave out what already has a fix waiting in an open pull request.
//   5. Say where the fix goes: this repository when self-hosted installs are
//      affected, the hosted deployment's own repository when only it is.
//
//   node scripts/factory/sentry-triage.mjs --input events.json
//   SENTRY_AUTH_TOKEN=... SENTRY_ORG=... node scripts/factory/sentry-triage.mjs
//
// See docs/factory.md. No dependencies: Node 22 only.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HOUR = 60 * 60 * 1000;

export const DEFAULTS = {
  app: "mike",
  hostedEnvironment: "production",
  // An issue with no event for this long has stopped.
  quietHours: 72,
  // A burst is a failure whose every event fell inside burstSpanHours; it has
  // ended once it has been quiet for burstQuietHours.
  burstSpanHours: 24,
  burstQuietHours: 48,
};

export function parseRelease(release) {
  const match = /^([^@]+)@([^+]+)(?:\+(.+))?$/.exec(release ?? "");
  if (!match) return { app: null, version: null, build: null };
  return { app: match[1], version: match[2], build: match[3] ?? null };
}

const KIND = /^[a-z_]+\.[a-z_]+$/;
// Status codes, Postgres codes, errno names, HTTP methods and request paths
// say how a failure showed up on one occasion, not which failure it is.
const CODE = /^(\d{3}|\d{5}|[A-Z][A-Z0-9_]{2,}|\/.*)$/;

export function titleParts(title) {
  const match = /^(?:([A-Za-z]+): )?Failure in (.*)$/.exec(title ?? "");
  if (!match) return { type: null, segments: [title ?? ""] };
  return { type: match[1] ?? null, segments: match[2].split(" / ") };
}

export function familyOf(row, overrides = []) {
  const { type, segments } = titleParts(row.title);
  const text = segments.join(" / ");
  for (const rule of overrides) {
    if (rule.project && rule.project !== row.project) continue;
    if (new RegExp(rule.titleMatches).test(text)) return rule.family;
  }
  if (segments.length === 1 && segments[0] === "application") {
    return `${row.project}: untitled ${type ?? "error"} in ${row.culprit || "unknown code"}`;
  }
  const kindAt = segments.findIndex((segment, index) => index > 0 && KIND.test(segment));
  const kept = (kindAt < 0 ? segments : segments.slice(0, kindAt + 1)).filter(
    (segment) => !CODE.test(segment),
  );
  return `${row.project}: ${kept.join(" / ")}`;
}

function mentions(pullRequest, issue) {
  const pattern = new RegExp(`(^|[^a-z0-9])${issue}([^a-z0-9]|$)`, "i");
  return [pullRequest.headRefName, pullRequest.title, pullRequest.body].some(
    (text) => text && pattern.test(text),
  );
}

export function triage(rows, options = {}) {
  const settings = { ...DEFAULTS, ...options };
  const now = new Date(settings.now ?? Date.now()).getTime();
  const overrides = settings.overrides ?? [];
  const openPullRequests = settings.openPullRequests ?? [];

  const hostedReleases = new Map();
  for (const row of rows) {
    if (row.environment !== settings.hostedEnvironment) continue;
    if (parseRelease(row.release).app !== settings.app) continue;
    const first = new Date(row.firstSeen).getTime();
    hostedReleases.set(row.release, Math.min(first, hostedReleases.get(row.release) ?? Infinity));
  }
  const currentHostedRelease =
    settings.hostedRelease ??
    [...hostedReleases].sort((a, b) => b[1] - a[1])[0]?.[0] ??
    null;

  const families = new Map();
  for (const row of rows) {
    const name = familyOf(row, overrides);
    if (!families.has(name)) families.set(name, { family: name, issues: new Map() });
    const issues = families.get(name).issues;
    if (!issues.has(row.issue)) {
      issues.set(row.issue, {
        issue: row.issue,
        project: row.project,
        title: row.title,
        culprit: row.culprit,
        events: 0,
        hosted: 0,
        hostedOnCurrentRelease: 0,
        community: 0,
        fork: 0,
        unstamped: 0,
        firstSeen: row.firstSeen,
        lastSeen: row.lastSeen,
        lastSeenHosted: null,
        lastSeenCommunity: null,
      });
    }
    const issue = issues.get(row.issue);
    const { app, version } = parseRelease(row.release);
    issue.events += row.count;
    if (new Date(row.firstSeen) < new Date(issue.firstSeen)) issue.firstSeen = row.firstSeen;
    if (new Date(row.lastSeen) > new Date(issue.lastSeen)) issue.lastSeen = row.lastSeen;
    const later = (a, b) => (!a || new Date(b) > new Date(a) ? b : a);
    if (app !== settings.app) {
      issue.fork += row.count;
    } else if (row.environment === settings.hostedEnvironment) {
      issue.hosted += row.count;
      issue.lastSeenHosted = later(issue.lastSeenHosted, row.lastSeen);
      if (row.release === currentHostedRelease) issue.hostedOnCurrentRelease += row.count;
    } else {
      issue.community += row.count;
      issue.lastSeenCommunity = later(issue.lastSeenCommunity, row.lastSeen);
      if (version === "0.0.0") issue.unstamped += row.count;
    }
  }

  const quietFor = (timestamp) => (now - new Date(timestamp).getTime()) / HOUR;
  const active = (timestamp) => timestamp !== null && quietFor(timestamp) < settings.quietHours;

  const results = [];
  for (const { family, issues } of families.values()) {
    const members = [...issues.values()].map((issue) => {
      const span = (new Date(issue.lastSeen) - new Date(issue.firstSeen)) / HOUR;
      const quiet = quietFor(issue.lastSeen);
      let state = "active";
      if (issue.fork === issue.events) state = "fork-only";
      else if (span <= settings.burstSpanHours && quiet >= settings.burstQuietHours) state = "burst-ended";
      else if (quiet >= settings.quietHours) state = "stopped";
      const pullRequests = openPullRequests.filter((pr) => mentions(pr, issue.issue));
      return { ...issue, state, quietHours: Math.round(quiet), pullRequests };
    });
    members.sort((a, b) => b.events - a.events);

    const live = members.filter((member) => member.state === "active");
    const sum = (list, field) => list.reduce((total, member) => total + member[field], 0);
    const hostedActive = live.some((member) => active(member.lastSeenHosted));
    const communityActive = live.some((member) => active(member.lastSeenCommunity));

    let decision = "task";
    let reason = "";
    if (members.every((member) => member.state === "fork-only")) {
      decision = "skip";
      reason = "fork-only: every event comes from a build that is not ours, so no change here reaches it";
    } else if (live.length === 0) {
      decision = "skip";
      reason = "ended: no event from any issue in the group inside the quiet window";
    } else if (live.every((member) => member.pullRequests.length > 0)) {
      decision = "skip";
      reason = "fix-awaiting-merge: every issue still arriving is named by an open pull request";
    }

    results.push({
      family,
      decision,
      reason,
      // Where self-hosted installs are affected the fix must land in the
      // repository they build from; a hosted-only failure may be private code.
      route: communityActive ? "community" : hostedActive ? "hosted" : null,
      events: sum(members, "events"),
      activeEvents: sum(live, "events"),
      hostedOnCurrentRelease: sum(live, "hostedOnCurrentRelease"),
      hosted: sum(members, "hosted"),
      community: sum(members, "community"),
      fork: sum(members, "fork"),
      unstamped: sum(members, "unstamped"),
      issues: members,
    });
  }

  results.sort(
    (a, b) =>
      (a.decision === "task" ? 0 : 1) - (b.decision === "task" ? 0 : 1) ||
      b.hostedOnCurrentRelease - a.hostedOnCurrentRelease ||
      b.activeEvents - a.activeEvents ||
      b.events - a.events ||
      a.family.localeCompare(b.family),
  );
  return { now: new Date(now).toISOString(), currentHostedRelease, families: results };
}

// The headings of .github/ISSUE_TEMPLATE/agent-task.md, in order. A task from
// Sentry and a task a person files read the same way.
export const TASK_HEADINGS = ["Source", "Failure", "Evidence", "Where the fix goes", "Reproduce", "Done when", "Limits"];

export function renderTask(result, report) {
  const day = (timestamp) => timestamp.slice(0, 10);
  const rows = result.issues.map(
    (issue) =>
      `| ${issue.issue} | ${issue.state} | ${issue.hosted} | ${issue.community} | ${issue.fork} | ${day(issue.firstSeen)} | ${day(issue.lastSeen)} | ${issue.pullRequests.map((pr) => pr.url ?? `#${pr.number}`).join(" ") || ""} |`,
  );
  const where =
    result.route === "community"
      ? "This repository. Self-hosted installs report it, and they only get what merges here."
      : "The hosted deployment's repository. Only the hosted app reports it. If the code at fault is shared with this repository, fix it here instead so both get it.";
  const notes = [];
  if (result.unstamped > 0) {
    notes.push(`${result.unstamped} events carry release \`${report.app}@0.0.0\`, from builds made before releases were stamped. They will keep arriving until those installs rebuild.`);
  }
  if (result.hosted > 0 && result.hostedOnCurrentRelease === 0 && report.currentHostedRelease) {
    notes.push(`No hosted event on the current hosted release (\`${report.currentHostedRelease}\`). Check it is not already fixed there.`);
  }
  const sections = {
    Source: `Sentry, triaged ${day(report.now)}.`,
    Failure: `${result.family}\n\n${result.issues[0].title}\n\nRaised in \`${result.issues[0].culprit || "unknown"}\`.`,
    Evidence: [
      `${result.activeEvents} events from issues still arriving; ${result.events} in the whole window (${result.hosted} hosted, ${result.community} self-hosted, ${result.fork} from forks).`,
      "",
      "| Issue | State | Hosted | Self-hosted | Forks | First seen | Last seen | Open PR |",
      "| -- | -- | -- | -- | -- | -- | -- | -- |",
      ...rows,
      ...(notes.length ? ["", ...notes] : []),
    ].join("\n"),
    "Where the fix goes": where,
    Reproduce:
      "Trigger the real failure in a local stack and capture the event it sends (scripts/sentry-sink.mjs). Its type, title and culprit must match the Sentry event. A unit test that throws the same error is not a reproduction.",
    "Done when": [
      "- A test fails without the change and passes with it.",
      "- The reproduction above no longer produces the event, for every issue in the table, not only the most frequent.",
      "- The change removes the failure. If it only changes what is reported, the pull request says so in its title and is not called a fix.",
      "- If the cause is outside the app (provider outage, the user's network), the pull request says that and proposes how to stop counting it as an error.",
    ].join("\n"),
    Limits:
      "Read-only on Sentry. No production database, storage, logs or billing. Local stacks must not report to the real Sentry projects. Open a pull request; never push to main.",
  };
  return [`## ${result.family}`, ...TASK_HEADINGS.flatMap((heading) => ["", `### ${heading}`, "", sections[heading]])].join("\n");
}

export function renderReport(report) {
  const tasks = report.families.filter((result) => result.decision === "task");
  const skipped = report.families.filter((result) => result.decision === "skip");
  const lines = [
    `# Sentry triage, ${report.now.slice(0, 10)}`,
    "",
    `${tasks.length} tasks, ${skipped.length} groups left out. Current hosted release: \`${report.currentHostedRelease ?? "unknown"}\`.`,
    "",
    "| # | Failure | Issues | Still arriving | On current hosted release | Fix goes to |",
    "| -- | -- | -- | -- | -- | -- |",
    ...tasks.map(
      (result, index) =>
        `| ${index + 1} | ${result.family} | ${result.issues.map((issue) => issue.issue).join(", ")} | ${result.activeEvents} | ${result.hostedOnCurrentRelease} | ${result.route} |`,
    ),
    "",
    "## Left out",
    "",
    "| Failure | Issues | Events | Why |",
    "| -- | -- | -- | -- |",
    ...skipped.map(
      (result) =>
        `| ${result.family} | ${result.issues.map((issue) => issue.issue).join(", ")} | ${result.events} | ${result.reason} |`,
    ),
    "",
    "# Tasks",
    ...tasks.flatMap((result) => ["", renderTask(result, report)]),
    "",
  ];
  return lines.join("\n");
}

const FIELDS = ["issue", "project", "title", "culprit", "environment", "release", "count()", "min(timestamp)", "last_seen()"];

export async function fetchRows({ org, token, url = "https://sentry.io", period = "14d", fetchImpl = fetch }) {
  const rows = [];
  let cursor = "";
  // 20 pages of 100 is far more than the busiest fortnight on record; the cap
  // stops a pagination bug from looping forever.
  for (let page = 0; page < 20; page += 1) {
    const query = new URLSearchParams({ dataset: "errors", statsPeriod: period, sort: "-count()", per_page: "100" });
    for (const field of FIELDS) query.append("field", field);
    if (cursor) query.set("cursor", cursor);
    const response = await fetchImpl(`${url}/api/0/organizations/${org}/events/?${query}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) {
      throw new Error(`Sentry answered ${response.status} for the events query. Check SENTRY_ORG and that the token has the org:read scope.`);
    }
    const body = await response.json();
    for (const row of body.data ?? []) {
      rows.push({
        issue: row.issue,
        project: row.project,
        title: row.title,
        culprit: row.culprit ?? "",
        environment: row.environment,
        release: row.release,
        count: row["count()"],
        firstSeen: row["min(timestamp)"],
        lastSeen: row["last_seen()"],
      });
    }
    const next = /<[^>]*>;\s*rel="next";\s*results="true";\s*cursor="([^"]+)"/.exec(response.headers.get("link") ?? "");
    if (!next) return rows;
    cursor = next[1];
  }
  throw new Error("The events query did not finish in 20 pages. Shorten --period.");
}

function argument(argv, name) {
  const values = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === name) values.push(argv[index + 1]);
  }
  return values;
}

async function main(argv) {
  const [input] = argument(argv, "--input");
  const [now] = argument(argv, "--now");
  const [out] = argument(argv, "--out");
  const [period = "14d"] = argument(argv, "--period");
  const [hostedRelease] = argument(argv, "--hosted-release");
  const here = dirname(fileURLToPath(import.meta.url));
  const overrides = JSON.parse(readFileSync(join(here, "sentry-families.json"), "utf8"));
  const openPullRequests = argument(argv, "--open-prs").flatMap((file) => JSON.parse(readFileSync(file, "utf8")));

  let rows;
  let capturedAt = now;
  if (input) {
    const fixture = JSON.parse(readFileSync(input, "utf8"));
    rows = fixture.rows;
    capturedAt ??= fixture.capturedAt;
  } else {
    const token = process.env.SENTRY_AUTH_TOKEN;
    const org = process.env.SENTRY_ORG;
    if (!token || !org) {
      console.error("Set SENTRY_AUTH_TOKEN (read-only, org:read) and SENTRY_ORG, or pass --input <file>. See docs/factory.md.");
      return 2;
    }
    rows = await fetchRows({ org, token, url: process.env.SENTRY_URL || undefined, period });
  }

  const report = { app: DEFAULTS.app, ...triage(rows, { now: capturedAt, overrides, openPullRequests, hostedRelease }) };
  const markdown = renderReport(report);
  if (out) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "triage.json"), `${JSON.stringify(report, null, 2)}\n`);
    writeFileSync(join(out, "triage.md"), markdown);
    console.log(`Wrote ${join(out, "triage.md")} and triage.json`);
  } else {
    console.log(markdown);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
