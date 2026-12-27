import React, { useEffect, useRef, useState } from "react";
import { SkillSlashCommandUI } from "@mike/ui";
import type { Skill } from "../../types";
import { deleteSkill, updateSkill } from "../../api/mikeApi";
import { Modal } from "../primitives/Modal";
import {
  ModalFieldLabel,
  ModalSelect,
  ModalTextInput,
} from "../primitives/ModalForm";
import {
  DEFAULT_SKILL_JURISDICTION,
  DEFAULT_SKILL_LANGUAGE,
  DEFAULT_SKILL_PRACTICE,
  SKILL_JURISDICTION_OPTIONS,
  SKILL_LANGUAGE_OPTIONS,
  SKILL_PRACTICE_OPTIONS,
} from "../../lib/skillMetadata";
import { reportFault } from "../../lib/notify";

function valueOrOther(
  value: string,
  options: readonly string[],
): { selected: string; custom: string } {
  return options.includes(value)
    ? { selected: value, custom: "" }
    : { selected: "Other", custom: value };
}

interface SkillDetailsModalProps {
  open: boolean;
  skill: Skill | null;
  onClose: () => void;
  onUpdated: (skill: Skill) => void;
  onDeleted: (skillId: string) => void;
  deleteConfirmOpen: boolean;
  onDeleteConfirmOpenChange: (open: boolean) => void;
}

export function SkillDetailsModal({
  open,
  skill,
  onClose,
  onUpdated,
  onDeleted,
  deleteConfirmOpen,
  onDeleteConfirmOpenChange,
}: SkillDetailsModalProps): React.ReactElement | null {
  const [title, setTitle] = useState("");
  const [language, setLanguage] = useState(DEFAULT_SKILL_LANGUAGE);
  const [customLanguage, setCustomLanguage] = useState("");
  const [practice, setPractice] = useState(DEFAULT_SKILL_PRACTICE);
  const [customPractice, setCustomPractice] = useState("");
  const [jurisdiction, setJurisdiction] = useState(
    DEFAULT_SKILL_JURISDICTION,
  );
  const [customJurisdiction, setCustomJurisdiction] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const initializedSkillIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open || !skill) {
      initializedSkillIdRef.current = null;
      return;
    }
    if (initializedSkillIdRef.current === skill.id) return;
    initializedSkillIdRef.current = skill.id;
    setTitle(skill.metadata.title);

    const nextLanguage = valueOrOther(
      skill.metadata.language || DEFAULT_SKILL_LANGUAGE,
      SKILL_LANGUAGE_OPTIONS,
    );
    setLanguage(nextLanguage.selected);
    setCustomLanguage(nextLanguage.custom);

    const nextPractice = valueOrOther(
      skill.metadata.practice || DEFAULT_SKILL_PRACTICE,
      SKILL_PRACTICE_OPTIONS,
    );
    setPractice(nextPractice.selected);
    setCustomPractice(nextPractice.custom);

    const savedJurisdiction = skill.metadata.jurisdictions?.length
      ? skill.metadata.jurisdictions.join(", ")
      : DEFAULT_SKILL_JURISDICTION;
    const nextJurisdiction = valueOrOther(
      savedJurisdiction,
      SKILL_JURISDICTION_OPTIONS,
    );
    setJurisdiction(nextJurisdiction.selected);
    setCustomJurisdiction(nextJurisdiction.custom);
    setError(null);
    setDeleting(false);
    setDeleteError(null);
  }, [open, skill]);

  useEffect(() => {
    if (deleteConfirmOpen) setDeleteError(null);
  }, [deleteConfirmOpen]);

  if (!skill) return null;

  const readOnly = skill.is_system || skill.allow_edit === false;
  const effectiveLanguage =
    language === "Other" ? customLanguage.trim() : language;
  const effectivePractice =
    practice === "Other" ? customPractice.trim() : practice;
  const effectiveJurisdiction =
    jurisdiction === "Other" ? customJurisdiction : jurisdiction;
  const jurisdictions = effectiveJurisdiction
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const initialLanguage =
    skill.metadata.language || DEFAULT_SKILL_LANGUAGE;
  const initialPractice =
    skill.metadata.practice || DEFAULT_SKILL_PRACTICE;
  const initialJurisdictions = skill.metadata.jurisdictions ?? [];
  const hasChanges =
    title.trim() !== skill.metadata.title.trim() ||
    effectiveLanguage !== initialLanguage ||
    effectivePractice !== initialPractice ||
    JSON.stringify(jurisdictions) !== JSON.stringify(initialJurisdictions);

  const handleSave = async (): Promise<void> => {
    if (readOnly || !title.trim() || saving || !hasChanges) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await updateSkill(skill.id, {
        metadata: {
          title: title.trim(),
          language: effectiveLanguage || null,
          practice: effectivePractice || null,
          jurisdictions: jurisdictions.length ? jurisdictions : null,
        },
      });
      onUpdated({
        ...skill,
        ...updated,
        metadata: { ...skill.metadata, ...updated.metadata },
      });
      onClose();
    } catch (reason) {
      setError(
        reportFault(reason, {
          fallback: "Mike couldn't save this skill. Try again.",
          operation: "skills.run",
        }).message,
      );
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (): Promise<void> => {
    if (readOnly || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteSkill(skill.id);
      onDeleted(skill.id);
      onDeleteConfirmOpenChange(false);
      onClose();
    } catch (reason) {
      setDeleteError(
        reportFault(reason, {
          fallback: "Mike couldn't delete this skill. Try again.",
          operation: "skills.run",
        }).message,
      );
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        parentLabel="Skills"
        title="View and Edit details"
        primaryAction={
          readOnly
            ? undefined
            : {
                label: saving ? "Saving…" : "Save",
                onClick: () => void handleSave(),
                disabled: !title.trim() || saving || !hasChanges,
              }
        }
      >
        <div data-modal-scroll="vertical" className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-5">
          <div className="space-y-6">
            <div>
              <ModalFieldLabel htmlFor="skill-details-title">
                Title
              </ModalFieldLabel>
              <ModalTextInput
                id="skill-details-title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="Add skill name"
                variant="minimal"
                disabled={readOnly}
              />
              <SkillSlashCommandUI title={title} />
            </div>

            <div>
              <ModalFieldLabel htmlFor="skill-details-language">
                Language
              </ModalFieldLabel>
              <ModalSelect
                id="skill-details-language"
                value={language}
                options={SKILL_LANGUAGE_OPTIONS}
                disabled={readOnly}
                onChange={(value) => {
                  setLanguage(value);
                  if (value !== "Other") setCustomLanguage("");
                }}
              />
              {language === "Other" && (
                <ModalTextInput
                  value={customLanguage}
                  onChange={(event) => setCustomLanguage(event.target.value)}
                  placeholder="Enter language…"
                  disabled={readOnly}
                  className="mt-2"
                />
              )}
            </div>

            <div>
              <ModalFieldLabel htmlFor="skill-details-practice">
                Practice area
              </ModalFieldLabel>
              <ModalSelect
                id="skill-details-practice"
                value={practice}
                options={SKILL_PRACTICE_OPTIONS}
                disabled={readOnly}
                onChange={(value) => {
                  setPractice(value);
                  if (value !== "Other") setCustomPractice("");
                }}
              />
              {practice === "Other" && (
                <ModalTextInput
                  value={customPractice}
                  onChange={(event) => setCustomPractice(event.target.value)}
                  placeholder="Enter practice area…"
                  disabled={readOnly}
                  className="mt-2"
                />
              )}
            </div>

            <div>
              <ModalFieldLabel htmlFor="skill-details-jurisdiction">
                Jurisdiction
              </ModalFieldLabel>
              <ModalSelect
                id="skill-details-jurisdiction"
                value={jurisdiction}
                options={SKILL_JURISDICTION_OPTIONS}
                disabled={readOnly}
                onChange={(value) => {
                  setJurisdiction(value);
                  if (value !== "Other") setCustomJurisdiction("");
                }}
              />
              {jurisdiction === "Other" && (
                <ModalTextInput
                  value={customJurisdiction}
                  onChange={(event) =>
                    setCustomJurisdiction(event.target.value)
                  }
                  placeholder="Enter jurisdiction…"
                  disabled={readOnly}
                  className="mt-2"
                />
              )}
            </div>

            {error && (
              <p role="alert" className="text-sm text-red-500">
                {error}
              </p>
            )}
          </div>
        </div>
      </Modal>

      <Modal
        open={deleteConfirmOpen}
        onClose={() => !deleting && onDeleteConfirmOpenChange(false)}
        parentLabel="Skills"
        title="Delete skill?"
        primaryAction={{
          label: deleting ? "Deleting…" : "Delete",
          tone: "danger",
          disabled: deleting,
          onClick: () => void handleDelete(),
        }}
        secondaryAction={{
          label: "Cancel",
          disabled: deleting,
          onClick: () => onDeleteConfirmOpenChange(false),
        }}
      >
        <div className="pb-5 text-sm leading-6 text-gray-600">
          <p>
            {skill.is_default
              ? "Deleting this default skill also permanently deletes its corresponding Quick Action. It will not be recreated automatically."
              : "This skill will be permanently deleted."}
          </p>
          {deleteError && (
            <p role="alert" className="mt-3 text-red-500">
              {deleteError}
            </p>
          )}
        </div>
      </Modal>
    </>
  );
}
