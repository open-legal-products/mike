import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LABELS, extraPaths, riskOf } from "./risk.mjs";

test("changes a person must review are named with the reason", () => {
  const cases = {
    ".github/workflows/ci.yml": /workflows/,
    "backend/package-lock.json": /dependencies/,
    "backend/migrations/20261208_01_add_column.sql": /schema/,
    "backend/schema.sql": /schema/,
    "docker-compose.yml": /deployment/,
    "backend/.env.example": /deployment/,
    "backend/src/modules/auth/auth.routes.ts": /auth/,
    "frontend/src/app/lib/auth.session.ts": /auth/,
    "backend/src/lib/providerCredentials/store.ts": /credentials/,
    "scripts/factory/risk.mjs": /factory/,
  };
  for (const [file, why] of Object.entries(cases)) {
    const result = riskOf(["backend/src/modules/uploads/uploads.processing.ts", file]);
    assert.equal(result.label, LABELS.human, file);
    assert.match(result.reasons[0].why, why, file);
  }
});

test("ordinary source, tests and docs are low risk", () => {
  const result = riskOf([
    "backend/src/modules/uploads/uploads.processing.ts",
    "backend/src/modules/uploads/__tests__/uploads.processing.test.ts",
    "frontend/src/app/components/assistant/AuthorBadge.tsx",
    "docs/factory.md",
  ]);
  assert.equal(result.label, LABELS.low);
  assert.deepEqual(result.reasons, []);
});

test("a repository can add paths of its own", () => {
  const dir = mkdtempSync(join(tmpdir(), "risk-extra-"));
  try {
    const file = join(dir, "risk-extra.json");
    assert.deepEqual(extraPaths(file), []);
    writeFileSync(file, JSON.stringify([{ pattern: "^admin/", why: "the admin app" }]));
    const result = riskOf(["admin/src/page.tsx"], extraPaths(file));
    assert.equal(result.label, LABELS.human);
    assert.equal(result.reasons[0].why, "the admin app");
    assert.equal(riskOf(["admin/src/page.tsx"], []).label, LABELS.low);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
