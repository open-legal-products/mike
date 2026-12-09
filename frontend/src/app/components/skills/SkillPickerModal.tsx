"use client";

import { useDocumentWorkspace } from "@/app/contexts/WorkspaceContext";
import { useWorkspaceIdentity } from "@/app/hooks/useWorkspaceIdentity";

import { useEffect, useState, type ReactNode } from "react";
import { listSkills } from "@/app/lib/mikeApi";
import { Modal } from "../modals/Modal";
import type { Skill } from "../shared/types";
import { SkillPickerContent } from "./SkillPickerContent";

const isDev = process.env.NODE_ENV !== "production";
const devLog = (...args: Parameters<typeof console.log>) => {
    if (isDev) console.log(...args);
};

interface SkillPickerModalProps {
    open: boolean;
    onClose: () => void;
    onSelect: (skill: Skill) => Promise<void> | void;
    skillType: Skill["metadata"]["type"];
    breadcrumbs: ReactNode[];
    primaryLabel?: string;
    selectingLabel?: string;
    selecting?: boolean;
    closeOnSelect?: boolean;
    initialSkillId?: string;
    disabledSkill?: (skill: Skill) => boolean;
}

function SkillPickerModalForWorkspace({
    open,
    onClose,
    onSelect,
    skillType,
    breadcrumbs,
    primaryLabel = "Use",
    selectingLabel,
    selecting = false,
    closeOnSelect = true,
    initialSkillId,
    disabledSkill,
}: SkillPickerModalProps) {
    const workspace = useDocumentWorkspace();
    const [skills, setSkills] = useState<Skill[]>([]);
    const [loading, setLoading] = useState(false);
    const [selected, setSelected] = useState<Skill | null>(null);
    const [search, setSearch] = useState("");

    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        const frame = requestAnimationFrame(() => {
            if (cancelled) return;
            setSkills([]);
            setLoading(true);
            setSelected(null);
            setSearch("");
        });

        listSkills(skillType, workspace ?? "personal")
            .then((skills) => {
                if (cancelled) return;
                devLog("[skills/ui:picker] loaded", {
                    skillType,
                    skillCount: skills.length,
                    systemCount: skills.filter((skill) => skill.is_system)
                        .length,
                    sample: skills.slice(0, 5).map((skill) => ({
                        id: skill.id,
                        title: skill.metadata.title,
                        type: skill.metadata.type,
                        user_id: skill.user_id,
                        is_system: skill.is_system,
                        is_owner: skill.is_owner,
                    })),
                });
                setSkills(skills);
                if (initialSkillId) {
                    setSelected(
                        skills.find(
                            (skill) => skill.id === initialSkillId,
                        ) ?? null,
                    );
                }
            })
            .catch((error) => {
                if (cancelled) return;
                devLog("[skills/ui:picker] failed", {
                    skillType,
                    error,
                });
                setSkills([]);
                setSelected(null);
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });

        return () => {
            cancelled = true;
            cancelAnimationFrame(frame);
        };
    }, [initialSkillId, open, skillType, workspace]);

    if (!open) return null;

    const selectionDisabled =
        !selected || selecting || (selected && disabledSkill?.(selected));
    const resolvedPrimaryLabel =
        selecting && selectingLabel ? selectingLabel : primaryLabel;

    function handleClose() {
        setSelected(null);
        setSearch("");
        onClose();
    }

    async function handleSelect() {
        if (!selected || selectionDisabled) return;
        await onSelect(selected);
        if (closeOnSelect) handleClose();
    }

    return (
        <Modal
            open={open}
            onClose={handleClose}
            size={selected ? "xl" : "lg"}
            breadcrumbs={breadcrumbs}
            primaryAction={{
                label: resolvedPrimaryLabel,
                onClick: () => void handleSelect(),
                disabled: selectionDisabled,
            }}
        >
            <SkillPickerContent
                skills={skills}
                selected={selected}
                onSelect={setSelected}
                search={search}
                onSearchChange={setSearch}
                loading={loading}
                previewLoading={loading}
                skillType={skillType}
                previewMode={skillType === "tabular" ? "columns" : "prompt"}
                disabledSkill={disabledSkill}
            />
        </Modal>
    );
}

export function SkillPickerModal(props: SkillPickerModalProps) {
    const identity = useWorkspaceIdentity();
    return <SkillPickerModalForWorkspace key={identity} {...props} />;
}
