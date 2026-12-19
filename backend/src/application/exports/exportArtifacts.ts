// The stored files of finished exports, and deleting them with the data
// they copy.
//
// An export artifact is a copy of the data it exported, kept for 24 hours
// so the person can download it (lib/dbq/runner.ts expires it). When the
// person deletes that data in Settings > Privacy & Data, the copies go too:
// a delete that left a full export behind would not have deleted the data.
import { exportArtifactPaths } from "../../lib/dbq/exportJob";
import { enqueueDbJob } from "../../lib/dbq/enqueue";
import { dbJobsEnabled } from "../../lib/dbq/runner";
import { requestsActAsUser } from "../../lib/requestAccessMode";
import { deleteFile } from "../../lib/storage";
import { selectAllByKey } from "../../lib/batchedQuery";
import { chunkArray } from "../../lib/arrays";
import type { Db } from "../../lib/supabase";
import { isWorkspaceExportType, type ExportType } from "./exportContracts";

/**
 * The exports each Settings delete takes with it: those that copy what it
 * deletes. The account export and "Export everything" copy every feature.
 * null is every export ("Delete all data").
 */
export const EXPORTS_DELETED_WITH: Record<
    "chats" | "projects" | "library" | "tabular-reviews" | "playbooks" | "skills" | "memory" | "data",
    ExportType[] | null
> = {
    chats: ["chats", "tabular-reviews", "account", "everything-zip"],
    projects: ["projects", "account", "everything-zip", "documents-zip", "memory-zip"],
    library: ["library", "account", "everything-zip", "documents-zip"],
    "tabular-reviews": ["tabular-reviews", "chats", "account", "everything-zip"],
    playbooks: ["playbooks", "account", "everything-zip"],
    skills: ["skills", "account", "everything-zip"],
    memory: ["memory-zip", "account", "everything-zip"],
    data: null,
};

type ExportJobRow = {
    id: string;
    status: string;
    payload: Record<string, unknown> | null;
    result: unknown;
};

/**
 * Whether an export copies the workspace being cleared: a Settings export
 * of that workspace, an audit log export of it, or a documents ZIP, which
 * has no workspace of its own and is taken with any.
 * public.delete_own_exports applies the same rule.
 */
export function exportInWorkspace(payload: Record<string, unknown>, orgId: string | null): boolean {
    const type = payload.type as ExportType;
    if (type === "documents-zip") return true;
    const exportOrg =
        type === "audit-csv"
            ? (payload.query as { orgId?: unknown } | undefined)?.orgId
            : payload.orgId;
    if (type !== "audit-csv" && !isWorkspaceExportType(type)) return false;
    return (typeof exportOrg === "string" && exportOrg ? exportOrg : null) === orgId;
}

/**
 * Delete the person's exports of one workspace that copy `types` (null: all
 * of them), files and records. A finished one goes with its files; one
 * waiting for a worker goes before it starts; one being built is canceled,
 * and its build removes its files when it ends (jobs/exportBuild.ts). So
 * nothing is kept: `kept` stays in the answer for callers that report it.
 */
export async function deleteExportArtifacts(
    db: Db,
    userId: string,
    orgId: string | null,
    types: readonly ExportType[] | null,
): Promise<{ deleted: number; kept: number }> {
    if (requestsActAsUser()) {
        // db_jobs is closed to signed-in users; the function applies the
        // same rule and queues the files' cleanup with the row delete.
        const { data, error } = await db.rpc("delete_own_exports", {
            p_actor_id: userId,
            p_org_id: orgId,
            p_types: types,
        });
        if (error) throw error;
        const outcome = (data ?? {}) as { deleted?: unknown; kept?: unknown };
        return {
            deleted: typeof outcome.deleted === "number" ? outcome.deleted : 0,
            kept: typeof outcome.kept === "number" ? outcome.kept : 0,
        };
    }

    const rows = await selectAllByKey<ExportJobRow>("export artifacts", () =>
        db
            .from("db_jobs")
            .select("id, status, payload, result")
            .eq("kind", "export.build")
            .eq("payload->>userId", userId),
    );
    const matching = rows.filter(
        (row) =>
            !!row.payload &&
            exportInWorkspace(row.payload, orgId) &&
            (types === null || types.includes(row.payload.type as ExportType)),
    );
    if (matching.length === 0) return { deleted: 0, kept: 0 };

    const running = matching.filter((row) => row.status === "running");
    for (const row of running) {
        // Only while it still runs: one that finished meanwhile is deleted
        // with its files by the next delete, or expires within a day.
        const { error } = await db
            .from("db_jobs")
            .update({ payload: { ...row.payload, canceled: true } })
            .eq("id", row.id)
            .eq("status", "running");
        if (error) throw error;
    }

    const removable = matching.filter((row) => row.status !== "running");
    const paths = removable.flatMap((row) => exportArtifactPaths(row.result));
    if (paths.length > 0) {
        if (dbJobsEnabled()) {
            // Durable: the storage worker retries until the files are gone,
            // as for every other delete (and through no storage broker).
            await enqueueDbJob(db, {
                kind: "storage.cleanup",
                payload: { keys: paths },
                maxAttempts: 8,
            });
        } else {
            // A failed file delete throws before the rows go, so a retry
            // still finds them.
            for (const path of paths) await deleteFile(path);
        }
    }
    for (const batch of chunkArray(removable.map((row) => row.id), 50)) {
        const { error } = await db
            .from("db_jobs")
            .delete()
            .in("id", batch)
            .in("status", ["pending", "done", "failed"]);
        if (error) throw error;
    }
    return { deleted: matching.length, kept: 0 };
}
