import type { Skill } from "../shared/types";

export function skillDetailPath(
    skill: Pick<Skill, "id" | "metadata">,
) {
    return skill.metadata.type === "assistant"
        ? `/skills/assistant/${skill.id}`
        : `/skills/tabular-review/${skill.id}`;
}
