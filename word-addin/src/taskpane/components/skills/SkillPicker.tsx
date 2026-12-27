import React, { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { Skill } from "../../types";
import { Spinner } from "../../../shared/ui/spinner";
import {
  listSkills,
  updateSkill,
} from "../../api/mikeApi";
import { SkillList } from "./SkillList";
import { PageTitle } from "../primitives/PageTitle";
import { SkillAssets } from "./SkillAssets";
import { reportFault, notifyError } from "../../lib/notify";
import { useAddinWorkspace } from "../../lib/addinWorkspace";

const SkillPromptEditor = lazy(() =>
  import("./SkillPromptEditor").then((module) => ({
    default: module.SkillPromptEditor,
  }))
);

function withoutLeadingTitle(markdown: string): string {
  const value = markdown.trimStart();
  const withoutHashHeading = value.replace(/^#\s+[^\r\n]*(?:\r?\n|$)/, "");
  if (withoutHashHeading !== value) return withoutHashHeading.trimStart();
  return value
    .replace(/^[^\r\n]+\r?\n={3,}(?:\r?\n|$)/, "")
    .trimStart();
}

interface SkillPickerProps {
  selectedSkill: Skill | null;
  onSelectedSkillChange: (skill: Skill | null) => void;
}

export function SkillPicker({
  selectedSkill,
  onSelectedSkillChange,
}: SkillPickerProps): React.ReactElement {
  const { workspaceId } = useAddinWorkspace();
  const [skills, setSkills] = useState<Skill[]>([]);
  const [fetchLoading, setFetchLoading] = useState(true);
  // The failure itself is reported by the toast below, which carries Retry.
  const [fetchFailed, setFetchFailed] = useState(false);
  // Bumped by the "Retry" on the failure toast; the list has no button of
  // its own to hang a retry on.
  const [fetchAttempt, setFetchAttempt] = useState(0);
  const [search, setSearch] = useState("");
  const [promptMd, setPromptMd] = useState("");
  const [saveStatus, setSaveStatus] = useState<
    "idle" | "saving" | "saved"
  >("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const statusResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  // The latest not-yet-persisted edit, so navigating away can flush it
  // instead of silently discarding what the user typed.
  const pendingSaveRef = useRef<{
    skillId: string;
    skillMd: string;
  } | null>(null);
  // The skill the detail view is currently showing. In-flight saves
  // compare against this before touching state, so a response that lands
  // after a deselect or switch cannot navigate the user back.
  const selectedIdRef = useRef<string | null>(null);

  const flushPendingSave = (): void => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending = pendingSaveRef.current;
    pendingSaveRef.current = null;
    if (!pending) return;
    // Fire-and-forget: the detail view is going away, so there is no
    // surface left to report progress or errors on — but the edit itself
    // must still reach the server.
    void updateSkill(pending.skillId, {
      skill_md: pending.skillMd,
    }).catch(() => {
      // Deliberately silent: this is the flush of an unmounted editor's last
      // autosave. There is no longer a surface to report on, and the next
      // edit to this skill saves the full text again.
    });
  };

  useEffect(() => {
    let cancelled = false;
    listSkills("assistant", workspaceId)
      .then((all) => {
        const data = (all ?? []).filter(
          (skill) =>
            skill.metadata.type === "assistant" &&
            (skill.skill_md ?? "").trim()
        );
        if (!cancelled) setSkills(data);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setFetchFailed(true);
        notifyError(reason, {
          action: "load your skills",
          dedupeKey: "skill-list",
          page: "Skills",
          operation: "skills.run",
          onRetry: () => {
            setFetchLoading(true);
            setFetchFailed(false);
            setFetchAttempt((count) => count + 1);
          },
        });
      })
      .finally(() => {
        if (!cancelled) setFetchLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [fetchAttempt, workspaceId]);

  useEffect(() => {
    if (!selectedSkill) return;
    setSkills((current) => {
      const exists = current.some(
        (skill) => skill.id === selectedSkill.id
      );
      if (!exists) return [selectedSkill, ...current];
      return current.map((skill) =>
        skill.id === selectedSkill.id ? selectedSkill : skill
      );
    });
  }, [selectedSkill]);

  useEffect(() => {
    selectedIdRef.current = selectedSkill?.id ?? null;
    setPromptMd(
      selectedSkill
        ? withoutLeadingTitle(selectedSkill.skill_md ?? "")
        : ""
    );
    setSaveStatus("idle");
    setSaveError(null);
    return () => {
      // Runs on deselect, on switching skills, and on unmount. A debounce
      // timer still pending here holds an edit the user typed; flushing it
      // (instead of just clearing the timer) keeps navigation from being a
      // silent data-loss path.
      flushPendingSave();
      if (statusResetTimerRef.current) {
        clearTimeout(statusResetTimerRef.current);
        statusResetTimerRef.current = null;
      }
      // Cleared synchronously before any newer selection re-sets it, so an
      // in-flight save that resolves after this point sees a mismatch and
      // stays silent.
      selectedIdRef.current = null;
    };
  }, [selectedSkill?.id]);

  const readOnly =
    !!selectedSkill &&
    (selectedSkill.is_system || selectedSkill.allow_edit === false);

  const handlePromptChange = (next: string): void => {
    if (!selectedSkill || readOnly) return;
    setPromptMd(next);
    setSaveStatus("saving");
    setSaveError(null);
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    if (statusResetTimerRef.current) {
      // A stale "Saved → idle" reset must not stamp "idle" over the newer
      // "Saving…" status this edit just set.
      clearTimeout(statusResetTimerRef.current);
      statusResetTimerRef.current = null;
    }
    const skillAtChange = selectedSkill;
    pendingSaveRef.current = { skillId: skillAtChange.id, skillMd: next };
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      pendingSaveRef.current = null;
      void updateSkill(skillAtChange.id, { skill_md: next })
        .then((updated) => {
          // Bail if the user deselected or switched skills while the
          // request was in flight: onSelectedSkillChange feeds straight
          // into setSkillPageSelection in App, so resolving late would
          // re-open the detail view for a skill the user already left.
          if (selectedIdRef.current !== skillAtChange.id) return;
          onSelectedSkillChange({
            ...skillAtChange,
            ...updated,
            metadata: {
              ...skillAtChange.metadata,
              ...updated.metadata,
            },
            skill_md: updated.skill_md ?? next,
          });
          setSaveStatus("saved");
          statusResetTimerRef.current = setTimeout(() => {
            statusResetTimerRef.current = null;
            setSaveStatus("idle");
          }, 2000);
        })
        .catch((reason: unknown) => {
          if (selectedIdRef.current !== skillAtChange.id) return;
          setSaveStatus("idle");
          setSaveError(
            reportFault(reason, {
              fallback:
                "Mike couldn't save these instructions. Try again.",
              operation: "skills.run",
            }).message
          );
        });
    }, 800);
  };

  const openSkill = (skill: Skill): void => {
    // Populate the prompt before mounting the already-loaded editor. Waiting
    // for the selected-skill effect leaves one render where a revisited
    // skill can initialize Tiptap with an empty document.
    setPromptMd(withoutLeadingTitle(skill.skill_md ?? ""));
    onSelectedSkillChange(skill);
  };

  if (!selectedSkill) {
    return (
      <div
        data-testid="skills-full-screen"
        className="flex h-full min-h-0 flex-col overflow-hidden p-3 @sm:p-4"
      >
        <PageTitle
          data-testid="skills-page-title"
          className="mb-3 px-1"
        >
          Skills
        </PageTitle>
        <SkillList
          skills={skills}
          search={search}
          onSearchChange={setSearch}
          onSelect={openSkill}
          loading={fetchLoading}
          loadFailed={fetchFailed}
          emptyMessage="No skills found."
        />
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden p-3 @sm:p-4">
      <div className="flex min-w-0 shrink-0 items-center gap-3 px-1">
        <PageTitle
          data-testid="skill-detail-title"
          className="min-w-0 flex-1 truncate"
        >
          {selectedSkill.metadata.title}
        </PageTitle>
        <span
          aria-live="polite"
          className={`shrink-0 text-[11px] ${
            saveError ? "text-red-500" : "text-gray-400"
          }`}
        >
          {saveError ??
            (saveStatus === "saving"
              ? "Saving…"
              : saveStatus === "saved"
                ? "Saved"
                : "")}
        </span>
      </div>

      <div className="mt-3 flex min-h-0 flex-1 flex-col">
        <section
          data-testid="skill-md-content"
          className="min-h-0 flex-1"
        >
          <div
            data-testid="skill-md-body"
            className="h-full min-h-0 break-words font-sans text-sm leading-relaxed text-gray-700"
          >
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center">
                  <Spinner label="Loading editor…" />
                </div>
              }
            >
              <SkillPromptEditor
                value={promptMd}
                onChange={readOnly ? undefined : handlePromptChange}
                readOnly={readOnly}
              />
            </Suspense>
          </div>
        </section>
        <SkillAssets
          skillId={selectedSkill.id}
          readOnly={readOnly}
        />
      </div>
    </div>
  );
}
