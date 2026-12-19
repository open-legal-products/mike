// skills access — implementation behind the module facade.
import { type Db } from "../../lib/supabase";
import { canEditPublishedSkill, checkSkillAccess, skillContentRole } from "../../lib/access";
import { can, canDeleteSkill } from "../../lib/permissions";
import { SkillAccess, SkillRecord } from "./skills.types";
import { skillTypeFrom } from "./skills.serialization";

export function assetsUnsupported(access: NonNullable<SkillAccess>) {
  return skillTypeFrom(access.skill.type) !== "assistant";
}

export async function resolveSkillAccess(
  db: Db,
  skillId: string,
  userId: string,
  userEmail: string | null | undefined,
): Promise<SkillAccess> {
  const { data: skill } = await db
    .from("skills")
    .select("*")
    .eq("id", skillId)
    .single();
  if (!skill) return null;
  const verdict = await checkSkillAccess(skillId, userId, userEmail, db);
  if (!verdict.ok) return null;
  const isOwner = canDeleteSkill(verdict.projectRole);
  return {
    skill: skill as SkillRecord,
    role: verdict.projectRole,
    isCreator: verdict.isCreator,
    orgRole: verdict.orgRole,
    allowEdit: can(skillContentRole(verdict), "content.edit"),
    allowPublish: !!skill.org_id && isOwner && canEditPublishedSkill(verdict),
    isOwner,
  };
}

// Owner-scoped skill operations use the same effective resource role as
// the rest of the application. The creator is always an Owner, an org Admin
// defaults to Owner, and explicit organization overrides may assign another
// member Owner access.
export async function resolveCreatorScopedSkill(
  db: Db,
  skillId: string,
  userId: string,
  userEmail: string | null | undefined,
): Promise<SkillRecord | null> {
  const access = await resolveSkillAccess(db, skillId, userId, userEmail);
  return access?.isOwner ? access.skill : null;
}
