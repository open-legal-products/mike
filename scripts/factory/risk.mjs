#!/usr/bin/env node
// Which changes a person must review, by the paths they touch.
//
//   gh api repos/OWNER/REPO/pulls/123/files --paginate -q '.[].filename' | node scripts/factory/risk.mjs
//
// Prints `label=risk: needs-human` or `label=risk: low`, then the reasons.

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export const HUMAN_PATHS = [
  [/^\.github\//, "workflows and repository settings"],
  [/(^|\/)(package\.json|package-lock\.json|bun\.lock)$/, "dependencies"],
  [/^backend\/(migrations\/|schema\.sql$)/, "the database schema"],
  [/(^|\/)(\.env[^/]*|wrangler\.toml|vercel\.json|docker-compose[^/]*\.yml|Dockerfile[^/]*)$/, "deployment configuration and secrets"],
  [/(^|\/)(auth|billing)(\/|\.)/i, "auth and billing"],
  [/(^|\/)(providerCredentials|secrets?)(\/|\.)/i, "stored credentials"],
  [/^scripts\/factory\//, "the factory itself"],
];

// A repository with paths of its own to protect (a deployment's private
// apps, say) lists them in scripts/factory/risk-extra.json:
//   [{ "pattern": "^admin/", "why": "the admin app" }]
export function extraPaths(file = fileURLToPath(new URL("./risk-extra.json", import.meta.url))) {
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, "utf8")).map(({ pattern, why }) => [new RegExp(pattern), why]);
}

export const LABELS = { human: "risk: needs-human", low: "risk: low" };

export function riskOf(files, extra = extraPaths()) {
  const rules = [...HUMAN_PATHS, ...extra];
  const reasons = files.flatMap((file) => {
    const rule = rules.find(([pattern]) => pattern.test(file));
    return rule ? [{ file, why: rule[1] }] : [];
  });
  return { label: reasons.length > 0 ? LABELS.human : LABELS.low, reasons };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = readFileSync(0, "utf8").split("\n").filter(Boolean);
  const { label, reasons } = riskOf(files);
  console.log(`label=${label}`);
  for (const { file, why } of reasons) console.log(`${file}: ${why}`);
}
