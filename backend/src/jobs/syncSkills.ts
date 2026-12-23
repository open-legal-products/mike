import "../instrument";
import { AppError } from "../lib/appError";
import { verifyDatabase } from "../lib/db";
import { assertRoleSecrets } from "../lib/roleSecrets";
import { failBoot } from "../lib/processLifecycle";
import { createServerSupabase } from "../lib/supabase";
import {
  flushSentry,
  reportError,
  reportsToMikeAsCommunity,
  setOperation,
} from "../lib/observability/sentry";
import { SkillSourceError } from "../lib/skillCatalogSource";
import {
  syncSkillCatalogOrKeepExisting,
  SkillAssetStorageRestrictedError,
} from "../lib/skillCatalogSync";

/** What Sentry may know about a refusal by GitHub: fixed words, no values. */
function sourceTags(error: unknown, catalog: "kept" | "missing") {
  if (!(error instanceof SkillSourceError)) return {};
  return {
    skill_source_auth: error.authenticated ? "token" : "anonymous",
    skill_catalog: catalog,
  };
}

async function main() {
  setOperation("skills.sync");
  // Say which secret is missing before the first call that needs it fails
  // with a storage or database error instead.
  let stage = "role-secrets";
  try {
    assertRoleSecrets("skill-sync");
    stage = "database-role";
    await verifyDatabase();
  } catch (error) {
    await failBoot(error, stage);
    return;
  }
  const sync = await syncSkillCatalogOrKeepExisting(createServerSupabase());
  if (sync.outcome === "kept") {
    // Reported as a warning, not a failure: the install keeps working on the
    // catalog it has, and the next run of this job tries GitHub again.
    reportError(sync.error, {
      tags: { component: "skill-sync", ...sourceTags(sync.error, "kept") },
      level: "warning",
    });
    console.warn(
      `Mike skill sync skipped; keeping the ${sync.skills} skills already installed`,
      sync.error,
    );
    await flushSentry();
    // A caller that retries until GitHub answers (backend/scripts/vercel-start.sh)
    // asks to be told the catalog was not updated.
    if (process.argv.includes("--fail-if-kept")) process.exit(75);
    return;
  }
  const { result } = sync;
  console.log(
    `Synced ${result.skills} Mike skills and ${result.assets} assets from ${result.sourceCommit}`,
  );
}

void main().catch(async (error) => {
  // The install's storage provider has restricted its account: the operator's
  // to fix, so it is said plainly. console.warn, since the console bridge
  // files every console.error. A community install reporting to the Mike
  // project sends nothing; the official deployment and an operator's own
  // Sentry project still get one warning per run.
  if (error instanceof SkillAssetStorageRestrictedError) {
    console.warn(error.message);
    if (!reportsToMikeAsCommunity()) {
      reportError(
        new AppError("skills.sync_failed", "Mike skill sync failed", {
          cause: error,
        }),
        { tags: { component: "skill-sync" }, level: "warning" },
      );
    }
    await flushSentry();
    return process.exit(1);
  }
  // The sync's own failure (a git fetch, an upload, the replace RPC) is the
  // cause, so its code reaches Sentry as failure_code under one kind. The
  // reported object is also what gets logged, so the console bridge files
  // nothing twice.
  const failure = new AppError(
    "skills.sync_failed",
    "Mike skill sync failed",
    { cause: error },
  );
  reportError(failure, {
    tags: { component: "skill-sync", ...sourceTags(error, "missing") },
    level: "fatal",
  });
  console.error("Mike skill sync failed", failure);
  await flushSentry();
  process.exit(1);
});
