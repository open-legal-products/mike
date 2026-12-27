import type { Skill } from "../shared/types";
import {
    slashCommandQueryFromValue,
    withoutSlashCommand,
    skillSlashCommandFromTitle,
} from "@mike/ui";

export { withoutSlashCommand };

export function skillSlashCommand(skill: Skill): string | null {
    return skillSlashCommandFromTitle(skill.metadata.title);
}

export function slashCommandQuery(value: string): string | null {
    return slashCommandQueryFromValue(value);
}

export function matchingSlashSkills(
    skills: Skill[],
    query: string | null,
): Skill[] {
    if (query === null) return [];
    return skills.filter((skill) =>
        skillSlashCommand(skill)?.startsWith(query),
    );
}

export function exactSlashSkill(
    skills: Skill[],
    query: string,
): Skill | undefined {
    const normalized = query.toLowerCase();
    return skills.find(
        (skill) => skillSlashCommand(skill) === normalized,
    );
}
