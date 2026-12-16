/**
 * Test doubles for public.enqueue_job, the only way the backend writes
 * db_jobs. Fakes that used to record `from("db_jobs").insert(row)` record the
 * same row shape from the RPC's arguments instead.
 */
export type EnqueuedJobRow = {
    kind: string;
    payload: Record<string, unknown>;
    dedupe_key: string | null;
    max_attempts?: number;
    run_at?: string;
};

/** The db_jobs row an enqueue_job call asks for, in the old insert's shape. */
export function enqueuedJobRow(args: unknown): EnqueuedJobRow {
    const a = (args ?? {}) as Record<string, unknown>;
    return {
        kind: a.p_kind as string,
        payload: a.p_payload as Record<string, unknown>,
        dedupe_key: (a.p_dedupe_key as string | null) ?? null,
        ...(a.p_max_attempts != null
            ? { max_attempts: a.p_max_attempts as number }
            : {}),
        ...(a.p_run_at ? { run_at: a.p_run_at as string } : {}),
    };
}

/** enqueue_job's answer for a newly queued job. */
export function enqueuedJobResult(id = "job-1", deduped = false) {
    return { data: [{ job_id: id, deduped }], error: null };
}

type JobRow = Record<string, unknown>;
type RpcResult = { data: unknown; error: { code?: string; message: string } | null };

const LIVE = new Set(["pending", "running"]);

/**
 * An in-memory model of the db_jobs functions request paths call, over a
 * fake's `tables.db_jobs`: enqueue_job (with the live-dedupe semantics of
 * db_jobs_dedupe_live_idx), live_db_job_keys, cancel_db_jobs and
 * pending_document_cleanup_job_ids. Answers null for any other function so a
 * fake can fall through to its own handling. Authorisation is not modelled:
 * the stack suite rlsJobs.supabase.test.ts proves that.
 */
export function dbJobsRpc(tables: Record<string, JobRow[]>) {
    return (name: string, args: unknown): RpcResult | null => {
        const a = (args ?? {}) as Record<string, unknown>;
        const jobs = (tables.db_jobs ??= []);
        if (name === "enqueue_job") {
            const row = enqueuedJobRow(args);
            if (row.dedupe_key) {
                const live = jobs.find(
                    (j) => j.dedupe_key === row.dedupe_key && LIVE.has(String(j.status)),
                );
                if (live) return { data: [{ job_id: live.id, deduped: true }], error: null };
            }
            const id = `job-${jobs.length + 1}`;
            jobs.push({
                id,
                status: "pending",
                max_attempts: 5,
                ...row,
            });
            return { data: [{ job_id: id, deduped: false }], error: null };
        }
        if (name === "live_db_job_keys") {
            const keys = (a.p_dedupe_keys as string[]) ?? [];
            const live = jobs
                .filter((j) => keys.includes(j.dedupe_key as string) && LIVE.has(String(j.status)))
                .map((j) => j.dedupe_key as string);
            return { data: [...new Set(live)], error: null };
        }
        if (name === "cancel_db_jobs") {
            const keys = (a.p_dedupe_keys as string[]) ?? [];
            let count = 0;
            for (let i = jobs.length - 1; i >= 0; i--) {
                const job = jobs[i];
                if (!keys.includes(job.dedupe_key as string)) continue;
                if (job.status === "pending") {
                    jobs.splice(i, 1);
                    count++;
                } else if (job.status === "running") {
                    job.payload = { ...(job.payload as JobRow), canceled: true };
                    count++;
                }
            }
            return { data: count, error: null };
        }
        if (name === "pending_document_cleanup_job_ids") {
            return {
                data: jobs
                    .filter((j) => j.kind === "document.cleanup" && j.status === "pending")
                    .slice(0, (a.p_limit as number) ?? 5)
                    .map((j) => j.id),
                error: null,
            };
        }
        return null;
    };
}
