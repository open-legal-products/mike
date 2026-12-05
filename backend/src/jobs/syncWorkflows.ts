import "../instrument";
import { AppError } from "../lib/appError";
import { createServerSupabase } from "../lib/supabase";
import {
  flushSentry,
  reportError,
  reportsToMikeAsCommunity,
  setOperation,
} from "../lib/observability/sentry";
import { WorkflowSourceError } from "../lib/workflowCatalogSource";
import {
  syncWorkflowCatalogOrKeepExisting,
  WorkflowAssetStorageRestrictedError,
} from "../lib/workflowCatalogSync";

/** What Sentry may know about a refusal by GitHub: fixed words, no values. */
function sourceTags(error: unknown, catalog: "kept" | "missing") {
  if (!(error instanceof WorkflowSourceError)) return {};
  return {
    workflow_source_auth: error.authenticated ? "token" : "anonymous",
    workflow_catalog: catalog,
  };
}

async function main() {
  setOperation("workflows.sync");
  const sync = await syncWorkflowCatalogOrKeepExisting(createServerSupabase());
  if (sync.outcome === "kept") {
    // Reported as a warning, not a failure: the install keeps working on the
    // catalog it has, and the next run of this job tries GitHub again.
    reportError(sync.error, {
      tags: { component: "workflow-sync", ...sourceTags(sync.error, "kept") },
      level: "warning",
    });
    console.warn(
      `Mike workflow sync skipped; keeping the ${sync.workflows} workflows already installed`,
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
    `Synced ${result.workflows} Mike workflows and ${result.assets} assets from ${result.sourceCommit}`,
  );
}

void main().catch(async (error) => {
  // The install's storage provider has restricted its account: the operator's
  // to fix, so it is said plainly. console.warn, since the console bridge
  // files every console.error. A community install reporting to the Mike
  // project sends nothing; the official deployment and an operator's own
  // Sentry project still get one warning per run.
  if (error instanceof WorkflowAssetStorageRestrictedError) {
    console.warn(error.message);
    if (!reportsToMikeAsCommunity()) {
      reportError(
        new AppError("workflows.sync_failed", "Mike workflow sync failed", {
          cause: error,
        }),
        { tags: { component: "workflow-sync" }, level: "warning" },
      );
      await flushSentry();
    }
    return process.exit(1);
  }
  // The sync's own failure (a git fetch, an upload, the replace RPC) is the
  // cause, so its code reaches Sentry as failure_code under one kind. The
  // reported object is also what gets logged, so the console bridge files
  // nothing twice.
  const failure = new AppError(
    "workflows.sync_failed",
    "Mike workflow sync failed",
    { cause: error },
  );
  reportError(failure, {
    tags: { component: "workflow-sync", ...sourceTags(error, "missing") },
    level: "fatal",
  });
  console.error("Mike workflow sync failed", failure);
  await flushSentry();
  process.exit(1);
});
