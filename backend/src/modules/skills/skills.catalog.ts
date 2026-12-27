// skills catalog — implementation behind the module facade.
import { selectInBatches } from "../../lib/batchedQuery";
import { type Db } from "../../lib/supabase";
import { catalogSkillToLegacy, ensureDefaultSkills, findCatalogSkill, listActiveCatalogSkills, type LegacyCatalogSkill } from "../../lib/skillCatalog";
import { SkillType, ServiceFailure } from "./skills.types";
import { withSystemSkillAccess } from "./skills.serialization";

// The built-in skills now live in the `mike_skills` catalog table
// rather than a compiled-in constant, so the lookup is a query and the
// catalog row is projected back into the legacy system-skill shape.
export async function findSystemSkill(
  db: Db,
  skillId: string,
): Promise<LegacyCatalogSkill | null> {
  const catalogSkill = await findCatalogSkill(skillId, db);
  return catalogSkill ? catalogSkillToLegacy(catalogSkill) : null;
}

// Retained as a compatibility listing for older clients. The restructured
// Skills page no longer exposes a System tab; non-default catalog entries
// are presented through /skill-addons instead.
export async function listSystemSkills(
  db: Db,
  skillType: SkillType | null,
) {
  const catalog = await listActiveCatalogSkills(db, { type: skillType });
  return catalog.map(catalogSkillToLegacy).map(withSystemSkillAccess);
}

export async function markDefaultSkills<T extends { id: string }>(
  db: Db,
  userId: string,
  skills: T[],
): Promise<Array<T & { is_default: boolean; default_key: string | null }>> {
  if (skills.length === 0) return [];
  const data = await selectInBatches<{ skill_id: string | null; default_key: string | null }>(
    "default skill lookup",
    skills.map((skill) => skill.id),
    (batch) =>
      db
        .from("default_skill_installations")
        .select("skill_id, default_key")
        .eq("user_id", userId)
        .in("skill_id", batch),
  );
  const defaultKeyBySkillId = new Map(
    data.flatMap((row) =>
      row.skill_id && row.default_key
        ? [[row.skill_id, row.default_key] as const]
        : [],
    ),
  );
  return skills.map((skill) => ({
    ...skill,
    is_default: defaultKeyBySkillId.has(skill.id),
    default_key: defaultKeyBySkillId.get(skill.id) ?? null,
  }));
}

// Installs any missing default catalog skills for the user (cached
// per-process inside ensureDefaultSkills, so repeat calls are cheap).
// The raw error is handed back so the route can log it and answer with the
// opaque internal-error body instead of leaking the driver's message.
export async function ensureDefaultsInstalled(
  db: Db,
  userId: string,
): Promise<ServiceFailure | { ok: true }> {
  try {
    await ensureDefaultSkills(userId, db);
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}
