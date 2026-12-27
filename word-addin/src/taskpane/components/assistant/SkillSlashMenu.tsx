import React, { useEffect, useRef } from "react";
import type { Skill } from "../../types";
import { skillSlashCommandFromTitle } from "@mike/ui";

export const WORD_SKILL_SLASH_MENU_ID = "word-skill-slash-menu";

export function SkillSlashMenu({
  skills,
  activeIndex,
  onSelect,
}: {
  skills: Skill[];
  activeIndex: number;
  onSelect: (skill: Skill) => void;
}): React.ReactElement | null {
  const activeOptionRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    activeOptionRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex]);

  if (skills.length === 0) return null;

  return (
    <div
      id={WORD_SKILL_SLASH_MENU_ID}
      role="listbox"
      aria-label="Skill commands"
      className="liquid-glass-translucent absolute bottom-full left-0 z-10 mb-1.5 grid max-h-56 w-full gap-1 overflow-y-auto rounded-[18px] p-1 overscroll-contain"
    >
      {skills.map((skill, index) => {
        const command = skillSlashCommandFromTitle(skill.metadata.title);
        if (!command) return null;
        const active = index === activeIndex;
        return (
          <button
            ref={active ? activeOptionRef : undefined}
            key={skill.id}
            id={`${WORD_SKILL_SLASH_MENU_ID}-${index}`}
            type="button"
            role="option"
            aria-label={`${command} ${skill.metadata.title}`}
            aria-selected={active}
            onClick={() => onSelect(skill)}
            className={`theme-dropdown-item flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors ${
              active
                ? "theme-dropdown-selected text-gray-900"
                : "text-gray-700"
            }`}
          >
            <span className="font-medium text-gray-900">{command}</span>
            <span className="truncate text-gray-500">
              {skill.metadata.title}
            </span>
          </button>
        );
      })}
    </div>
  );
}
