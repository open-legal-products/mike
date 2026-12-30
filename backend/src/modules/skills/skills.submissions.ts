// skills submissions — implementation behind the module facade.
import { type Db } from "../../lib/supabase";
import { dbRefusalKind, dbRefusalMessage } from "../../lib/dbRefusal";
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
  const snapshot = buildOpenSourceSnapshot(
    skillRecord,
    publicContributors,
    requestedContributorMode,
  );

  // submit_skill_open_source re-reads the skill, refuses one with nothing to
  // publish, takes the snapshot's content from it, and creates or refreshes
  // the pending submission.
  const { data, error } = await db.rpc("submit_skill_open_source", {
    p_skill_id: skillId,
    p_user_id: userId,
    p_user_email: userEmail ?? null,
    p_contributor_mode: requestedContributorMode,
    p_snapshot: snapshot,
  });
  const refusal = dbRefusalKind(error);
  if (refusal === "not_found") return { ok: false, kind: "not_found" };
  if (refusal === "validation")
    return { ok: false, kind: "validation", detail: dbRefusalMessage(error) };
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
