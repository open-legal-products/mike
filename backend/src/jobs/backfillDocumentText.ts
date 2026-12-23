import "../instrument";
import { verifyDatabase } from "../lib/db";
import { failBoot } from "../lib/processLifecycle";
import { createServerSupabase } from "../lib/supabase";
import { backfillDocumentText } from "../modules/documents/documents.service";
import { safeError } from "../lib/safeError";

async function main() {
  try {
    await verifyDatabase();
  } catch (error) {
    await failBoot(error, "database-role");
    return;
  }
  // One bounded batch per invocation. The regular maintenance sweep continues
  // automatically; --retry-failed explicitly requeues terminal extraction failures.
  const queued = await backfillDocumentText(createServerSupabase(), {
    limit: 500, retryFailed: process.argv.includes("--retry-failed"),
  });
  console.log(`Queued ${queued} document text extractions.`);
}

void main().catch((error) => { console.error("Document text backfill failed", safeError(error)); process.exitCode = 1; });
