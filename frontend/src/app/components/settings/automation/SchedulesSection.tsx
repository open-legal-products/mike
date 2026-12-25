"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Pencil, Play, Plus, Trash2 } from "lucide-react";
import { modelDisplayName } from "@mike/client";
import { GlassCardUI, PillButtonUI, ToggleSwitchUI } from "@mike/ui";
import { ModelToggle } from "@/app/components/assistant/ModelToggle";
import { Modal } from "@/app/components/modals/Modal";
import { ModalSelect } from "@/app/components/modals/ModalSelect";
import { ModalTextarea } from "@/app/components/modals/ModalTextarea";
import { ConfirmPopup } from "@/app/components/popups/ConfirmPopup";
import { SettingsHeading } from "@/app/components/settings/SettingsHeading";
import { SettingsDescription } from "@/app/components/settings/SettingsText";
import { FieldLabel, FormTextInput } from "@/app/components/ui/form-field";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { useModelApiKeys } from "@/app/hooks/useModelApiKeys";
import { useModelRouterSelections } from "@/app/hooks/useModelRouterSelections";
import { notifyRunsChanged } from "@/app/hooks/useWaitingRunCount";
import {
  createRunSchedule,
  deleteRunSchedule,
  listRunSchedules,
  runScheduleNow,
  updateRunSchedule,
  type RunSchedule,
} from "@/app/lib/mikeApi";
import { describeError, notifyError } from "@/app/lib/userFacingError";
import { SCHEDULE_PRESETS, browserTimeZone, describeCron, formatAutomationTime } from "./automationFormat";
import { SectionLoadError } from "./SectionLoadError";

const OPERATION = "settings.automation";
const CUSTOM = "custom";

export function SchedulesSection({ workspace }: { workspace: string | undefined }) {
  const [schedules, setSchedules] = useState<RunSchedule[] | null>(null);
  const [failed, setFailed] = useState(false);
  /** The schedule being edited, or "new" while one is being made. */
  const [editing, setEditing] = useState<RunSchedule | "new" | null>(null);
  const [deleting, setDeleting] = useState<RunSchedule | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [startedId, setStartedId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      setSchedules(await listRunSchedules(workspace));
    } catch (error) {
      setFailed(true);
      notifyError(error, { action: "load your schedules", operation: OPERATION });
    }
  }, [workspace]);

  useEffect(() => {
    setSchedules(null);
    void load();
  }, [load]);

  async function toggle(schedule: RunSchedule, enabled: boolean) {
    setBusyId(schedule.id);
    try {
      const updated = await updateRunSchedule(schedule.id, { enabled }, workspace);
      setSchedules((current) => current?.map((row) => (row.id === updated.id ? updated : row)) ?? null);
    } catch (error) {
      notifyError(error, { action: "change this schedule", operation: OPERATION });
    } finally {
      setBusyId(null);
    }
  }

  async function runNow(schedule: RunSchedule) {
    setBusyId(schedule.id);
    setStartedId(null);
    try {
      await runScheduleNow(schedule.id, workspace);
      setStartedId(schedule.id);
      notifyRunsChanged();
    } catch (error) {
      notifyError(error, { action: "start this schedule", operation: OPERATION });
    } finally {
      setBusyId(null);
    }
  }

  async function confirmDelete() {
    if (!deleting) return;
    const target = deleting;
    setBusyId(target.id);
    try {
      await deleteRunSchedule(target.id, workspace);
      setSchedules((current) => current?.filter((row) => row.id !== target.id) ?? null);
      setDeleting(null);
    } catch (error) {
      notifyError(error, { action: "delete this schedule", operation: OPERATION });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="space-y-3" aria-labelledby="scheduled-runs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <SettingsHeading id="scheduled-runs">Scheduled runs</SettingsHeading>
          <SettingsDescription>
            Mike answers these prompts on a schedule, each time in a new chat. Anything a run wants to do for you,
            such as sending an email, waits in that chat for your approval.
          </SettingsDescription>
        </div>
        <PillButtonUI tone="white" onClick={() => setEditing("new")}>
          <Plus aria-hidden="true" className="size-3.5" />
          New schedule
        </PillButtonUI>
      </div>
      <GlassCardUI className="divide-y divide-gray-100 p-0">
        {failed ? (
          <SectionLoadError what="your schedules" onRetry={() => void load()} />
        ) : schedules === null ? (
          <ScheduleRowSkeleton />
        ) : schedules.length === 0 ? (
          <p className="px-4 py-5 text-sm text-gray-500">No scheduled runs in this workspace.</p>
        ) : (
          schedules.map((schedule) => (
            <div key={schedule.id} className="flex flex-wrap items-start gap-3 px-4 py-3">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-sm font-medium text-gray-900 [overflow-wrap:anywhere]">{schedule.name}</p>
                <p className="text-xs text-gray-500 [overflow-wrap:anywhere]">
                  {describeCron(schedule.cron)} · {schedule.time_zone}
                </p>
                <p className="text-xs text-gray-500">
                  {schedule.enabled
                    ? `Next run: ${formatAutomationTime(schedule.next_run_at, "Not scheduled")}`
                    : "Paused"}
                  {` · Last run: ${formatAutomationTime(schedule.last_run_at)}`}
                </p>
                <p className="text-xs text-gray-500 [overflow-wrap:anywhere]">
                  Model: {schedule.model ? modelDisplayName(schedule.model) : "the one you last chose in a chat"}
                </p>
                {startedId === schedule.id && (
                  <p className="text-xs text-gray-700" role="status">
                    Started.{" "}
                    <Link
                      href="/runs"
                      className="rounded font-medium text-blue-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                    >
                      Follow it under Runs
                    </Link>
                  </p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <ToggleSwitchUI
                  checked={schedule.enabled}
                  disabled={busyId === schedule.id}
                  onCheckedChange={(enabled) => void toggle(schedule, enabled)}
                  aria-label={`Run ${schedule.name} on schedule`}
                />
                <PillButtonUI
                  tone="white"
                  size="xs"
                  disabled={busyId === schedule.id}
                  onClick={() => void runNow(schedule)}
                  aria-label={`Run ${schedule.name} now`}
                >
                  <Play aria-hidden="true" className="size-3" />
                  Run now
                </PillButtonUI>
                <PillButtonUI
                  tone="white"
                  size="icon-xs"
                  aria-label={`Edit ${schedule.name}`}
                  disabled={busyId === schedule.id}
                  onClick={() => setEditing(schedule)}
                >
                  <Pencil aria-hidden="true" className="size-3" />
                </PillButtonUI>
                <PillButtonUI
                  tone="white"
                  size="icon-xs"
                  aria-label={`Delete ${schedule.name}`}
                  disabled={busyId === schedule.id}
                  onClick={() => setDeleting(schedule)}
                >
                  <Trash2 aria-hidden="true" className="size-3" />
                </PillButtonUI>
              </div>
            </div>
          ))
        )}
      </GlassCardUI>
      {editing && (
        <ScheduleModal
          workspace={workspace}
          schedule={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(saved) => {
            setSchedules((current) => {
              const rows = current ?? [];
              return rows.some((row) => row.id === saved.id)
                ? rows.map((row) => (row.id === saved.id ? saved : row))
                : [...rows, saved];
            });
            setEditing(null);
          }}
        />
      )}
      <ConfirmPopup
        open={deleting !== null}
        title="Delete schedule?"
        message={`"${deleting?.name ?? ""}" will not run again. Its past runs and their chats stay.`}
        confirmLabel="Delete"
        confirmVariant="danger"
        confirmStatus={deleting && busyId === deleting.id ? "loading" : "idle"}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleting(null)}
      />
    </section>
  );
}

export function ScheduleRowSkeleton() {
  return (
    <div className="flex flex-wrap items-start gap-3 px-4 py-3" aria-hidden="true">
      <div className="min-w-0 flex-1 space-y-2">
        <div className="h-3.5 w-40 animate-pulse rounded bg-gray-200" />
        <div className="h-3 w-56 max-w-full animate-pulse rounded bg-gray-100" />
        <div className="h-3 w-64 max-w-full animate-pulse rounded bg-gray-100" />
        <div className="h-3 w-44 animate-pulse rounded bg-gray-100" />
      </div>
      <div className="flex items-center gap-2">
        <div className="h-5 w-9 animate-pulse rounded-full bg-gray-100" />
        <div className="h-6 w-20 animate-pulse rounded-full bg-gray-100" />
        <div className="size-6 animate-pulse rounded-full bg-gray-100" />
        <div className="size-6 animate-pulse rounded-full bg-gray-100" />
      </div>
    </div>
  );
}

const WHEN_OPTIONS = [
  ...SCHEDULE_PRESETS.map((preset) => ({ value: preset.cron, label: preset.label })),
  { value: CUSTOM, label: "Custom (cron)" },
];

const isPreset = (cron: string) => SCHEDULE_PRESETS.some((preset) => preset.cron === cron);

function ScheduleModal({
  workspace,
  schedule,
  onClose,
  onSaved,
}: {
  workspace: string | undefined;
  /** The schedule to edit; null makes a new one. */
  schedule: RunSchedule | null;
  onClose: () => void;
  onSaved: (schedule: RunSchedule) => void;
}) {
  const [name, setName] = useState(schedule?.name ?? "");
  const [prompt, setPrompt] = useState(schedule?.prompt ?? "");
  const [cron, setCron] = useState(schedule?.cron ?? SCHEDULE_PRESETS[0].cron);
  const [custom, setCustom] = useState(schedule ? !isPreset(schedule.cron) : false);
  const [timeZone, setTimeZone] = useState(schedule?.time_zone ?? browserTimeZone);
  const [model, setModel] = useState(schedule?.model ?? "");
  const [saving, setSaving] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const apiKeys = useModelApiKeys();
  const routerSelections = useModelRouterSelections();
  const { profile, loading: profileLoading } = useUserProfile();
  const formId = "schedule-form";
  const ready = name.trim() && prompt.trim() && cron.trim() && timeZone.trim();
  const action = schedule ? "save this schedule" : "create this schedule";

  async function submit() {
    if (!ready || saving) return;
    setSaving(true);
    setFieldError(null);
    const input = {
      name: name.trim(),
      prompt: prompt.trim(),
      cron: cron.trim(),
      time_zone: timeZone.trim(),
      model: model || null,
    };
    try {
      onSaved(
        schedule
          ? await updateRunSchedule(schedule.id, input, workspace)
          : await createRunSchedule(input, workspace),
      );
    } catch (error) {
      // A cron or time zone the server refuses is the form's to fix, so it
      // is said beside the fields; anything else is a failure to report.
      const described = describeError(error, { action });
      if (described.kind === "validation") setFieldError(described.message);
      else notifyError(error, { action, operation: OPERATION });
    } finally {
      setSaving(false);
    }
  }

  const clearError = () => setFieldError(null);

  return (
    <Modal
      open
      onClose={() => {
        if (!saving) onClose();
      }}
      size="md"
      className="h-auto"
      breadcrumbs={["Automation", schedule ? "Edit schedule" : "New schedule"]}
      cancelAction={{ label: "Cancel", onClick: onClose, disabled: saving }}
      primaryAction={{
        label: saving ? "Saving..." : schedule ? "Save" : "Create",
        type: "submit",
        form: formId,
        disabled: !ready || saving,
      }}
    >
      <form
        id={formId}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div>
          <FieldLabel htmlFor="schedule-name">Name</FieldLabel>
          <FormTextInput
            id="schedule-name"
            autoFocus
            maxLength={100}
            value={name}
            placeholder="Morning docket summary"
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div>
          <FieldLabel htmlFor="schedule-prompt">Prompt</FieldLabel>
          <ModalTextarea
            id="schedule-prompt"
            maxLength={20000}
            value={prompt}
            placeholder="Summarize yesterday's new filings in my matters and draft a short update."
            onChange={(event) => setPrompt(event.target.value)}
          />
        </div>
        <div>
          <FieldLabel htmlFor="schedule-when">When</FieldLabel>
          <ModalSelect
            id="schedule-when"
            value={custom ? CUSTOM : cron}
            options={WHEN_OPTIONS}
            onChange={(value) => {
              setCustom(value === CUSTOM);
              if (value !== CUSTOM) setCron(value);
              clearError();
            }}
          />
          {custom && (
            <FormTextInput
              aria-label="Cron expression"
              aria-describedby="schedule-when-help"
              className="mt-2 font-mono"
              value={cron}
              placeholder="0 8 * * 1-5"
              onChange={(event) => {
                setCron(event.target.value);
                clearError();
              }}
            />
          )}
          <p id="schedule-when-help" className="mt-1.5 text-xs text-gray-500">
            Five fields: minute, hour, day of month, month, day of week. Runs are at least 15 minutes apart.
          </p>
        </div>
        <div>
          <FieldLabel htmlFor="schedule-zone">Time zone</FieldLabel>
          <FormTextInput
            id="schedule-zone"
            value={timeZone}
            onChange={(event) => {
              setTimeZone(event.target.value);
              clearError();
            }}
          />
        </div>
        <div>
          <FieldLabel as="p">Model</FieldLabel>
          <ModelToggle
            value={model}
            onChange={setModel}
            apiKeys={apiKeys}
            apiKeysLoading={profileLoading && !profile}
            routerSelections={routerSelections}
            modalInput
          />
          <p className="mt-1.5 text-xs text-gray-500">
            {model ? (
              <button
                type="button"
                className="rounded font-medium text-blue-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                onClick={() => setModel("")}
              >
                Use the model I last chose in a chat instead
              </button>
            ) : (
              "Without one, each run uses the model you last chose in a chat."
            )}
          </p>
        </div>
        {fieldError && (
          <p role="alert" className="text-sm text-red-600">
            {fieldError}
          </p>
        )}
      </form>
    </Modal>
  );
}
