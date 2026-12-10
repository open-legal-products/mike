import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LABELS, extraPaths, riskOf, riskOfListing } from "./risk.mjs";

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

test("the repository's auth files are named, however the file is spelt", () => {
  const files = [
    "backend/src/lib/authSession.ts",
    "backend/src/lib/authHandoff.ts",
    "backend/src/lib/authRefresh.ts",
    "backend/src/lib/authUpstream.ts",
    "backend/src/middleware/auth.ts",
    "backend/src/lib/mcp/oauth.ts",
    "backend/src/lib/llm/vertexAuth.ts",
    "backend/src/lib/integrations/googleWorkspaceAuth.ts",
    "frontend/src/app/contexts/AuthContext.tsx",
    "frontend/src/app/lib/authApi.ts",
    "frontend/src/app/login/page.tsx",
    "frontend/src/app/reset-password/page.tsx",
    "frontend/src/app/components/shared/MfaLoginGate.tsx",
    "frontend/src/app/components/settings/PasswordSettingsSection.tsx",
    "word-addin/src/oauth-dialog/index.ts",
    "word-addin/src/taskpane/lib/sessionRefresh.ts",
    "backend/src/modules/user/user.mfa.ts",
    "frontend/src/app/verify-mfa/page.tsx",
    "frontend/src/app/components/popups/MfaVerificationPopup.tsx",
  ];
  for (const file of files) {
    const result = riskOf([file], []);
    assert.equal(result.label, LABELS.human, file);
    assert.match(result.reasons[0].why, /auth/, file);
  }
});

test("a renamed file is judged by its old path too", () => {
  const moved = "frontend/src/app/lib/helpers.ts\tbackend/src/lib/authSession.ts\n";
  const result = riskOfListing(moved, 1, []);
  assert.equal(result.label, LABELS.human);
  assert.equal(result.reasons[0].file, "backend/src/lib/authSession.ts");
  assert.equal(riskOfListing("frontend/src/app/lib/helpers.ts\tfrontend/src/app/lib/util.ts\n", 1, []).label, LABELS.low);
});

test("a list that is not the whole pull request is never called low risk", () => {
  const empty = riskOfListing("", 3, []);
  assert.equal(empty.label, LABELS.human);
  assert.match(empty.reasons[0].why, /incomplete/);
  assert.match(empty.reasons[0].file, /0 of 3/);
  assert.equal(riskOfListing("docs/a.md\n", 2, []).label, LABELS.human);
  assert.equal(riskOfListing("docs/a.md\ndocs/b.md\n", 2, []).label, LABELS.low);
  assert.equal(riskOfListing("docs/a.md\n", undefined, []).label, LABELS.low);
});

test("ordinary source, tests and docs are low risk", () => {
  const result = riskOf([
    "backend/src/modules/uploads/uploads.processing.ts",
    "backend/src/modules/uploads/__tests__/uploads.processing.test.ts",
    "backend/src/modules/uploads/uploads.sessions.ts",
    "packages/client/src/uploadSessionClient.ts",
    "packages/ui/styles/DesignTokensUI.css",
    "frontend/src/app/api/[...path]/upstreamFailure.ts",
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

// Moving a pull request onto another base changes which files it changes.
// GitHub reports that as `edited`, with the old base under `changes.base`;
// a title or description edit is `edited` too and changes nothing here.
test("the workflow labels again when a pull request's base branch changes", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/factory-risk.yml", import.meta.url), "utf8");
  const types = workflow.match(/^\s+types: \[([^\]]*)\]/m)[1].split(",").map((type) => type.trim());
  assert.deepEqual(types, ["opened", "synchronize", "reopened", "edited"]);
  assert.match(workflow, /github\.event\.action != 'edited' \|\| github\.event\.changes\.base\.ref\.from != ''/);
});

test("sign-in policy, API keys, connector credentials and Compose-mounted configuration need a person", () => {
  for (const file of [
    "backend/src/lib/ssoConfig.ts",
    "backend/src/lib/mcp/client.ts",
    "backend/src/modules/orgs/orgs.apiKeys.ts",
    "supabase/gateway.conf",
    "docker/db-init/roles.sql",
  ]) {
    assert.equal(riskOf([file]).label, LABELS.human, file);
  }
  assert.equal(riskOf(["frontend/src/app/lessons/page.tsx"]).label, LABELS.low);
});
