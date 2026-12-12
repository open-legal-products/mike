// The first two cases are pull requests from the fix run of 3 Dec 2026, with
// the files they changed. Both merged as fixes; both issues kept arriving.

import assert from "node:assert/strict";
import { test } from "node:test";
import { fixScope } from "./fix-scope.mjs";

test("a stable fingerprint for a failure is not a fix for it", () => {
  const result = fixScope({
    title: "fix(sentry): give browser API fetch failures a stable fingerprint",
    files: [
      "frontend/src/app/hooks/useFetchSingleDoc.ts",
      "frontend/src/app/lib/authApi.ts",
      "frontend/src/app/lib/authEvents.ts",
      "frontend/src/app/lib/browserRequest.ts",
      "frontend/src/app/lib/errorReporting.ts",
      "frontend/src/app/lib/errorReporting.test.ts",
      "frontend/src/app/lib/fetchWithReporting.ts",
      "frontend/src/app/lib/mikeApi.ts",
      "word-addin/src/taskpane/lib/errorReporting.ts",
    ],
  });
  assert.equal(result.outcome, "reporting-scope");
  assert.match(result.message, /chore\(observability\)/);
});

test("attributing an error to another script changes only what is reported", () => {
  const files = [
    "backend/src/lib/observability/sentryPrivacy.test.ts",
    "backend/src/lib/observability/sentryPrivacy.ts",
    "docs/observability.md",
    "frontend/src/app/lib/browserFrameAttribution.ts",
    "frontend/src/app/lib/errorReporting.sdkChain.test.ts",
    "frontend/src/app/lib/errorReporting.test.ts",
    "frontend/src/app/lib/errorReporting.ts",
    "frontend/src/wordAddin/errorReporting.test.tsx",
    "packages/client/src/sentryPrivacy.test.ts",
    "packages/client/src/sentryPrivacy.ts",
    "word-addin/src/taskpane/lib/errorReporting.ts",
  ];
  assert.equal(fixScope({ title: "fix(observability): attribute browser errors to the correct script origin", files }).outcome, "reporting-scope");
  // Without a scope the files decide.
  const result = fixScope({ title: "fix: attribute browser errors to the correct script origin", files });
  assert.equal(result.outcome, "reporting-files");
  assert.match(result.message, /browserFrameAttribution\.ts/);
});

test("a fix that also touches reporting code is a fix", () => {
  const result = fixScope({
    title: "fix(uploads): retry the job claim once when its connection drops",
    files: [
      "backend/src/lib/observability/networkFailureFacts.ts",
      "backend/src/lib/observability/sentryPrivacy.ts",
      "backend/src/lib/supabase.ts",
      "backend/src/modules/uploads/uploads.processing.ts",
      "backend/src/modules/uploads/__tests__/uploads.processing.test.ts",
    ],
  });
  assert.equal(result.ok, true);
});

test("a bug that lives in reporting code is fixed by naming what it stops", () => {
  const files = ["backend/src/lib/observability/sentry.ts"];
  assert.equal(fixScope({ title: "fix: stop Sentry's AI integration from locking OpenAI model streams", files }).outcome, "reporting-files");
  assert.equal(fixScope({ title: "fix(chat): stop Sentry's AI integration from locking OpenAI model streams", files }).ok, true);
});

test("a reporting change that is not called a fix passes", () => {
  assert.equal(fixScope({ title: "chore(observability): stable fingerprint for fetch failures", files: ["frontend/src/app/lib/errorReporting.ts"] }).outcome, "not-a-fix");
  assert.equal(fixScope({ title: "feat(observability): tag events with the build", files: ["backend/src/lib/observability/sentry.ts"] }).ok, true);
});

test("a fix with only tests or docs has no source to judge", () => {
  assert.equal(fixScope({ title: "fix: correct the upload guide", files: ["docs/deployment.md"] }).ok, true);
});

test("every title the workflow treats as a fix is judged as one", () => {
  const files = ["frontend/src/app/lib/errorReporting.ts"];
  assert.equal(fixScope({ title: "Fix(sentry): stable fingerprint for fetch failures", files }).outcome, "reporting-scope");
  assert.equal(fixScope({ title: "FIX(observability)!: attribute errors", files }).outcome, "reporting-scope");
  assert.equal(fixScope({ title: "Fix logging of fetch failures", files }).outcome, "reporting-files");
  assert.equal(fixScope({ title: "fix sentry fingerprints", files }).outcome, "reporting-files");
});

test("modules that only report failures count as reporting code", () => {
  assert.equal(fixScope({ title: "fix: add error context", files: ["backend/src/lib/llm/providerFailureReport.ts"] }).outcome, "reporting-files");
  assert.equal(fixScope({ title: "fix: add error context", files: ["backend/src/lib/webSearch/failureReport.ts"] }).outcome, "reporting-files");
  assert.equal(fixScope({ title: "fix: add error context", files: ["backend/src/instrument.ts"] }).outcome, "reporting-files");
  assert.equal(fixScope({ title: "fix: limit provider error logs", files: ["backend/src/lib/log.ts", "backend/src/lib/log.test.ts"] }).outcome, "reporting-files");
  assert.equal(fixScope({ title: "fix: add error context", files: ["scripts/sentry-sink.mjs", "scripts/sink.test.sh"] }).outcome, "reporting-files");
  assert.equal(fixScope({ title: "fix: add error context", files: ["frontend/src/app/monitoring/route.ts"] }).outcome, "reporting-files");
});

test("a dependency bump beside reporting code does not make it a fix", () => {
  const files = ["frontend/src/app/lib/errorReporting.ts", "frontend/package.json", "frontend/package-lock.json"];
  assert.equal(fixScope({ title: "fix: add error context", files }).outcome, "reporting-files");
});
