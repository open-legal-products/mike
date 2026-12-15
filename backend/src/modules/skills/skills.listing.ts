// skills listing — implementation behind the module facade.
import { listWorkspaceSkills } from "../../lib/skillWorkspace";
import { type Db } from "../../lib/supabase";
import { isOrgAdmin, type OrgRole } from "../../lib/access";
import { selectInBatches } from "../../lib/batchedQuery";
import { type PaginationParams } from "../../lib/pagination";
import { type SkillSort } from "../../lib/sort";
import { workspaceRpcArg, type WorkspaceFilter } from "../../lib/workspace";
import { buildSkillIdsOverviewRpcArgs, buildSkillsOverviewRpcArgs, type SkillScope } from "./skills.overview";
import { ensureResourceAccessSummaries } from "../../lib/resourceAccessSummary";
import { ServiceFailure, SkillRecord, SkillType } from "./skills.types";

import { withDatabaseSkill, withDatabaseSkillSummary } from "./skills.serialization";
import { markDefaultSkills } from "./skills.catalog";

// The Word picker edits directly from the list. The overview RPC's
// allow_edit reflects the general role, which also allows metadata edits.
async function applyPublishedSkillPermissions(db: Db, userId: string, skills: SkillRecord[]) {
  const published = skills.filter((skill) =>
    skill.access_scope === "organization" && skill.user_id !== userId && skill.allow_edit === true,
  );
  const memberships = await selectInBatches<{ org_id: string; role: OrgRole }>(
    "skill editor roles", published.map((skill) => skill.org_id),
    (batch) => db.from("active_org_members").select("org_id, role").eq("user_id", userId).in("org_id", batch),
  );
  const admins = new Set(memberships.filter(({ role }) => isOrgAdmin(role)).map(({ org_id }) => org_id));
  for (const skill of published) skill.allow_edit = admins.has(skill.org_id ?? "");
}

export async function listSkills(
  db: Db,
  params: {
    userId: string;
    userEmail: string | undefined;
    type: string | null;
    workspace?: WorkspaceFilter;
  },
): Promise<{ ok: true; data: unknown } | ServiceFailure> {
  const { userId, userEmail, type: skillType } = params;
  const { data, error } = params.workspace
    ? { data: await listWorkspaceSkills<SkillRecord>(db, { ...params, workspace: params.workspace }), error: null }
    : await db.rpc("get_skills_overview", {
    p_user_id: userId,
    p_user_email: userEmail ?? null,
    p_type: skillType,
  });
  if (error) {
    return { ok: false, error };
  }

  const accessSummary = await ensureResourceAccessSummaries(
    db,
    "skill",
    (data ?? []) as SkillRecord[],
  );
  if (accessSummary.error) return { ok: false, error: accessSummary.error };
  await applyPublishedSkillPermissions(db, userId, accessSummary.rows);
  const databaseSkills = accessSummary.rows.map(withDatabaseSkill);
  return {
    ok: true,
    data: await markDefaultSkills(db, userId, databaseSkills),
  };
}

export async function listSkillsPage(
  db: Db,
  params: {
    userId: string;
    userEmail: string | undefined;
    type: string | null;
    scope: SkillScope;
    pagination: PaginationParams;
    searchTerm: string | null;
    sort: SkillSort;
    practice: string | null;
    language: string | null;
    jurisdiction: string | null;
    workspace?: WorkspaceFilter;
  },
): Promise<{ ok: true; data: unknown } | ServiceFailure> {
  const rpcArgs = buildSkillsOverviewRpcArgs(params);
  const { data, error } = await db.rpc("get_skills_overview", rpcArgs);
  if (error) return { ok: false, error };
  const accessSummary = await ensureResourceAccessSummaries(
    db,
    "skill",
    (data ?? []) as SkillRecord[],
  );
  if (accessSummary.error) return { ok: false, error: accessSummary.error };
  await applyPublishedSkillPermissions(db, params.userId, accessSummary.rows);
  const skills = accessSummary.rows.map(withDatabaseSkillSummary);
  return {
    ok: true,
    data: await markDefaultSkills(db, params.userId, skills),
  };
}

export async function getSkillFilterOptions(
  db: Db,
  params: {
    userId: string;
    userEmail: string | undefined;
    type: SkillType | null;
    scope: SkillScope;
    workspace?: WorkspaceFilter;
  },
): Promise<
  | {
      ok: true;
      options: {
        practices: string[];
        languages: string[];
        jurisdictions: string[];
      };
    }
  | ServiceFailure
> {
  const { data, error } = await db.rpc("get_skill_filter_options", {
    p_user_id: params.userId,
    p_user_email: params.userEmail ?? null,
    p_type: params.type,
    p_scope: params.scope,
    ...workspaceRpcArg(params.workspace),
  });
  if (error) return { ok: false, error };

  const row = (data?.[0] ?? {}) as Record<string, unknown>;
  const strings = (value: unknown) =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
  return {
    ok: true,
    options: {
      practices: strings(row.practices),
      languages: strings(row.languages),
      jurisdictions: strings(row.jurisdictions),
    },
  };
}

const SKILL_IDS_PAGE_SIZE = 1000;

const SKILL_IDS_MAX_PAGES = 200;

export async function listSkillIds(
  db: Db,
  params: {
    userId: string;
    userEmail: string | undefined;
    type: string | null;
    scope: SkillScope;
    searchTerm: string | null;
    practice: string | null;
    language: string | null;
    jurisdiction: string | null;
    workspace?: WorkspaceFilter;
  },
): Promise<
  | { ok: true; ids: { id: string; user_id: string }[] }
  | ServiceFailure
> {
  const ids: { id: string; user_id: string }[] = [];
  let offset = 0;
  for (let page = 0; page < SKILL_IDS_MAX_PAGES; page += 1) {
    const rpcArgs = buildSkillIdsOverviewRpcArgs({
      ...params,
      pagination: { limit: SKILL_IDS_PAGE_SIZE, offset },
    });
    const { data, error } = await db.rpc("get_skill_ids_overview", rpcArgs);
    if (error) return { ok: false, error };
    const rows = (data ?? []) as { id: string; user_id: string }[];
    if (rows.length === 0) break;
    ids.push(...rows);
    offset += rows.length;
  }
  return { ok: true, ids };
}
