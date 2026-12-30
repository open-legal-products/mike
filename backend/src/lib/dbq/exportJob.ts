import type { Db } from "./types";
import { dbRefusalKind } from "../dbRefusal";

/** What a request may see of one export.build job. */
export interface ExportJobView {
    id: string;
    status: "pending" | "running" | "done" | "failed";
    result: Record<string, unknown> | null;
    /** The organization an audit-log export covers, when it covers one. */
    auditOrgId: string | null;
}

/**
 * One of `userId`'s export jobs, or null for a foreign or unknown id (so ids
 * are not probeable). Through public.get_export_job because db_jobs is closed
 * to signed-in users; for them the function also requires the caller to be
 * `userId` and, for an organization audit export, to administer it now.
 */
export async function getExportJob(
    db: Db,
    exportId: string,
    userId: string,
): Promise<ExportJobView | null> {
    const { data, error } = await db.rpc("get_export_job", {
        p_job_id: exportId,
        p_user_id: userId,
    });
    if (error) {
        // A malformed id is an unknown id, as it was for the table read.
        if (dbRefusalKind(error) === "invalid_id") return null;
        throw error;
    }
    const row = (Array.isArray(data) ? data[0] : data) as
        | {
              job_id: string;
              status: ExportJobView["status"];
              result: Record<string, unknown> | null;
              audit_org_id: string | null;
          }
        | null
        | undefined;
    if (!row) return null;
    return {
        id: row.job_id,
        status: row.status,
        result: row.result,
        auditOrgId: row.audit_org_id,
    };
}

/**
 * Every storage key a finished export.build job's result names: its one
 * artifact, or each part of an archive split into parts.
 */
export function exportArtifactPaths(result: unknown): string[] {
    if (!result || typeof result !== "object") return [];
    const { storage_path: storagePath, parts } = result as {
        storage_path?: unknown;
        parts?: unknown;
    };
    const paths = new Set<string>();
    if (typeof storagePath === "string" && storagePath) paths.add(storagePath);
    if (Array.isArray(parts)) {
        for (const part of parts) {
            const key = (part as { storage_path?: unknown } | null)?.storage_path;
            if (typeof key === "string" && key) paths.add(key);
        }
    }
    return [...paths];
}
