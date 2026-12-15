#!/usr/bin/env node
// Is this pull request a fix, or a change to what gets reported?
//
// Giving an error a steadier fingerprint, more context or a better name is
// useful, but the failure still happens to the same users as often as before.
// Titled `fix`, such a change gets counted as the failure being dealt with:
// the issue is taken off the list, and it keeps arriving.
//
// A pull request titled `fix…` (any case) is refused when its title scope names
// reporting (`fix(sentry)`, `fix(observability)`, …), or when it names no
// scope and every source file it changes is reporting code. A bug can live
// in reporting code (an SDK hook that breaks a stream); such a fix passes by
// naming what it stops: `fix(chat): …`.
//
//   node scripts/factory/fix-scope.mjs --title "fix(sentry): …" --base origin/main
//
// See docs/factory.md. No dependencies: Node 22 only.

import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const REPORTING_SCOPE = /^(sentry|observability|reporting|telemetry|logging|logs)$/i;
// Code whose job is to describe failures, not to do the work that fails.
const REPORTING_FILE = /(^|\/)(observability\/|sentry[^/]*\.[cm]?[jt]sx?$|errorReporting\.[jt]sx?$|[^/]*[fF]ailureReport\.[jt]s$|backend\/src\/lib\/log\.[jt]s$|app\/monitoring\/route\.[jt]s$|[^/]*FrameAttribution\.[jt]sx?$|instrument(ation(-client)?)?\.[jt]s$)/;
const NOT_SOURCE = /\.(test|spec)\.([cm]?[jt]sx?|sh)$|(^|\/)(__tests__\/|docs\/|\.github\/|e2e\/)|(^|\/)(package\.json|package-lock\.json|bun\.lock)$|\.(md|txt|png|jpg|svg)$/;

export function fixScope({ title, files }) {
  // The workflow runs this for every title that starts with `fix` in any
  // case (`startsWith` in Actions ignores case), so the same titles count
  // here: `Fix(sentry): …` and `Fix logging` are fixes too.
  const match = /^fix(?:\(([^)]*)\))?/i.exec(title ?? "");
  if (!match) return { ok: true, outcome: "not-a-fix" };
  const scope = match[1] ?? "";
  const source = files.filter((file) => !NOT_SOURCE.test(file));
  const remedy = [
    "Retitle it `chore(observability): …` so the failure is not counted as fixed.",
    "If it stops a failure, name what it stops in the scope instead, for example `fix(uploads): …`, and say in the description which change does that.",
  ];
  if (scope.split(/[,/]/).some((part) => REPORTING_SCOPE.test(part.trim()))) {
    return {
      ok: false,
      outcome: "reporting-scope",
      message: [`The title says this fixes \`${scope}\`. A change to how a failure is reported does not fix the failure.`, ...remedy].join("\n"),
    };
  }
  if (!scope && source.length > 0 && source.every((file) => REPORTING_FILE.test(file))) {
    return {
      ok: false,
      outcome: "reporting-files",
      message: ["Every source file this changes is reporting code:", ...source.map((file) => `  ${file}`), "So it changes what is reported, not what happens.", ...remedy].join("\n"),
    };
  }
  return { ok: true, outcome: "fix" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const value = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const base = value("--base") ?? "origin/main";
  const diff = spawnSync("git", ["diff", "--name-only", `${base}...HEAD`], { encoding: "utf8" });
  if (diff.status !== 0) {
    console.error(diff.stderr.trim());
    process.exit(2);
  }
  const result = fixScope({ title: value("--title") ?? process.env.PR_TITLE ?? "", files: diff.stdout.split("\n").filter(Boolean) });
  if (result.message) console.log(result.message);
  process.exitCode = result.ok ? 0 : 1;
}
