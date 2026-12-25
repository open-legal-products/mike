// Scheduled runs: a prompt the assistant answers on a cron schedule, in a
// new chat each time, as the person who made the schedule.
import { failure, ok, type ServiceResult } from "../../lib/serviceResult";
import type { Db } from "../../lib/supabase";
import { workspaceFilter } from "../../lib/connectorOwner";
import { AppError } from "../../lib/appError";
import { log } from "../../lib/log";
import { normalizeTimeZone } from "../../lib/userTime";
import { reportError } from "../../lib/observability/sentry";
import { checkSchedule } from "./runs.cron";
import {
    ACTIVE_RUN_STATUSES,
    checkRunProject,
    isLimitError,
    runOwnerEmail,
    startAgentRun,
    UUID_PATTERN,
    type AgentRunRow,
    type RunOwner,
} from "./runs.store";

export type ScheduleRow = {
    id: string;
    user_id: string;
    org_id: string | null;
    project_id: string | null;
    name: string;
    prompt: string;
    cron: string;
    time_zone: string;
    model: string | null;
    enabled: boolean;
    next_run_at: string | null;
    last_run_at: string | null;
    last_skipped_at: string | null;
    created_at: string;
    updated_at: string;
};

export type ScheduleInput = {
    name?: unknown;
    prompt?: unknown;
    cron?: unknown;
    time_zone?: unknown;
    model?: unknown;
    project_id?: unknown;
    enabled?: unknown;
};

type ScheduleFields = {
    name: string;
    prompt: string;
    cron: string;
    time_zone: string;
    model: string | null;
    project_id: string | null;
    enabled: boolean;
};


function text(value: unknown, field: string, max: number): string | { error: string } {
    if (typeof value !== "string" || !value.trim()) return { error: `${field} is required.` };
    if (value.trim().length > max) return { error: `${field} is too long.` };
    return value.trim();
}

/** Validate a whole schedule, `current` filling what a patch leaves out. */
function scheduleFields(input: ScheduleInput, current?: ScheduleRow): ScheduleFields | { error: string } {
    const name = input.name === undefined && current ? current.name : text(input.name, "Name", 100);
    if (typeof name !== "string") return name;
    const prompt = input.prompt === undefined && current ? current.prompt : text(input.prompt, "Prompt", 20000);
    if (typeof prompt !== "string") return prompt;
    const cron = input.cron === undefined && current ? current.cron : text(input.cron, "Schedule", 120);
    if (typeof cron !== "string") return cron;
    const timeZone =
        input.time_zone === undefined && current ? current.time_zone : text(input.time_zone, "Time zone", 64);
    if (typeof timeZone !== "string") return timeZone;
    let model = current?.model ?? null;
    if (input.model !== undefined) {
        if (input.model !== null && (typeof input.model !== "string" || input.model.length > 200))
            return { error: "Model is not valid." };
        model = input.model ? (input.model as string) : null;
    }
    let projectId = current?.project_id ?? null;
    if (input.project_id !== undefined) {
        if (input.project_id !== null && (typeof input.project_id !== "string" || !UUID_PATTERN.test(input.project_id)))
            return { error: "Project is not valid." };
        projectId = (input.project_id as string | null) ?? null;
    }
    let enabled = current?.enabled ?? true;
    if (input.enabled !== undefined) {
        if (typeof input.enabled !== "boolean") return { error: "Enabled must be true or false." };
        enabled = input.enabled;
    }
    return {
        name,
        prompt,
        cron: cron.replace(/\s+/g, " "),
        // Stored in its canonical spelling ("europe/berlin" → "Europe/Berlin");
        // an unknown zone is kept for checkSchedule to refuse.
        time_zone: normalizeTimeZone(timeZone) ?? timeZone,
        model,
        project_id: projectId,
        enabled,
    };
}

export async function listSchedules(db: Db, owner: RunOwner): Promise<ServiceResult<ScheduleRow[]>> {
    const { data, error } = await db
        .from("agent_run_schedules")
        .select("*")
        .eq("user_id", owner.userId)
        .filter(...workspaceFilter(owner))
        .order("created_at", { ascending: true });
    if (error) return { ok: false, kind: "error", error };
    return ok((data ?? []) as ScheduleRow[]);
}

async function ownSchedule(db: Db, owner: RunOwner, id: string): Promise<ServiceResult<ScheduleRow>> {
    if (!UUID_PATTERN.test(id)) return failure("not_found", "Schedule not found");
    const { data, error } = await db
        .from("agent_run_schedules")
        .select("*")
        .eq("id", id)
        .eq("user_id", owner.userId)
        .filter(...workspaceFilter(owner))
        .maybeSingle();
    if (error) return { ok: false, kind: "error", error };
    if (!data) return failure("not_found", "Schedule not found");
    return ok(data as ScheduleRow);
}

/** At most this many schedules per person and workspace. */
export const MAX_SCHEDULES_PER_WORKSPACE = 20;

export async function createSchedule(
    db: Db,
    owner: RunOwner & { userEmail: string | undefined },
    input: ScheduleInput,
): Promise<ServiceResult<ScheduleRow>> {
    const fields = scheduleFields(input);
    if ("error" in fields) return failure("validation", fields.error);
    const check = checkSchedule(fields.cron, fields.time_zone);
    if (!check.ok) return failure("validation", check.detail, "invalid_schedule");
    const project = await checkRunProject(db, owner, fields.project_id);
    if (!project.ok) return project;
    const existing = await listSchedules(db, owner);
    if (!existing.ok) return existing;
    if (existing.data.length >= MAX_SCHEDULES_PER_WORKSPACE)
        return failure("conflict", `A workspace can have at most ${MAX_SCHEDULES_PER_WORKSPACE} schedules.`, "schedule_limit_reached");
    const { data, error } = await db
        .from("agent_run_schedules")
        .insert({
            user_id: owner.userId,
            org_id: owner.orgId,
            ...fields,
            next_run_at: fields.enabled ? check.next.toISOString() : null,
        })
        .select("*")
        .single();
    if (error) {
        // Another creation that ran at the same time took the last place.
        if (isLimitError(error, "schedule_limit_reached"))
            return failure("conflict", `A workspace can have at most ${MAX_SCHEDULES_PER_WORKSPACE} schedules.`, "schedule_limit_reached");
        return { ok: false, kind: "error", error };
    }
    return ok(data as ScheduleRow);
}

export async function updateSchedule(
    db: Db,
    owner: RunOwner & { userEmail: string | undefined },
    id: string,
    input: ScheduleInput,
): Promise<ServiceResult<ScheduleRow>> {
    const current = await ownSchedule(db, owner, id);
    if (!current.ok) return current;
    const fields = scheduleFields(input, current.data);
    if ("error" in fields) return failure("validation", fields.error);
    const check = checkSchedule(fields.cron, fields.time_zone);
    if (!check.ok) return failure("validation", check.detail, "invalid_schedule");
    if (fields.project_id !== current.data.project_id) {
        const project = await checkRunProject(db, owner, fields.project_id);
        if (!project.ok) return project;
    }
    const { data, error } = await db
        .from("agent_run_schedules")
        .update({
            ...fields,
            next_run_at: fields.enabled ? check.next.toISOString() : null,
            updated_at: new Date().toISOString(),
        })
        .eq("id", id)
        .select("*")
        .single();
    if (error) return { ok: false, kind: "error", error };
    return ok(data as ScheduleRow);
}

export async function deleteSchedule(db: Db, owner: RunOwner, id: string): Promise<ServiceResult<null>> {
    const current = await ownSchedule(db, owner, id);
    if (!current.ok) return current;
    const { error } = await db.from("agent_run_schedules").delete().eq("id", id);
    if (error) return { ok: false, kind: "error", error };
    return ok(null);
}

async function scheduleHasActiveRun(db: Db, scheduleId: string): Promise<boolean> {
    const { data, error } = await db
        .from("agent_runs")
        .select("id")
        .eq("schedule_id", scheduleId)
        .in("status", ACTIVE_RUN_STATUSES)
        .limit(1);
    if (error) throw error;
    return (data ?? []).length > 0;
}

function startScheduledRun(
    db: Db,
    schedule: ScheduleRow,
    userEmail: string | undefined,
): Promise<ServiceResult<AgentRunRow>> {
    return startAgentRun(db, {
        owner: { userId: schedule.user_id, orgId: schedule.org_id },
        userEmail,
        prompt: schedule.prompt,
        source: "schedule",
        title: schedule.name,
        projectId: schedule.project_id,
        scheduleId: schedule.id,
    });
}

/** Start one of the owner's schedules now, outside its schedule. */
export async function runScheduleNow(
    db: Db,
    owner: RunOwner & { userEmail: string | undefined },
    id: string,
): Promise<ServiceResult<AgentRunRow>> {
    const current = await ownSchedule(db, owner, id);
    if (!current.ok) return current;
    if (await scheduleHasActiveRun(db, id))
        return failure("conflict", "This schedule's last run has not finished yet.", "schedule_run_active");
    const started = await startScheduledRun(db, current.data, owner.userEmail);
    if (started.ok)
        await db.from("agent_run_schedules").update({ last_run_at: new Date().toISOString() }).eq("id", id);
    return started;
}

/**
 * Start every schedule that is due. Each is claimed by moving its next_run_at
 * forward conditionally, so several workers sweeping at once start it once.
 * A schedule whose last run is still queued, running or waiting for the
 * person skips this time: runs of one schedule never pile up.
 */
export async function startDueSchedules(
    db: Db,
    now: Date = new Date(),
): Promise<{ started: number; skipped: number; failed: number }> {
    const { data, error } = await db
        .from("agent_run_schedules")
        .select("*")
        .eq("enabled", true)
        .lte("next_run_at", now.toISOString())
        .order("next_run_at", { ascending: true })
        .limit(50);
    if (error) throw error;
    let started = 0;
    let skipped = 0;
    let failed = 0;
    for (const schedule of (data ?? []) as ScheduleRow[]) {
        const check = checkSchedule(schedule.cron, schedule.time_zone, now, new Date(schedule.next_run_at as string));
        const { data: claimed, error: claimError } = await db
            .from("agent_run_schedules")
            .update({
                next_run_at: check.ok ? check.next.toISOString() : null,
                // A schedule that no longer parses (a zone a runtime dropped)
                // stops instead of being retried every minute.
                ...(check.ok ? {} : { enabled: false }),
            })
            .eq("id", schedule.id)
            .eq("next_run_at", schedule.next_run_at as string)
            .select("id");
        if (claimError) throw claimError;
        if (!claimed?.length) continue;
        try {
            if (await scheduleHasActiveRun(db, schedule.id)) {
                await db
                    .from("agent_run_schedules")
                    .update({ last_skipped_at: now.toISOString() })
                    .eq("id", schedule.id);
                skipped++;
                continue;
            }
            const run = await startScheduledRun(db, schedule, await runOwnerEmail(db, schedule.user_id));
            if (run.ok) {
                started++;
                await db.from("agent_run_schedules").update({ last_run_at: now.toISOString() }).eq("id", schedule.id);
            } else {
                // The person can no longer start it (the project was shared
                // away, the limit is reached): this time is skipped.
                skipped++;
                await db
                    .from("agent_run_schedules")
                    .update({ last_skipped_at: now.toISOString() })
                    .eq("id", schedule.id);
                log.warn("runs", "scheduled run not started", {
                    scheduleId: schedule.id,
                    kind: run.kind,
                });
            }
        } catch (startError) {
            // One schedule's failure must not hold up the others: its time
            // is already claimed, so it is skipped and runs at its next one.
            failed++;
            reportError(new AppError("runs.schedule_start_failed", "A scheduled run could not start", { cause: startError }), {
                tags: { component: "agent-runs", stage: "schedule" },
            });
            log.warn("runs", "scheduled run start failed", { scheduleId: schedule.id });
        }
    }
    return { started, skipped, failed };
}
