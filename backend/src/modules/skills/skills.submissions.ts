// skills submissions — implementation behind the module facade.
import { type Db } from "../../lib/supabase";
import { requestsActAsUser } from "../../lib/requestAccessMode";
import { OpenSourceSubmissionRow, OpenSourceSubmissionSummary, SkillRecord, SkillContributor, DEFAULT_SKILL_CONTRIBUTOR } from "./skills.types";

import { metadataFromSkillRecord, normalizeContributors, contributorFromName } from "./skills.serialization";

function toOpenSourceSubmissionSummary(
  row: OpenSourceSubmissionRow,
): OpenSourceSubmissionSummary {
  return {
    id: row.id,
    status: row.status,
    submitted_at: row.submitted_at,
    updated_at: row.updated_at,
    reviewed_at: row.reviewed_at ?? null,
  };
}

export async function getLatestOpenSourceSubmission(
  db: Db,
  skillId: string,
  userId: string,
): Promise<OpenSourceSubmissionSummary | null> {
  const { data, error } = await db
    .from("skill_open_source_submissions")
    .select("id, status, submitted_at, updated_at, reviewed_at")
    .eq("skill_id", skillId)
    .eq("submitted_by_user_id", userId)
    .order("submitted_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data
    ? toOpenSourceSubmissionSummary(data as OpenSourceSubmissionRow)
    : null;
}

function buildOpenSourceSnapshot(
  skill: SkillRecord,
  contributors: SkillContributor[],
  contributorMode: "named" | "anonymous",
) {
  return {
    skill_id: skill.id,
    metadata: {
      ...metadataFromSkillRecord(skill),
      contributors,
    },
    skill_md: skill.prompt_md ?? null,
    columns_config: skill.columns_config ?? null,
    contributor_mode: contributorMode,
    created_at: skill.created_at ?? null,
  };
}

function validateOpenSourceSkill(skill: SkillRecord): string | null {
  if (skill.type === "assistant") {
    return typeof skill.prompt_md === "string" && skill.prompt_md.trim()
      ? null
      : "Assistant skills need instructions before they can be opened source.";
  }
  if (skill.type === "tabular") {
    return Array.isArray(skill.columns_config) &&
      skill.columns_config.length > 0
      ? null
      : "Tabular skills need at least one column before they can be opened source.";
  }
  return "Skill type must be 'assistant' or 'tabular'.";
}

export type SubmitOpenSourceSkillResult =
  | {
      ok: true;
      status: number;
      body: OpenSourceSubmissionSummary & { mode: "created" | "updated" };
    }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "validation"; detail: string }
  | { ok: false; kind: "db_error"; error: unknown };

export async function submitOpenSourceSkill(
  db: Db,
  params: {
    skillId: string;
    userId: string;
    userEmail: string | undefined;
    body: { contributor_mode?: unknown; contributor?: unknown };
  },
): Promise<SubmitOpenSourceSkillResult> {
  const { skillId, userId, userEmail, body: openSourceBody } = params;
  const requestedContributorMode =
    openSourceBody.contributor_mode === "named" ? "named" : "anonymous";

  const { data: skill, error: skillError } = await db
    .from("skills")
    .select("*")
    .eq("id", skillId)
    .eq("user_id", userId)
    .maybeSingle();
  if (skillError) {
    return { ok: false, kind: "db_error", error: skillError };
  }
  if (!skill) {
    return { ok: false, kind: "not_found" };
  }

  const skillRecord = skill as SkillRecord;
  const validationError = validateOpenSourceSkill(skillRecord);
  if (validationError) {
    return { ok: false, kind: "validation", detail: validationError };
  }

  const { data: profile } = await db
    .from("user_profiles")
    .select("display_name")
    .eq("user_id", userId)
    .maybeSingle();
  const submitterName =
    typeof profile?.display_name === "string" && profile.display_name.trim()
      ? profile.display_name.trim()
      : null;
  const submittedContributor =
    normalizeContributors([openSourceBody.contributor])?.[0] ??
    contributorFromName(submitterName || userEmail);
  const publicContributors =
    requestedContributorMode === "named"
      ? [submittedContributor]
      : [DEFAULT_SKILL_CONTRIBUTOR];
  const now = new Date().toISOString();
  const snapshot = buildOpenSourceSnapshot(
    skillRecord,
    publicContributors,
    requestedContributorMode,
  );

  // As the signed-in user the submissions table is closed to writes:
  // submit_skill_open_source re-reads the skill, takes the snapshot's
  // content from it, and creates or refreshes the pending submission.
  if (requestsActAsUser()) {
    const { data, error } = await db.rpc("submit_skill_open_source", {
      p_skill_id: skillId,
      p_user_id: userId,
      p_user_email: userEmail ?? null,
      p_contributor_mode: requestedContributorMode,
      p_snapshot: snapshot,
    });
    if (error?.code === "P0002") return { ok: false, kind: "not_found" };
    if (error?.code === "22023")
      return { ok: false, kind: "validation", detail: error.message };
    const row = (Array.isArray(data) ? data[0] : data) as
      | (OpenSourceSubmissionRow & { mode?: string })
      | null
      | undefined;
    if (error || !row) {
      return {
        ok: false,
        kind: "db_error",
        error: error ?? new Error("Submission returned no data"),
      };
    }
    const mode = row.mode === "updated" ? "updated" : "created";
    return {
      ok: true,
      status: mode === "updated" ? 200 : 201,
      body: { ...toOpenSourceSubmissionSummary(row), mode },
    };
  }

  const { data: pendingSubmission, error: pendingError } = await db
    .from("skill_open_source_submissions")
    .select("*")
    .eq("skill_id", skillId)
    .eq("submitted_by_user_id", userId)
    .eq("status", "pending")
    .maybeSingle();
  if (pendingError) {
    return { ok: false, kind: "db_error", error: pendingError };
  }

  if (pendingSubmission) {
    const { data: updated, error: updateError } = await db
      .from("skill_open_source_submissions")
      .update({
        submitter_email: userEmail ?? null,
        submitter_name:
          requestedContributorMode === "named" ? submitterName : null,
        contributor_mode: requestedContributorMode,
        snapshot,
        updated_at: now,
      })
      .eq("id", pendingSubmission.id)
      .select("id, status, submitted_at, updated_at, reviewed_at")
      .single();
    if (updateError || !updated) {
      return {
        ok: false,
        kind: "db_error",
        error: updateError ?? new Error("Submission update returned no data"),
      };
    }
    return {
      ok: true,
      status: 200,
      body: {
        ...toOpenSourceSubmissionSummary(updated as OpenSourceSubmissionRow),
        mode: "updated",
      },
    };
  }

  const { data: created, error: createError } = await db
    .from("skill_open_source_submissions")
    .insert({
      skill_id: skillId,
      submitted_by_user_id: userId,
      submitter_email: userEmail ?? null,
      submitter_name:
        requestedContributorMode === "named" ? submitterName : null,
      contributor_mode: requestedContributorMode,
      status: "pending",
      snapshot,
      submitted_at: now,
      updated_at: now,
    })
    .select("id, status, submitted_at, updated_at, reviewed_at")
    .single();
  if (createError || !created) {
    return {
      ok: false,
      kind: "db_error",
      error: createError ?? new Error("Submission create returned no data"),
    };
  }

  return {
    ok: true,
    status: 201,
    body: {
      ...toOpenSourceSubmissionSummary(created as OpenSourceSubmissionRow),
      mode: "created",
    },
  };
}
