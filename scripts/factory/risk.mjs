#!/usr/bin/env node
// Which changes a person must review, by the paths they touch.
//
//   gh api repos/OWNER/REPO/pulls/123/files --paginate \
//     -q '.[] | [.filename, .previous_filename // ""] | @tsv' > files.tsv
//   node scripts/factory/risk.mjs --expect 12 < files.tsv
//
// One changed file per line; a renamed file's old path follows a tab, and
// both paths are judged. --expect is the pull request's `changed_files`: a
// list of any other length is incomplete and is not called low risk.
//
// Prints `label=risk: needs-human` or `label=risk: low`, then the reasons.

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export const HUMAN_PATHS = [
  [/^\.github\//, "workflows and repository settings"],
  [/(^|\/)(package\.json|package-lock\.json|bun\.lock)$/, "dependencies"],
  [/^backend\/(migrations\/|schema\.sql$)/, "the database schema"],
  // Files Docker Compose mounts: the auth and REST gateway, and database role setup.
  [/^(supabase\/gateway\.conf$|docker\/db-init\/)/, "deployment configuration and secrets"],
  [/(^|\/)(\.env[^/]*|wrangler\.toml|vercel\.json|docker-compose[^/]*\.yml|Dockerfile[^/]*)$/, "deployment configuration and secrets"],
  // Anywhere in the path: authSession.ts, AuthContext.tsx, mcp/oauth.ts,
  // login/page.tsx. Not "author".
  [/auth(?!or)|login|password|billing|(^|\/)session/i, "auth and billing"],
  // Case matters here: "upstreamFailure" is not multi-factor auth.
  [/(^|[\/._-])mfa|Mfa|MFA/, "auth and billing"],
  [/(^|\/)(providerCredentials|secrets?)(\/|\.)/i, "stored credentials"],
  // The sign-in domain allowlist, organisation API keys, and the connector
  // client that encrypts stored credentials. Case matters: "lessons" is not SSO.
  [/(^|[\/._-])sso|Sso|SSO/, "auth and billing"],
  [/apiKeys?\.|(^|\/)mcp\/client\./i, "stored credentials"],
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

// The listing as the command above prints it. `expected` is how many files
// the pull request says it changes, when known.
export function riskOfListing(text, expected, extra = extraPaths()) {
  const lines = text.split("\n").filter(Boolean);
  const { label, reasons } = riskOf(lines.flatMap((line) => line.split("\t").filter(Boolean)), extra);
  if (expected === undefined || lines.length === expected) return { label, reasons };
  const incomplete = { file: `${lines.length} of ${expected} changed files listed`, why: "the list of changed files is incomplete" };
  return { label: LABELS.human, reasons: [incomplete, ...reasons] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const at = process.argv.indexOf("--expect");
  const given = process.argv[at + 1] ?? "";
  const expected = at >= 0 ? Number(given) : undefined;
  if (at >= 0 && !/^\d+$/.test(given)) {
    console.error("--expect takes the pull request's number of changed files.");
    process.exit(2);
  }
  const { label, reasons } = riskOfListing(readFileSync(0, "utf8"), expected);
  console.log(`label=${label}`);
  for (const { file, why } of reasons) console.log(`${file}: ${why}`);
}
