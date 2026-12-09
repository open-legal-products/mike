import { mapWithConcurrency } from "../../lib/concurrency";
// Business logic + data-access for the quick-actions module.
//
// Service layer behind quickActions.routes.ts. Every function takes an
// explicit Supabase client (`db`) plus request-derived primitives, validates
// the caller's payload, enforces the skill-access boundary, and RETURNS a
// `ServiceResult`. It never touches req/res.
//
// One deliberate exception to the result contract: the skill-hydration
// queries THROW on a database error rather than returning a failure. The
// route's error middleware turns that into the opaque internal-error body, so
// the throw is load-bearing and is kept.

import { teamOrgIdOf } from "../../lib/personalOrgs";
import { workspaceMatches, type WorkspaceFilter } from "../../lib/workspace";
import type { Db } from "../../lib/supabase";
import { ensureDefaultSkills } from "../../lib/skillCatalog";
import { checkSkillAccess } from "../../lib/access";
import {
  failure,
  internalFailure,
  ok,
  type ServiceResult,
} from "../../lib/serviceResult";

export type QuickActionSurface = "app" | "word";

export type QuickActionRow = {
  id: string;
  user_id: string;
  skill_id: string;
  name: string;
  prompt: string;
  document_upload: boolean;
  surface: QuickActionSurface;
  enabled: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
};

type SkillRow = {
  id: string;
  user_id: string;
  title: string;
  type: string;
};

export type QuickActionWithSkill = QuickActionRow & {
  skill: { id: string; title: string };
};

export function isQuickActionSurface(
  value: unknown,
): value is QuickActionSurface {
  return value === "app" || value === "word";
}

// quick_actions.sort_order is a Postgres integer; out-of-range values
// would surface as a 500 from the insert instead of a validation error.
export const MAX_SORT_ORDER = 2147483647;

export function isValidSortOrder(value: unknown): value is number {
  return (
    Number.isInteger(value) &&
    (value as number) >= 0 &&
    (value as number) <= MAX_SORT_ORDER
  );
}

const SURFACE_DETAIL = "surface must be either 'app' or 'word'";
const SORT_ORDER_DETAIL = `sort_order must be between 0 and ${MAX_SORT_ORDER}`;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

// Ownership and share rules live in lib/access; quick actions only add the
// constraint that the target must be an assistant skill. `ok:false` means
// the lookup ITSELF failed, which must not be reported as "not found": a
// database blip told the caller their skill was gone and to stop retrying.
type SkillLookup =
  | { ok: true; skill: SkillRow | null }
  | { ok: false; error: unknown };

async function canAccessSkill(
  skillId: string,
  userId: string,
  userEmail: string | null | undefined,
  db: Db,
): Promise<SkillLookup> {
  const { data: skill, error } = await db
    .from("skills")
    .select("id, user_id, title, type, org_id")
    .eq("id", skillId)
    .maybeSingle();
  if (error) return { ok: false, error };
  if (!skill || skill.type !== "assistant") {
    return { ok: true, skill: null };
  }
  const access = await checkSkillAccess(skillId, userId, userEmail, db);
  return { ok: true, skill: access.ok ? skill : null };
}

async function withSkillDetails(
  rows: QuickActionRow[],
  userId: string,
  userEmail: string | null | undefined,
  db: Db,
  workspace?: WorkspaceFilter,
): Promise<QuickActionWithSkill[]> {
  const ids = [...new Set(rows.map((row) => row.skill_id))];
  if (ids.length === 0) return [];
  const { data: skills, error } = await db
    .from("skills")
    .select("id, user_id, title, type, org_id")
    .in("id", ids);
  if (error) throw error;

  const accessVerdicts = await mapWithConcurrency(
    skills ?? [], 5, async (skill) => {
      if (!workspaceMatches(workspace, await teamOrgIdOf(db, skill.org_id))) return { ok: false };
      return checkSkillAccess(skill.id, userId, userEmail, db);
    },
  );
  const accessibleIds = new Set(
    (skills ?? [])
      .filter((_skill, index) => accessVerdicts[index]?.ok)
      .map((skill) => skill.id),
  );
  const byId = new Map(
    (skills ?? [])
      .filter(
        (skill) =>
          skill.type === "assistant" && accessibleIds.has(skill.id),
      )
      .map((skill) => [
        skill.id,
        {
          id: skill.id,
          title: skill.title,
        },
      ]),
  );
  return rows
    .map((row) => {
      const skill = byId.get(row.skill_id);
      return skill ? { ...row, skill } : null;
    })
    .filter((row): row is QuickActionWithSkill => !!row);
}

/** The caller's quick actions for one surface, hydrated with their skill. */
export async function listQuickActions(
  db: Db,
  args: { userId: string; userEmail: string | undefined; surface: unknown; workspace?: WorkspaceFilter },
): Promise<ServiceResult<QuickActionWithSkill[]>> {
  const surface = args.surface ?? "app";
  if (!isQuickActionSurface(surface)) {
    return failure("validation", SURFACE_DETAIL);
  }
  await ensureDefaultSkills(args.userId, db);
  const { data, error } = await db
    .from("quick_actions")
    .select("*")
    .eq("user_id", args.userId)
    .eq("surface", surface)
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) return internalFailure(error);
  return ok(
    await withSkillDetails(
      (data ?? []) as QuickActionRow[],
      args.userId,
      args.userEmail,
      db,
      args.workspace,
    ),
  );
}

/**
 * Create a quick action pointing at a skill the caller can reach. The
 * created row carries the full skill row it was validated against, which
 * is what the endpoint has always echoed back.
 */
export async function createQuickAction(
  db: Db,
  args: { userId: string; userEmail: string | undefined; body: unknown },
): Promise<ServiceResult<QuickActionRow & { skill: SkillRow }>> {
  const body = asRecord(args.body);
  const skillId =
    typeof body.skill_id === "string" ? body.skill_id.trim() : "";
  if (!skillId) {
    return failure("validation", "skill_id is required");
  }
  const surface = body.surface ?? "app";
  if (!isQuickActionSurface(surface)) {
    return failure("validation", SURFACE_DETAIL);
  }
  // Reject any supplied sort_order that is not a valid integer. Gating this on
  // Number.isInteger first let "3", 1.5 and NaN through to be silently coerced
  // to 0 below.
  const sortOrder = body.sort_order;
  if (sortOrder !== undefined && !isValidSortOrder(sortOrder)) {
    return failure("validation", SORT_ORDER_DETAIL);
  }
  const lookup = await canAccessSkill(
    skillId,
    args.userId,
    args.userEmail,
    db,
  );
  if (!lookup.ok) return internalFailure(lookup.error);
  const skill = lookup.skill;
  if (!skill) return failure("not_found", "Skill not found");
  const { data, error } = await db
    .from("quick_actions")
    .insert({
      user_id: args.userId,
      skill_id: skillId,
      name:
        typeof body.name === "string" && body.name.trim()
          ? body.name.trim()
          : skill.title,
      prompt: typeof body.prompt === "string" ? body.prompt : "",
      document_upload: body.document_upload === true,
      surface,
      enabled: body.enabled !== false,
      sort_order: sortOrder === undefined ? 0 : sortOrder,
    })
    .select("*")
    .single();
  if (error || !data) {
    return internalFailure(
      error ?? new Error("Quick action create returned no data"),
    );
  }
  return ok({ ...(data as QuickActionRow), skill });
}

/** Patch one of the caller's quick actions. */
export async function updateQuickAction(
  db: Db,
  args: {
    userId: string;
    userEmail: string | undefined;
    quickActionId: string;
    body: unknown;
  },
): Promise<ServiceResult<QuickActionWithSkill>> {
  const body = asRecord(args.body);
  const updates: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };
  if (typeof body.name === "string") {
    const name = body.name.trim();
    if (!name) return failure("validation", "name cannot be empty");
    updates.name = name;
  }
  if (typeof body.prompt === "string") updates.prompt = body.prompt;
  if (typeof body.document_upload === "boolean") {
    updates.document_upload = body.document_upload;
  }
  if (body.surface !== undefined) {
    if (!isQuickActionSurface(body.surface)) {
      return failure("validation", SURFACE_DETAIL);
    }
    updates.surface = body.surface;
  }
  if (typeof body.enabled === "boolean") updates.enabled = body.enabled;
  // Same as the create path: validate whatever was supplied rather than only
  // the values that already look like integers.
  const sortOrder = body.sort_order;
  if (sortOrder !== undefined) {
    if (!isValidSortOrder(sortOrder)) {
      return failure("validation", SORT_ORDER_DETAIL);
    }
    updates.sort_order = sortOrder;
  }

  if (typeof body.skill_id === "string") {
    const skillId = body.skill_id.trim();
    if (!skillId) return failure("validation", "skill_id is required");
    const lookup = await canAccessSkill(
      skillId,
      args.userId,
      args.userEmail,
      db,
    );
    if (!lookup.ok) return internalFailure(lookup.error);
    if (!lookup.skill) return failure("not_found", "Skill not found");
    updates.skill_id = skillId;
  }
  const { data, error } = await db
    .from("quick_actions")
    .update(updates)
    .eq("id", args.quickActionId)
    .eq("user_id", args.userId)
    .select("*")
    .maybeSingle();
  if (error || !data) return failure("not_found", "Quick action not found");
  const [result] = await withSkillDetails(
    [data as QuickActionRow],
    args.userId,
    args.userEmail,
    db,
  );
  if (!result) {
    // The quick action row updated, but its skill is no longer
    // accessible (e.g. the share was revoked), so it is hidden from
    // the list and reported the same way here.
    return failure("not_found", "Quick action not found");
  }
  return ok(result);
}

/** Delete one of the caller's quick actions. */
export async function deleteQuickAction(
  db: Db,
  args: { userId: string; quickActionId: string },
): Promise<ServiceResult<void>> {
  // Selecting the deleted rows separates "gone now" from "was never yours":
  // without it a bad id (or another user's) also answered 204.
  const { data, error } = await db
    .from("quick_actions")
    .delete()
    .eq("id", args.quickActionId)
    .eq("user_id", args.userId)
    .select("id");
  if (error) return internalFailure(error);
  if (!data?.length) return failure("not_found", "Quick action not found");
  return ok(undefined);
}
