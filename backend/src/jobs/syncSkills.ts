import "../instrument";
import { AppError } from "../lib/appError";
import { createServerSupabase } from "../lib/supabase";
import {
  flushSentry,
  reportError,
  setOperation,
} from "../lib/observability/sentry";
import { syncSkillCatalog } from "../lib/skillCatalogSync";

async function main() {
  setOperation("skills.sync");
  const result = await syncSkillCatalog(createServerSupabase());
  console.log(
    `Synced ${result.skills} Mike skills and ${result.assets} assets from ${result.sourceCommit}`,
  );
}

void main().catch(async (error) => {
  // The sync's own failure (a git fetch, an upload, the replace RPC) is the
  // cause, so its code reaches Sentry as failure_code under one kind. The
  // reported object is also what gets logged, so the console bridge files
  // nothing twice.
  const failure = new AppError(
    "skills.sync_failed",
    "Mike skill sync failed",
    { cause: error },
  );
  reportError(failure, { tags: { component: "skill-sync" }, level: "fatal" });
  console.error("Mike skill sync failed", failure);
  await flushSentry();
  process.exit(1);
});
