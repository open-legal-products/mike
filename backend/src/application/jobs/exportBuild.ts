// Queue transport adapter; authorization and artifact creation belong to the workflow.
import { exportArtifactPaths } from "../../lib/dbq/exportJob";
import { NonRetryableJobError } from "../../lib/dbq/runner";
import type { Db, DbJob } from "../../lib/dbq/types";
import { deleteFile } from "../../lib/storage";
import { buildExport } from "../exports/buildExport";

export async function handleExportBuild(db: Db, job: DbJob): Promise<Record<string, unknown>> {
    const result = await buildExport(db, { id: job.id, payload: job.payload });
    if (!(await exportCanceled(db, job.id))) return result;
    // The person deleted the data this export copies while it was built
    // (deleteExportArtifacts): its files go, and the job ends without them.
    for (const path of exportArtifactPaths(result)) await deleteFile(path);
    throw new NonRetryableJobError("[export.build] canceled: the exported data was deleted");
}

/** Whether a delete canceled this export while it was built, or removed it. */
async function exportCanceled(db: Db, jobId: string): Promise<boolean> {
    const { data, error } = await db
        .from("db_jobs")
        .select("payload")
        .eq("id", jobId)
        .maybeSingle();
    if (error) throw error;
    return !data || (data.payload as Record<string, unknown> | null)?.canceled === true;
}
