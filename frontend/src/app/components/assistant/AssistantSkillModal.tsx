"use client";

import type { Skill } from "../shared/types";
import { SkillPickerModal } from "../skills/SkillPickerModal";

interface Props {
    open: boolean;
    onClose: () => void;
    onSelect: (skill: Skill) => Promise<void> | void;
    projectName?: string;
    projectCmNumber?: string | null;
    initialSkillId?: string;
}

export function AssistantSkillModal({
    open,
    onClose,
    onSelect,
    projectName,
    projectCmNumber,
    initialSkillId,
}: Props) {
    const breadcrumbs = projectName
        ? [
              "Projects",
              `${projectName}${projectCmNumber ? ` (#${projectCmNumber})` : ""}`,
              "Assistant",
              "Add skill",
          ]
        : ["Assistant", "Add skill"];

    return (
        <SkillPickerModal
            open={open}
            onClose={onClose}
            onSelect={onSelect}
            skillType="assistant"
            breadcrumbs={breadcrumbs}
            primaryLabel="Use"
            initialSkillId={initialSkillId}
        />
    );
}
