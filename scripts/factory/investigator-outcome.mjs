#!/usr/bin/env node
// Decides what the workflow may publish from an investigation. The agent's
// instructions forbid touching certain paths; this is what holds if it does
// anyway. Prints `kind=fix` or `kind=diagnosis` for the workflow, or exits 1.
//
//   node scripts/factory/investigator-outcome.mjs   (in the investigated checkout)

import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { fixScope } from "./fix-scope.mjs";

// A person makes these changes, not the investigator.
const FORBIDDEN = [
  [/^\.github\//, "workflows and repository settings"],
  [/(^|\/)(package\.json|package-lock\.json|bun\.lock)$/, "dependencies"],
  [/^backend\/(migrations\/|schema\.sql$)/, "the database schema"],
  [/(^|\/)(\.env[^/]*|wrangler\.toml|vercel\.json|docker-compose[^/]*\.yml|Dockerfile[^/]*)$/, "deployment configuration and secrets"],
  [/(^|\/)(auth|billing)(\/|\.)/i, "auth and billing"],
  [/^scripts\/factory\//, "the factory itself"],
];

export function judge({ outcome, files }) {
  if (!outcome || !["fix", "diagnosis"].includes(outcome.kind) || !outcome.title?.trim() || !outcome.body?.trim()) {
    return { ok: false, message: "No usable .factory/outcome.json: it needs kind (fix or diagnosis), title and body." };
  }
  if (outcome.kind === "diagnosis") return { ok: true, kind: "diagnosis", outcome };

  const refused = files.flatMap((file) => {
    const rule = FORBIDDEN.find(([pattern]) => pattern.test(file));
    return rule ? [`${file} (${rule[1]})`] : [];
  });
  const hasTest = files.some((file) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file));
  const scope = fixScope({ title: outcome.title, files });
  const reasons = [
    ...(files.length === 0 ? ["It changed no file."] : []),
    ...(refused.length ? [`It changed files a person must change:\n${refused.map((file) => `- \`${file}\``).join("\n")}`] : []),
    ...(files.length > 0 && !hasTest ? ["It added no test."] : []),
    ...(!scope.ok ? [scope.message] : []),
    ...(scope.outcome === "not-a-fix" ? ["Its title does not start with `fix`."] : []),
  ];
  if (reasons.length === 0) return { ok: true, kind: "fix", outcome };
  // The investigation is still worth reading; it is published as a diagnosis
  // and the change stays in the run's artifact.
  return {
    ok: true,
    kind: "diagnosis",
    outcome: {
      kind: "diagnosis",
      title: outcome.title.replace(/^fix(\([^)]*\))?!?:\s*/, "Proposed, not opened as a pull request: "),
      body: `The investigator proposed a fix that was not opened as a pull request:\n\n${reasons.join("\n\n")}\n\nThe change is in the run's \`factory-investigation\` artifact (\`change.patch\`).\n\n---\n\n${outcome.body}`,
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let outcome = null;
  try {
    outcome = JSON.parse(readFileSync(".factory/outcome.json", "utf8"));
  } catch {
    // judged below
  }
  const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all", "--", ".", ":!.factory"], { encoding: "utf8" });
  const files = status.stdout.split("\n").filter(Boolean).map((line) => line.slice(3).split(" -> ").pop());
  const result = judge({ outcome, files });
  if (!result.ok) {
    console.error(result.message);
    process.exit(1);
  }
  writeFileSync(".factory/outcome.json", `${JSON.stringify(result.outcome, null, 2)}\n`);
  console.log(`kind=${result.kind}`);
}
