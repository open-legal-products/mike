import { selectAllByKey, selectInBatches } from "./batchedQuery";
import type { Db } from "./supabase";

export type SkillCatalogContributor = {
  name: string;
  organisation: string | null;
  role: string | null;
  linkedin: string | null;
};

export type SkillCatalogColumn = {
  index: number;
  name: string;
  format?: string;
  prompt: string;
  tags?: string[];
};

export type SkillCatalogRow = {
  id: string;
  skill_key: string;
  distribution: "default" | "addon";
  version: string | null;
  title: string;
  description: string | null;
  type: "assistant" | "tabular";
  prompt_md: string | null;
  columns_config: SkillCatalogColumn[] | null;
  contributors: SkillCatalogContributor[] | null;
  language: string | null;
  practice: string | null;
  jurisdictions: string[] | null;
  pack_key: string | null;
  pack_title: string | null;
  pack_description: string | null;
  pack_version: string | null;
  source_commit: string | null;
  content_hash: string;
  active: boolean;
  created_at: string;
  updated_at: string;
};

export type LegacyCatalogSkill = {
  id: string;
  user_id: null;
  is_system: true;
  created_at: string;
  metadata: {
    name: string;
    title: string;
    description: string;
    type: "assistant" | "tabular";
    contributors: SkillCatalogContributor[];
    language: string;
    version: string;
    practice: string | null;
    jurisdictions: string[] | null;
  };
  skill_md: string | null;
  columns_config: SkillCatalogColumn[] | null;
  assets: [];
  pack: {
    key: string;
    title: string;
    description: string;
    version: string;
  } | null;
};

export function catalogSkillId(skillKey: string): string {
  return `builtin-${skillKey}`;
}

export function catalogKeyFromSkillId(skillId: string): string | null {
  const match = skillId.match(/^builtin-([a-z0-9]+(?:-[a-z0-9]+)*)$/);
  return match?.[1] ?? null;
}

export function catalogSkillToLegacy(
  skill: SkillCatalogRow,
): LegacyCatalogSkill {
  return {
    id: catalogSkillId(skill.skill_key),
    user_id: null,
    is_system: true,
    created_at: skill.created_at,
    metadata: {
      name: skill.skill_key,
      title: skill.title,
      description: skill.description ?? "",
      type: skill.type,
      contributors: skill.contributors ?? [],
      language: skill.language ?? "English",
      version: skill.version ?? "",
      practice: skill.practice,
      jurisdictions: skill.jurisdictions,
    },
    skill_md: skill.prompt_md,
    columns_config: skill.columns_config,
    // Asset bytes live in object storage. The compatibility endpoint has
    // never been the import path; current clients use /skill-addons.
    assets: [],
    pack: skill.pack_key
      ? {
          key: skill.pack_key,
          title: skill.pack_title ?? skill.pack_key,
          description: skill.pack_description ?? "",
          version: skill.pack_version ?? "",
        }
      : null,
  };
}

export async function findCatalogSkill(
  skillId: string,
  db: Db,
): Promise<SkillCatalogRow | null> {
  const skillKey = catalogKeyFromSkillId(skillId);
  if (!skillKey) return null;
  const { data, error } = await db
    .from("mike_skills")
    .select("*")
    .eq("skill_key", skillKey)
    .order("active", { ascending: false })
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return (data as SkillCatalogRow | null) ?? null;
}

export async function listActiveCatalogSkills(
  db: Db,
  filters: {
    type?: "assistant" | "tabular" | null;
    distribution?: "default" | "addon" | null;
  } = {},
): Promise<SkillCatalogRow[]> {
  let query = db.from("mike_skills").select("*").eq("active", true);
  if (filters.type) query = query.eq("type", filters.type);
  if (filters.distribution) {
    query = query.eq("distribution", filters.distribution);
  }
  const { data, error } = await query.order("title", { ascending: true });
  if (error) throw error;
  return (data ?? []) as SkillCatalogRow[];
}

type AssistantCatalogPrompt = {
  id: string;
  skill_key: string;
  title: string;
  prompt_md: string | null;
};
const promptsByDb = new WeakMap<Db, Map<string, AssistantCatalogPrompt>>();
const pendingPromptsByDb = new WeakMap<Db, Map<string, Promise<AssistantCatalogPrompt | undefined>>>();

/** Each catalog version has a distinct id for its content hash. Read the current
 * membership each turn, then load only bodies not present in the previous catalog. */
export async function activeAssistantPrompts(db: Db): Promise<AssistantCatalogPrompt[]> {
  const active = await selectAllByKey<{ id: string }>("active assistant skills", () =>
    db.from("mike_skills").select("id").eq("active", true).eq("type", "assistant"),
  );
  const promptCache = promptsByDb.get(db) ?? new Map<string, AssistantCatalogPrompt>();
  promptsByDb.set(db, promptCache);
  const pending = pendingPromptsByDb.get(db) ?? new Map<string, Promise<AssistantCatalogPrompt | undefined>>();
  pendingPromptsByDb.set(db, pending);
  const missing = active.filter(row => !promptCache.has(row.id) && !pending.has(row.id));
  if (missing.length) {
    const loading = selectInBatches<AssistantCatalogPrompt>(
      "assistant skill prompts",
      missing.map(row => row.id),
      batch => db.from("mike_skills").select("id,skill_key,title,prompt_md").in("id", batch),
    );
    for (const { id } of missing) {
      pending.set(id, loading.then(rows => rows.find(row => row.id === id))
        .finally(() => pending.delete(id)));
    }
  }
  // Each caller checks membership independently but shares cold body reads.
  // Rejected promises are removed so the next turn can retry.
  const loaded = await Promise.all(active.map(({ id }) => promptCache.get(id) ?? pending.get(id)));
  const current = loaded.filter((row): row is AssistantCatalogPrompt => row !== undefined);
  promptCache.clear();
  for (const row of current) promptCache.set(row.id, row);
  return current;
}

// Installation markers make the database function a no-op after a user's
// first successful install. The process-local cache avoids even that RPC on
// each skill list, Quick Action list, and chat message.
const ensuredDefaultUsers = new Set<string>();

export function resetEnsuredDefaultUsersForTests(): void {
  ensuredDefaultUsers.clear();
}

export async function ensureDefaultSkills(
  userId: string,
  db: Db,
): Promise<number> {
  if (ensuredDefaultUsers.has(userId)) return 0;
  const { data, error } = await db.rpc("install_missing_default_skills", {
    p_user_id: userId,
  });
  if (error) throw error;
  ensuredDefaultUsers.add(userId);
  return typeof data === "number" ? data : 0;
}
