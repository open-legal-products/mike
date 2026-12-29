// Account-deletion queue adapter. Recheck blockers and erase the auth identity last.
import { deleteUserAccountData, listOrgsBlockingAccountDeletion, } from "../accounts/dataCleanup";
import { NonRetryableJobError } from "../../lib/dbq/runner";
import { mapWithConcurrency } from "../../lib/concurrency";
import { deleteFile } from "../../lib/storage";
import { createAdminAuth } from "../../lib/auth/admin";
import type { AdminAuth } from "../../lib/auth/types";
import { exportArtifactPaths } from "../../lib/dbq/exportJob";
import { DbJobDeferredError, type Db, type DbJob } from "../../lib/dbq/types";
/** How long the deletion waits before looking again whether an export ended. */
const RUNNING_EXPORT_RECHECK_MS = 10_000;

/**
 * End the user's unfinished exports before anything is erased. One still
 * building would store its copy of their data after the purge below had
 * removed the only record of it, so that copy would never be deleted. A build
 * told to cancel removes its files (exportBuild.ts); this job runs again once
 * it has. New ones are refused at sign-in (middleware/auth.ts).
 */
async function endUnfinishedExports(db: Db, userId: string): Promise<void> {
    const { error: pendingError } = await db
        .from("db_jobs")
        .delete()
        .eq("kind", "export.build")
        .eq("status", "pending")
        .eq("payload->>userId", userId);
    if (pendingError) {
        throw new Error(`Failed to end queued exports: ${pendingError.message}`);
    }
    const { data, error } = await db
        .from("db_jobs")
        .select("id, payload")
        .eq("kind", "export.build")
        // Pending too: a build that failed since the delete above waits to
        // run again, and has to be gone before anything is erased.
        .in("status", ["pending", "running"])
        .eq("payload->>userId", userId);
    if (error) throw new Error(`Failed to load unfinished exports: ${error.message}`);
    const unfinished = (data ?? []) as Pick<DbJob, "id" | "payload">[];
    if (unfinished.length === 0) return;
    for (const row of unfinished) {
        const { error: cancelError } = await db
            .from("db_jobs")
            .update({ payload: { ...row.payload, canceled: true } })
            .eq("id", row.id)
            .in("status", ["pending", "running"]);
        if (cancelError) {
            throw new Error(`Failed to cancel an export: ${cancelError.message}`);
        }
    }
    throw new DbJobDeferredError(
        new Date(Date.now() + RUNNING_EXPORT_RECHECK_MS).toISOString(),
        "account_export_running",
    );
}

export async function handleAccountDelete(
    db: Db,
    job: DbJob,
    auth: AdminAuth = createAdminAuth(),
): Promise<void> {
    const userId = job.payload.userId as string | undefined;
    if (!userId) return;
    let userEmail = (job.payload.userEmail as string | undefined) ?? null;

    // Anything that can write to the queue can write this row, and what follows
    // is done with more than the queue's own rights. Where the two are apart
    // the account's request is on record elsewhere; without one nothing is
    // touched. It stays on record, so a retry finds it as the first attempt did.
    // The address is asked for as well, not read here: shares go by it, and a
    // retry can come after the account, when somebody else may have it.
    if (auth.deletionRequests) {
        const request = await auth.deletionRequests.verify({ userId, jobId: job.id });
        if (!request) {
            throw new NonRetryableJobError(
                "This job is not a deletion the account asked for",
            );
        }
        userEmail = request.email;
    }

    // REFUSAL BEFORE DESTRUCTION. The route already answered 409 for an
    // account that is the sole owner of an organization with members or
    // content, but the org can change between the request and this job, and
    // this handler is also reachable by requeueing an old row. Ask first,
    // while nothing has been touched.
    //
    // Non-retryable on purpose: an organization does not acquire a second
    // owner because we asked twenty more times over the next few hours. The
    // row lands in `failed` with the reason legible on the first attempt.
    const blockers = await listOrgsBlockingAccountDeletion(db, userId);
    if (blockers.length > 0) {
        throw new NonRetryableJobError(
            `Account is the only owner of ${blockers.length} organization(s) that still hold members or content: ${blockers
                .map((b) => `${b.org_id} (${b.reason})`)
                .join(", ")}`,
        );
    }

    await endUnfinishedExports(db, userId);

    // The whole cascade is deletes — idempotent by nature, so a crash midway
    // simply re-runs. The user's sessions were revoked by the route, so no new
    // data can appear underneath us.
    await deleteUserAccountData(db, userId, userEmail);

    // Erase the user's leftovers in the queue itself: export artifacts hold a
    // full copy of their data, and queued audit payloads hold titles/prompts.
    //
    // FILE BEFORE POINTER, and loudly. result.storage_path on these rows is
    // the only record of where the artifacts live, and the row purge below
    // destroys it. A swallowed storage failure here would let the purge
    // proceed and orphan a full copy of the user's data with nothing left
    // anywhere to retry the delete — so lookup and delete failures throw
    // instead: the job stays retryable (the route enqueues it with
    // maxAttempts 20) and the rows survive until their files are actually
    // gone. deleteUserAccountData already purged the exports/<userId>/
    // prefix with the same throwing semantics; this per-row pass covers
    // listings a storage backend serves stale.
    const { data: exportJobs, error: exportJobsError } = await db
        .from("db_jobs")
        .select("id, result")
        .eq("kind", "export.build")
        .filter("payload->>userId", "eq", userId);
    if (exportJobsError) {
        throw new Error(
            `Failed to load export jobs: ${exportJobsError.message}`,
        );
    }
    const exportRows = (exportJobs ?? []) as Pick<DbJob, "id" | "result">[];
    let artifactFailures = 0;
    await mapWithConcurrency(exportRows, 8, async (row) => {
        for (const path of exportArtifactPaths(row.result)) {
            try {
                await deleteFile(path);
            } catch {
                artifactFailures += 1;
            }
        }
    });
    if (artifactFailures > 0) {
        throw new Error(
            `${artifactFailures}/${exportRows.length} export artifact deletes failed`,
        );
    }
    const { data: actorMemoryJobs, error: actorMemoryJobsError } = await db
        .from("db_jobs")
        .select("payload")
        .eq("kind", "memory.consolidate")
        .filter("payload->>actorUserId", "eq", userId);
    if (actorMemoryJobsError) {
        throw new Error("Failed to load account memory jobs");
    }
    const purges = [
        await db
            .from("db_jobs")
            .delete()
            .filter("payload->>userId", "eq", userId)
            .neq("id", job.id),
        await db
            .from("db_jobs")
            .delete()
            .filter("payload->base->>userId", "eq", userId)
            .neq("id", job.id),
        // Memory consolidation payloads intentionally use actorUserId: in a
        // shared project chat the actor is the owner of the app-memory pass.
        // storage.cleanup rows have no actorUserId and must survive erasure so
        // their already-durable object deletion can still complete.
        await db
            .from("db_jobs")
            .delete()
            .eq("kind", "memory.consolidate")
            .filter("payload->>actorUserId", "eq", userId)
            .neq("id", job.id),
    ];
    for (const purge of purges) {
        if (purge.error) {
            throw new Error(
                `Failed to purge queue rows: ${purge.error.message}`,
            );
        }
    }

    // Deleting this actor's queued app pass also removes any project pass it
    // carried. Recompute surviving organization-project status after those
    // rows are gone so their UI cannot remain permanently "scheduled".
    const projectEpochs = new Map<string, number>();
    for (const row of (actorMemoryJobs ?? []) as Array<{
        payload?: Record<string, unknown>;
    }>) {
        const projectId = row.payload?.projectId;
        const epoch = Number(row.payload?.projectEpoch);
        if (
            typeof projectId === "string" &&
            projectId &&
            Number.isSafeInteger(epoch) &&
            epoch >= 0
        ) {
            projectEpochs.set(projectId, epoch);
        }
    }
    for (const [projectId, epoch] of projectEpochs) {
        const { data: file, error: fileError } = await db
            .from("memory_files")
            .select("id")
            .eq("scope", "project")
            .eq("project_id", projectId)
            .eq("epoch", epoch)
            .maybeSingle();
        if (fileError) throw new Error("Failed to refresh project memory status");
        if (!file?.id) continue;
        const { error: refreshError } = await db.rpc(
            "refresh_memory_file_status",
            {
                p_memory_file_id: file.id,
                p_expected_epoch: epoch,
                p_current_job_id: job.id,
                p_requested_status: "idle",
                p_error_code: null,
            },
        );
        if (refreshError) {
            throw new Error("Failed to refresh project memory status");
        }
    }

    // The auth user goes LAST, and only once every row above is gone.
    //
    // The data cascade removes personal content and detaches retained
    // organization content first. Version triggers preserve cleanup intent;
    // only after that work succeeds do we remove the authentication identity.
    const { error } = await auth.deleteUser(userId);
    // "not found" is success: a previous attempt got this far before dying.
    if (error && !/not\s*found/i.test(error.message))
        throw new Error(`Failed to delete auth user: ${error.message}`);
}
