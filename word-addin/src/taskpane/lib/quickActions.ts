import type { QuickAction } from "../types";

export function quickActionDisplayName(
  action: Pick<QuickAction, "name" | "skill">,
): string {
  return action.name?.trim() || action.skill.title;
}

export function isWordQuickActionSkill(
  skill: { default_key?: string | null; metadata: { title: string } },
): boolean {
  if (skill.default_key) return skill.default_key !== "compare-documents";
  return skill.metadata.title.trim().toLowerCase() !== "compare documents";
}
