import React, { useMemo } from "react";
import type { Skill } from "../../types";
import { PickerList } from "../primitives/PickerList";

interface SkillListProps {
  skills: Skill[];
  search: string;
  onSearchChange: (search: string) => void;
  onSelect: (skill: Skill) => void;
  loading?: boolean;
  error?: string | null;
  /**
   * The load failed and a toast already says so (with Retry): show no list
   * and no "nothing found" copy, which would claim there are no skills.
   */
  loadFailed?: boolean;
  selectedId?: string;
  emptyMessage?: string;
}

export function SkillList({
  skills,
  onSelect,
  emptyMessage = "No assistant skills found",
  ...listProps
}: SkillListProps): React.ReactElement {
  const items = useMemo(
    () =>
      skills.map((skill) => ({
        id: skill.id,
        title: skill.metadata.title,
        meta: skill.metadata.practice,
        // A skill with no prompt has nothing to run.
        disabled: !(skill.skill_md ?? "").trim(),
      })),
    [skills],
  );

  return (
    <PickerList
      {...listProps}
      items={items}
      emptyMessage={emptyMessage}
      searchPlaceholder="Search skills..."
      loadingLabel="Loading skills…"
      onSelect={(id) => {
        const skill = skills.find((item) => item.id === id);
        if (skill) onSelect(skill);
      }}
    />
  );
}
