import React, { useEffect, useState } from "react";
import type { Skill } from "../../types";
import { listSkills } from "../../api/mikeApi";
import { Modal } from "../primitives/Modal";
import { SkillList } from "./SkillList";
import { reportFault } from "../../lib/notify";
import { useAddinWorkspace } from "../../lib/addinWorkspace";

interface SkillModalProps {
  open: boolean;
  onClose: () => void;
  onSelect: (skill: Skill) => void;
  initialSkillId?: string;
}

export function SkillModal({
  open,
  onClose,
  onSelect,
  initialSkillId,
}: SkillModalProps): React.ReactElement | null {
  const { workspaceId } = useAddinWorkspace();
  const [skills, setSkills] = useState<Skill[]>([]);
  const [selectedId, setSelectedId] = useState(initialSkillId ?? "");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSearch("");
    setSelectedId(initialSkillId ?? "");
    listSkills("assistant", workspaceId)
      .then((items) => {
        if (cancelled) return;
        setSkills(
          (items ?? []).filter((item) => item.metadata.type === "assistant")
        );
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setSkills([]);
        setError(
          reportFault(reason, {
            fallback: "Mike couldn't load your skills. Try again.",
            operation: "skills.run",
          }).message
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [initialSkillId, open, workspaceId]);

  const selected = skills.find((skill) => skill.id === selectedId);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Add skill"
      primaryAction={{
        label: "Use",
        disabled: !selected || !(selected.skill_md ?? "").trim(),
        onClick: () => {
          if (!selected || !(selected.skill_md ?? "").trim()) return;
          onSelect(selected);
          onClose();
        },
      }}
    >
      <SkillList
        skills={skills}
        search={search}
        onSearchChange={setSearch}
        loading={loading}
        error={error}
        selectedId={selectedId}
        onSelect={(skill) =>
          setSelectedId(skill.id === selectedId ? "" : skill.id)
        }
      />
    </Modal>
  );
}
