#!/usr/bin/env node
// Prints task N of a triage report (triage.json), or nothing when there are
// fewer than N tasks.
//
//   node scripts/factory/investigator-task.mjs triage/triage.json 1

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { renderTask } from "./sentry-triage.mjs";

export function task(report, index) {
  const tasks = report.families.filter((family) => family.decision === "task");
  const chosen = tasks[index - 1];
  return chosen ? `${renderTask(chosen, report)}\n` : "";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, index = "1"] = process.argv.slice(2);
  process.stdout.write(task(JSON.parse(readFileSync(file, "utf8")), Number.parseInt(index, 10)));
}
