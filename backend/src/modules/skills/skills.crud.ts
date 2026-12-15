import { captureInlineDocumentCleanup, completeInlineDocumentCleanup } from "../documents/documents.service";
// skills crud — implementation behind the module facade.
import { type Db } from "../../lib/supabase";
import { isDeepStrictEqual } from "node:util";
import { can, getOrgRole, parseContentVisibility } from "../../lib/access";
import { isPersonalOrg } from "../../lib/personalOrgs";
// devLog comes from lib/chat/types (a leaf file — importing the whole chat
// barrel here just for a logger would be a heavy dependency edge).
import { devLog } from "../../lib/log";
import { SkillType, SkillMetadata, DEFAULT_SKILL_LANGUAGE, DEFAULT_SKILL_JURISDICTIONS, DEFAULT_SKILL_PRACTICE, SkillRecord } from "./skills.types";

import { normalizeOptionalString, normalizeJurisdictions, withSkillAccess, withDatabaseSkill, withOpenSourceSubmission } from "./skills.serialization";

import { resolveSkillAccess, resolveCreatorScopedSkill } from "./skills.access";

import { getLatestOpenSourceSubmission } from "./skills.submissions";

export type CreateSkillResult =
  | { ok: true; skill: Record<string, unknown> }
  | { ok: false; kind: "validation"; detail: string }
  | { ok: false; kind: "db_error"; error: unknown };

export async function createSkill(
  db: Db,
  params: {
    userId: string;
    title: string;
    type: SkillType;
    skill_md?: string;
    columns_config?: unknown;
    metadata?: Partial<SkillMetadata>;
    org_id?: unknown;
    visibility?: unknown;
  },
): Promise<CreateSkillResult> {
  const {
    userId,
    title,
    type,
    skill_md,
    columns_config,
    metadata,
    org_id,
  } = params;
  // Tenant assignment, exactly as POST /projects does it: an explicit
  // org_id must be one the caller belongs to, and its absence means
  // personal (org_id stays NULL, which is still the representation of
  // personal). A person's own organization is not named here: it answers as
  // one they do not belong to. Skills have no project to inherit from, so
  // an explicit id is the only context available.
  let orgId: string | null = null;
  if (org_id != null) {
    if (typeof org_id !== "string" || !org_id.trim())
      return {
        ok: false,
        kind: "validation",
        detail: "org_id must be a non-empty string",
      };
    const role = await getOrgRole(userId, org_id, db);
    if (!role || (await isPersonalOrg(db, org_id)))
      return {
        ok: false,
        kind: "validation",
        detail: "You are not a member of that organization.",
      };
    orgId = org_id;
  }
  // An organization's skill is private unless its creator opens it to the
  // whole organization; a personal skill never can be.
  const requestedVisibility = parseContentVisibility(params.visibility, orgId);
  if (!requestedVisibility.ok)
    return {
      ok: false,
      kind: "validation",
      detail: requestedVisibility.detail,
    };
  devLog("[skills/create] request", {
    userId,
    title: title.trim(),
    type,
    hasSkill: typeof skill_md === "string" && skill_md.length > 0,
    columnCount: Array.isArray(columns_config) ? columns_config.length : null,
    language:
      normalizeOptionalString(metadata?.language) ?? DEFAULT_SKILL_LANGUAGE,
    practice: metadata?.practice ?? null,
    jurisdictions:
      normalizeJurisdictions(metadata?.jurisdictions) ??
      DEFAULT_SKILL_JURISDICTIONS,
  });
  const { data, error } = await db
    .from("skills")
    .insert({
      user_id: userId,
      // Both clients import Markdown through this endpoint. Only a blank
      // skill starts with instructions known to come from its creator.
      creator_authored: skill_md == null && columns_config == null,
      title: title.trim(),
      type,
      prompt_md: skill_md ?? null,
      columns_config: columns_config ?? null,
      language:
        normalizeOptionalString(metadata?.language) ??
        DEFAULT_SKILL_LANGUAGE,
      practice:
        normalizeOptionalString(metadata?.practice) ??
        DEFAULT_SKILL_PRACTICE,
      jurisdictions:
        normalizeJurisdictions(metadata?.jurisdictions) ??
        DEFAULT_SKILL_JURISDICTIONS,
      org_id: orgId,
      visibility: requestedVisibility.visibility ?? "private",
    })
    .select("*")
    .single();
  if (error) {
    devLog("[skills/create] insert error", {
      userId,
      title: title.trim(),
      type,
      code: error.code,
      message: error.message,
      details: error.details,
      hint: error.hint,
    });
    return { ok: false, kind: "db_error", error };
  }
  devLog("[skills/create] inserted", {
    id: data?.id,
    user_id: data?.user_id,
    title: data?.title,
    type: data?.type,
  });
  return {
    ok: true,
    skill: withSkillAccess(
      withDatabaseSkill({
        ...(data as SkillRecord),
        // Private until shared: an organization's new skill is not open
        // to the organization unless its creator made it so.
        access_scope:
          requestedVisibility.visibility === "organization"
            ? "organization"
            : "private",
        organization_name: null,
      }),
      {
        role: "owner",
        allowEdit: true,
        allowPublish: !!orgId,
        isOwner: true,
      },
    ),
  };
}

export type UpdateSkillResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; kind: "not_editable" }
  | { ok: false; kind: "forbidden"; detail: string }
  | { ok: false; kind: "validation"; detail: string };

export async function updateSkill(
  db: Db,
  params: {
    skillId: string;
    userId: string;
    userEmail: string | undefined;
    body: {
      metadata?: Partial<SkillMetadata>;
      skill_md?: unknown;
      columns_config?: unknown;
      visibility?: unknown;
    };
  },
): Promise<UpdateSkillResult> {
  const { skillId, userId, userEmail, body } = params;
  const updates: Record<string, unknown> = {};
  const metadata = body.metadata;
  if (metadata?.title != null) updates.title = metadata.title;
  if (body.skill_md != null) updates.prompt_md = body.skill_md;
  if (body.columns_config != null)
    updates.columns_config = body.columns_config;
  if (metadata && "language" in metadata)
    updates.language = normalizeOptionalString(metadata.language);
  if (metadata && "practice" in metadata)
    updates.practice = metadata.practice ?? null;
  if (metadata && "jurisdictions" in metadata)
    updates.jurisdictions = normalizeJurisdictions(metadata.jurisdictions);

  const access = await resolveSkillAccess(db, skillId, userId, userEmail);
  if (!access || !can(access.role, "content.edit")) {
    return { ok: false, kind: "not_editable" };
  }
  // A delegated Owner must not be able to unpublish a skill, change it
  // privately, then publish it again under the creator's name.
  const requestedVisibility = parseContentVisibility(
    body.visibility,
    access.skill.org_id,
  );
  if (!requestedVisibility.ok)
    return {
      ok: false,
      kind: "validation",
      detail: requestedVisibility.detail,
    };
  if (requestedVisibility.visibility) {
    if (!access.isOwner)
      return {
        ok: false,
        kind: "forbidden",
        detail: "Only a skill owner can change who has access.",
      };
    if (requestedVisibility.visibility !== access.skill.visibility && !access.allowPublish)
      return {
        ok: false,
        kind: "forbidden",
        detail: "Only the creator or an organization admin can publish or unpublish this skill.",
      };
    updates.visibility = requestedVisibility.visibility;
  }
  // Editors can still organize metadata. Clients may echo unchanged model
  // fields (including JSONB with reordered keys). Never write those back
  // over a concurrent edit.
  const modelFields = ["title", "prompt_md", "columns_config"] as const;
  if (!access.allowEdit) {
    for (const field of modelFields) {
      if (!(field in updates)) continue;
      if (!isDeepStrictEqual(updates[field], access.skill[field]))
        return {
          ok: false,
          kind: "forbidden",
          detail: "Only the creator or an organization admin can edit a published skill's instructions, title or columns.",
        };
      delete updates[field];
    }
  }
  // Trust is deliberately one-way. Re-saving a collaborator's instructions
  // as the creator, or later removing their grant, cannot establish authorship.
  if (!access.isCreator && modelFields.some((field) => field in updates))
    updates.creator_authored = false;

  // An echo of unchanged fields leaves nothing to write.
  if (Object.keys(updates).length === 0)
    return {
      ok: true,
      body: withSkillAccess(withDatabaseSkill(access.skill), access),
    };

  const update = db.from("skills").update(updates).eq("id", skillId);
  // A private skill may have been published since the access check.
  if (access.skill.org_id) update.eq("visibility", access.skill.visibility);
  const { data, error } = await update.select("*").single();
  if (error || !data) return { ok: false, kind: "not_editable" };
  return {
    ok: true,
    body: withSkillAccess(withDatabaseSkill(data as SkillRecord), access),
  };
}

export type DeleteSkillResult =
  | { ok: true }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "db_error"; error: unknown };

export async function deleteSkill(
  db: Db,
  params: {
    userId: string;
    userEmail: string | undefined;
    skillId: string;
  },
): Promise<DeleteSkillResult> {
  const { userId, userEmail, skillId } = params;
  const skill = await resolveCreatorScopedSkill(
    db,
    skillId,
    userId,
    userEmail,
  );
  if (!skill) return { ok: false, kind: "not_found" };

  const keys = await captureInlineDocumentCleanup(db, { skillId });
  const { error } = await db
    .from("skills")
    .delete()
    .eq("id", skillId)
    .select("id");
  if (error) return { ok: false, kind: "db_error", error };
  await completeInlineDocumentCleanup(db, keys);
  return { ok: true };
}

export async function getSkillDetail(
  db: Db,
  params: { skillId: string; userId: string; userEmail: string | undefined },
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false }> {
  const { skillId, userId, userEmail } = params;
  const access = await resolveSkillAccess(db, skillId, userId, userEmail);
  if (!access) return { ok: false };
  const openSourceSubmission = access.isOwner
    ? await getLatestOpenSourceSubmission(db, skillId, userId)
    : null;
  const { data: installation } = access.isOwner
    ? await db
        .from("default_skill_installations")
        .select("id")
        .eq("skill_id", skillId)
        .eq("user_id", userId)
        .maybeSingle()
    : { data: null };
  return {
    ok: true,
    body: {
      ...withOpenSourceSubmission(
        withSkillAccess(withDatabaseSkill(access.skill), access),
        openSourceSubmission,
      ),
      is_default: !!installation,
    },
  };
}
