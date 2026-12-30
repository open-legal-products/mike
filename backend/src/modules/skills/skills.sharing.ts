// skills sharing — implementation behind the module facade.
import { type Db } from "../../lib/supabase";
import { loadProfileUsersByEmail } from "../../lib/userLookup";
import { type ProjectRole } from "../../lib/permissions";
import { listOrgAccessPeople } from "../../lib/orgAccessOverrides";
import { resolveSkillAccess, resolveCreatorScopedSkill } from "./skills.access";
import { dbRefusalKind, dbRefusalMessage } from "../../lib/dbRefusal";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ListSharesResult =
  | { ok: true; shares: unknown[] }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "db_error"; error: unknown };

export type ListSkillPeopleResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "db_error"; error: unknown };

// GET /skills/:skillId/people — the access roster any viewer of the
// skill may read. Organization skills answer from the org roster (with
// its overrides); personal ones answer from the direct-grant table.
/** Authorizes skill access before returning its organization or direct-share roster and scoped profile photos. */
export async function listSkillPeople(
  db: Db,
  params: { skillId: string; userId: string; userEmail: string | undefined },
): Promise<ListSkillPeopleResult> {
  const { skillId, userId, userEmail } = params;
  const access = await resolveSkillAccess(db, skillId, userId, userEmail);
  if (!access) return { ok: false, kind: "not_found" };

  const orgId = (access.skill as { org_id?: string | null }).org_id ?? null;
  if (orgId) {
    const listed = await listOrgAccessPeople(db, {
      kind: "skill",
      resourceId: skillId,
      orgId,
      creatorId: access.skill.user_id,
      visibility: access.skill.visibility,
    });
    if (!listed.ok) return { ok: false, kind: "db_error", error: listed.detail };
    const creator = listed.people.find(
      (person) => person.user_id === access.skill.user_id,
    );
    return {
      ok: true,
      body: {
        scope: "organization",
        owner: creator
          ? {
              user_id: creator.user_id,
              email: creator.email,
              display_name: creator.display_name,
              profile_photo: creator.profile_photo ?? null,
              role: "owner",
            }
          : null,
        members: listed.people.filter(
          (person) => person.user_id !== access.skill.user_id,
        ),
      },
    };
  }

  const { data: shares, error } = await db
    .from("skill_shares")
    .select("shared_with_email, role")
    .eq("skill_id", skillId);
  if (error) return { ok: false, kind: "db_error", error };
  const { userByEmail, userById } = await loadProfileUsersByEmail(db, {
    userIds: access.skill.user_id ? [access.skill.user_id] : [],
    emails: (shares ?? []).map((share) => share.shared_with_email as string),
  });
  const creator = access.skill.user_id
    ? userById.get(access.skill.user_id)
    : undefined;
  return {
    ok: true,
    body: {
      scope: "direct",
      owner: access.skill.user_id
        ? {
            user_id: access.skill.user_id,
            email: creator?.email ?? null,
            display_name: creator?.display_name ?? null,
            profile_photo: creator?.profile_photo ?? null,
            role: "owner",
          }
        : null,
      members: (
        (shares ?? []) as {
          shared_with_email: string;
          role: ProjectRole;
        }[]
      ).map((share) => ({
        email: share.shared_with_email,
        user_id: userByEmail.get(share.shared_with_email)?.id ?? null,
        profile_photo: userByEmail.get(share.shared_with_email)?.profile_photo ?? null,
        display_name:
          userByEmail.get(share.shared_with_email)?.display_name ?? null,
        role: share.role,
      })),
    },
  };
}

export async function listSkillShares(
  db: Db,
  params: { skillId: string; userId: string; userEmail: string | undefined },
): Promise<ListSharesResult> {
  const { skillId, userId, userEmail } = params;

  const skill = await resolveCreatorScopedSkill(
    db,
    skillId,
    userId,
    userEmail,
  );
  if (!skill) return { ok: false, kind: "not_found" };

  const orgId = (skill as { org_id?: string | null }).org_id ?? null;
  if (orgId) {
    const listed = await listOrgAccessPeople(db, {
      kind: "skill",
      resourceId: skillId,
      orgId,
      creatorId: skill.user_id,
      visibility: skill.visibility,
    });
    if (!listed.ok) return { ok: false, kind: "db_error", error: listed.detail };
    return {
      ok: true,
      shares: listed.people
        .filter(
          (person) => person.user_id !== skill.user_id && person.has_override,
        )
        .map((person) => ({
          id: person.user_id,
          user_id: person.user_id,
          shared_with_email: person.email,
          display_name: person.display_name,
          role: person.role,
        })),
    };
  }

  const { data: shares, error } = await db
    .from("skill_shares")
    .select("id, shared_with_email, role, created_at")
    .eq("skill_id", skillId)
    .order("created_at", { ascending: true });
  if (error) return { ok: false, kind: "db_error", error };

  return { ok: true, shares: shares ?? [] };
}

export async function deleteSkillShare(
  db: Db,
  params: {
    skillId: string;
    shareId: string;
    userId: string;
    userEmail: string | undefined;
  },
): Promise<
  | { ok: true }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "share_not_found" | "validation"; detail: string }
  | { ok: false; kind: "db_error"; error: unknown }
> {
  const { skillId, shareId, userId, userEmail } = params;

  // unshare_skill checks the caller owns the skill and whose role may be
  // taken back.
  if (!UUID_RE.test(skillId)) return { ok: false, kind: "not_found" };
  if (!UUID_RE.test(shareId))
    return { ok: false, kind: "share_not_found", detail: "Access grant not found" };
  const { data, error } = await db.rpc("unshare_skill", {
    p_skill_id: skillId,
    p_user_id: userId,
    p_user_email: userEmail ?? "",
    p_share_id: shareId,
  });
  const refusal = dbRefusalKind(error);
  if (refusal === "not_found") return { ok: false, kind: "not_found" };
  if (refusal === "validation")
    return { ok: false, kind: "validation", detail: dbRefusalMessage(error) };
  if (error) return { ok: false, kind: "db_error", error };
  if (data !== true) {
    const { data: skill } = await db
      .from("skills")
      .select("org_id")
      .eq("id", skillId)
      .maybeSingle();
    return {
      ok: false,
      kind: "share_not_found",
      detail: skill?.org_id ? "Access override not found" : "Access grant not found",
    };
  }
  return { ok: true };
}

export type ShareSkillResult =
  | { ok: true }
  | {
      ok: false;
      kind: "validation" | "self_share";
      detail: string;
    }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "db_error"; error: unknown };

export async function shareSkill(
  db: Db,
  params: {
    skillId: string;
    userId: string;
    userEmail: string | undefined;
    emails: string[];
    role: unknown;
  },
): Promise<ShareSkillResult> {
  const { skillId, userId, userEmail, emails, role } = params;

  const normalizedEmails = [
    ...new Set(
      emails.map((email) => email.trim().toLowerCase()).filter(Boolean),
    ),
  ];
  if (normalizedEmails.length === 0) {
    return { ok: false, kind: "validation", detail: "emails is required" };
  }
  const normalizedUserEmail = userEmail?.trim().toLowerCase();
  if (normalizedUserEmail && normalizedEmails.includes(normalizedUserEmail)) {
    return {
      ok: false,
      kind: "self_share",
      detail: "You cannot share a skill with yourself.",
    };
  }

  // share_skill checks the caller owns the skill and every target before
  // it writes any of them.
  if (!UUID_RE.test(skillId)) return { ok: false, kind: "not_found" };
  const { error } = await db.rpc("share_skill", {
    p_skill_id: skillId,
    p_user_id: userId,
    p_user_email: userEmail ?? "",
    p_emails: normalizedEmails,
    p_role: typeof role === "string" ? role : null,
  });
  if (!error) return { ok: true };
  const refusal = dbRefusalKind(error);
  if (refusal === "not_found") return { ok: false, kind: "not_found" };
  if (refusal === "validation")
    return { ok: false, kind: "validation", detail: dbRefusalMessage(error) };
  return { ok: false, kind: "db_error", error };
}
