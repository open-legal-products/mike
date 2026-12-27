"use client";

import { useEffect, useRef } from "react";
import type { Skill } from "../shared/types";
import { skillSlashCommand } from "./skillSlashCommands";
import { LIQUID_GLASS_TRANSLUCENT_CLASS } from "@/app/components/ui/liquid-surface";

export const SKILL_SLASH_MENU_ID = "skill-slash-menu";

interface Props {
    skills: Skill[];
    activeIndex: number;
    onSelect: (skill: Skill) => void;
}

export function SkillSlashMenu({ skills, activeIndex, onSelect }: Props) {
    const activeOptionRef = useRef<HTMLButtonElement>(null);

    useEffect(() => {
        activeOptionRef.current?.scrollIntoView?.({ block: "nearest" });
    }, [activeIndex]);

    if (skills.length === 0) return null;

    return (
        <div
            id={SKILL_SLASH_MENU_ID}
            role="listbox"
            aria-label="Skill commands"
            className={`absolute bottom-full left-0 mb-1.5 grid max-h-64 w-full gap-1 overflow-y-auto rounded-[18px] p-1 overscroll-contain md:rounded-[22px] ${LIQUID_GLASS_TRANSLUCENT_CLASS}`}
        >
            {skills.map((skill, index) => {
                const trigger = skillSlashCommand(skill);
                if (!trigger) return null;
                const active = index === activeIndex;
                return (
                    <button
                        ref={active ? activeOptionRef : undefined}
                        key={skill.id}
                        id={`${SKILL_SLASH_MENU_ID}-${index}`}
                        type="button"
                        role="option"
                        aria-label={`${trigger} ${skill.metadata.title}`}
                        aria-selected={active}
                        onClick={() => onSelect(skill)}
                        className={`theme-dropdown-item flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors ${
                            active
                                ? "theme-dropdown-selected text-gray-900"
                                : "text-gray-700"
                        }`}
                    >
                        <span className="font-medium text-gray-900">
                            {trigger}
                        </span>
                        <span className="truncate text-gray-500">
                            {skill.metadata.title}
                        </span>
                    </button>
                );
            })}
        </div>
    );
}
