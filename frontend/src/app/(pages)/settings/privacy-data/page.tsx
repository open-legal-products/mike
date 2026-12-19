"use client";

import { useState } from "react";
import { Download, Trash2 } from "lucide-react";
import { PillButtonUI, GlassCardUI } from "@mike/ui";
import {
  SettingsDescription,
  SettingsLabel,
} from "@/app/components/settings/SettingsText";
import { SettingsHeading } from "@/app/components/settings/SettingsHeading";
import { SettingsRow } from "@/app/components/settings/SettingsRow";
import { useChatHistoryContext } from "@/app/contexts/ChatHistoryContext";
import {
  PERSONAL_WORKSPACE,
  PERSONAL_WORKSPACE_LABEL,
  useWorkspace,
} from "@/app/contexts/WorkspaceContext";
import { useHasMultipleWorkspaces } from "@/app/hooks/useHasMultipleWorkspaces";
import { useMemberDataActions } from "@/app/hooks/useMemberDataActions";
import { EmptyState } from "@/app/components/ui/empty-state";
import { ConfirmPopup } from "@/app/components/popups/ConfirmPopup";
import {
  MfaVerificationPopup,
  needsMfaVerification,
} from "@/app/components/popups/MfaVerificationPopup";
import {
  deleteAllChats,
  deleteAllData,
  deleteAllLibrary,
  deleteAllMemories,
  deleteAllPlaybooks,
  deleteAllProjects,
  deleteAllSkills,
  deleteAllTabularReviews,
  downloadUserExport,
  getUserExportStatus,
  isMfaRequiredError,
  startUserExport,
  type BulkDeleteOutcome,
  type UserExportType,
  type WorkspaceDataOutcome,
} from "@/app/lib/mikeApi";
import { showToast } from "@mike/client";
import { notifyTabularReviewsChanged } from "@/app/lib/tabularReviewChanges";
import { notifyPlaybookRunsChanged } from "@/app/lib/playbookRunActivity";
import { notifyProjectsChanged } from "@/app/lib/projectChanges";
import { runUserExportParts } from "@/app/lib/asyncExport";
import { UserVisibleError, notifyError } from "@/app/lib/userFacingError";

type DeleteDataAction =
  | "chats"
  | "projects"
  | "library"
  | "tabular-reviews"
  | "playbooks"
  | "skills"
  | "memory"
  | "all";
type ExportDataType = Extract<
  UserExportType,
  | "chats"
  | "projects"
  | "library"
  | "tabular-reviews"
  | "playbooks"
  | "skills"
  | "memory-zip"
>;
type MfaRetryAction =
  | { kind: "export"; type: ExportDataType }
  /** "Export all": one archive the backend builds. */
  | { kind: "export-all" }
  | { kind: "delete"; action: DeleteDataAction };

const isDev = process.env.NODE_ENV !== "production";
const devLog = (...args: Parameters<typeof console.log>) => {
  if (isDev) console.log(...args);
};

/** How the rows describe the workspace in view. */
type RowContext = { personal: boolean };

type ExportRow = {
  type: ExportDataType;
  label: string;
  description: (context: RowContext) => string;
  /** Imperative, lower case: "Couldn't export your chats". */
  action: string;
  fallbackFilename: string;
};

// One row per feature. "Export everything", in a card of its own below
// them, takes everything at once.
const EXPORT_ROWS: ExportRow[] = [
  {
    type: "chats",
    label: "Export chats",
    description: () =>
      "Download assistant, Word add-in and tabular review chat history as JSON.",
    action: "export your chats",
    fallbackFilename: "mike-chat-export.json",
  },
  {
    type: "projects",
    label: "Export projects",
    description: () =>
      "Download the projects you own, with their folders, sharing, and document details and version history, as JSON.",
    action: "export your projects",
    fallbackFilename: "mike-projects-export.json",
  },
  {
    type: "library",
    label: "Export library",
    description: () =>
      "Download the files and templates in your library, with their folders and version history, as JSON.",
    action: "export your library",
    fallbackFilename: "mike-library-export.json",
  },
  {
    type: "tabular-reviews",
    label: "Export tabular reviews",
    description: () =>
      "Download all owned tabular reviews, cells, rows, sharing, and review chat records as JSON.",
    action: "export your tabular reviews",
    fallbackFilename: "mike-tabular-reviews-export.json",
  },
  {
    type: "playbooks",
    label: "Export playbooks",
    description: () =>
      "Download the playbooks you created, with their reference document details, sharing, review history and imports, as JSON.",
    action: "export your playbooks",
    fallbackFilename: "mike-playbooks-export.json",
  },
  {
    type: "skills",
    label: "Export skills",
    description: ({ personal }) =>
      personal
        ? "Download the skills you created, with their assets and sharing, and your quick actions and skill settings, as JSON."
        : "Download the skills you created, with their assets and sharing, as JSON.",
    action: "export your skills",
    fallbackFilename: "mike-skills-export.json",
  },
  {
    type: "memory-zip",
    label: "Export memory",
    description: () =>
      "Download your app memory and every project memory you can access as Markdown files in a ZIP archive.",
    action: "export your memory",
    fallbackFilename: "mike-memory-export.zip",
  },
];

type DeleteRow = {
  action: DeleteDataAction;
  label: string;
  description: (context: RowContext) => string;
  /** Imperative, lower case: "Couldn't delete your chats". */
  failure: string;
};

// "Delete everything" last, in a card of its own: it is every row above at once.
const DELETE_ROWS: DeleteRow[] = [
  {
    action: "chats",
    label: "Delete all chats",
    description: () =>
      "Permanently delete your assistant, Word add-in and tabular review chat history.",
    failure: "delete your chats",
  },
  {
    action: "projects",
    label: "Delete all projects",
    description: ({ personal }) =>
      personal
        ? "Permanently delete all projects you own, including documents, chats, and tabular reviews."
        : "Permanently delete all projects you created here, including documents, chats, and tabular reviews.",
    failure: "delete your projects",
  },
  {
    action: "library",
    label: "Delete all library files",
    description: () =>
      "Permanently delete the files, templates and folders in your library.",
    failure: "delete your library",
  },
  {
    action: "tabular-reviews",
    label: "Delete all tabular reviews",
    description: () =>
      "Permanently delete all tabular reviews you own, including cells and review chats.",
    failure: "delete your tabular reviews",
  },
  {
    action: "playbooks",
    label: "Delete all playbooks",
    description: () =>
      "Permanently delete the playbooks you created, with their review history and reference documents, and the playbook reviews you ran.",
    failure: "delete your playbooks",
  },
  {
    action: "skills",
    label: "Delete all skills",
    description: () =>
      "Permanently delete the skills you created, with their assets and quick actions.",
    failure: "delete your skills",
  },
  {
    action: "memory",
    label: "Delete all memory",
    description: ({ personal }) =>
      personal
        ? "Permanently delete your app memory and memories for private projects you created."
        : "Permanently delete your memory.",
    failure: "delete your memory",
  },
  {
    action: "all",
    label: "Delete everything",
    description: ({ personal }) =>
      personal
        ? "Permanently delete everything above at once. Your account and its settings stay."
        : "Permanently delete everything above in this workspace at once. Your membership stays.",
    failure: "delete all your data",
  },
];

const DELETE_ALL_ROW = DELETE_ROWS.find((row) => row.action === "all")!;

const DELETE_FUNCTIONS: Record<
  DeleteDataAction,
  (workspace: string) => Promise<unknown>
> = {
  chats: deleteAllChats,
  projects: deleteAllProjects,
  library: deleteAllLibrary,
  "tabular-reviews": deleteAllTabularReviews,
  playbooks: deleteAllPlaybooks,
  skills: deleteAllSkills,
  memory: deleteAllMemories,
  all: deleteAllData,
};

/** The deletions after which the open chat may be gone. */
const CLEARS_CHATS = new Set<DeleteDataAction>(["chats", "projects", "all"]);
/** The deletions after which an open list of tabular reviews may be stale. */
const CLEARS_REVIEWS = new Set<DeleteDataAction>([
  "tabular-reviews",
  "projects",
  "all",
]);
/** The deletions after which the sidebar may list playbook reviews that are gone. */
const CLEARS_PLAYBOOK_RUNS = new Set<DeleteDataAction>(["playbooks", "all"]);

function plural(count: number, noun: string, nouns = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : nouns}`;
}

type KeptOutcomes = {
  chats?: BulkDeleteOutcome;
  reviews?: BulkDeleteOutcome;
  playbooks?: BulkDeleteOutcome;
  skills?: BulkDeleteOutcome;
};

const wasWere = (count: number) => (count === 1 ? "was" : "were");

/**
 * "Delete all" deletes only what the person could delete one at a time. When
 * it left some behind, say how many and why, so a list that still shows them
 * is not mistaken for a failed delete. Library files and projects are always
 * the person's own to delete, so nothing of theirs is ever kept.
 */
function notifyKept(outcomes: KeptOutcomes): void {
  const notices: string[] = [];
  const { chats, reviews, playbooks, skills } = outcomes;
  if (chats && chats.kept > 0)
    notices.push(
      `Deleted ${plural(chats.deleted, "chat")}. ${chats.kept} ${wasWere(chats.kept)} kept because you're a viewer in ${chats.kept === 1 ? "that project" : "those projects"}, or no longer have access.`,
    );
  if (reviews && reviews.kept > 0)
    notices.push(
      `Deleted ${plural(reviews.deleted, "tabular review")}. ${reviews.kept} ${wasWere(reviews.kept)} kept because only a project's owner can delete its reviews.`,
    );
  if (playbooks && playbooks.kept > 0)
    notices.push(
      `Deleted ${plural(playbooks.deleted, "playbook or review", "playbooks and reviews")}. ${playbooks.kept} ${wasWere(playbooks.kept)} kept because you're no longer the playbook's owner.`,
    );
  if (skills && skills.kept > 0)
    notices.push(
      `Deleted ${plural(skills.deleted, "skill")}. ${skills.kept} ${wasWere(skills.kept)} kept because you're no longer ${skills.kept === 1 ? "its owner" : "their owner"}, or no longer have access.`,
    );
  if (notices.length === 0) return;
  showToast({
    tone: "info",
    title: "Some items were kept",
    message: notices.join(" "),
    durationMs: 10_000,
  });
}

/** What a finished "Delete all" left behind, by the action that ran. */
function reportKept(action: DeleteDataAction, result: unknown): void {
  const outcome = result as BulkDeleteOutcome;
  switch (action) {
    case "chats":
      return notifyKept({ chats: outcome });
    case "tabular-reviews":
      return notifyKept({ reviews: outcome });
    case "playbooks":
      return notifyKept({ playbooks: outcome });
    case "skills":
      return notifyKept({ skills: outcome });
    case "all": {
      const all = result as WorkspaceDataOutcome;
      return notifyKept({
        chats: all.chats,
        reviews: all.tabular_reviews,
        playbooks: all.playbooks,
        skills: all.skills,
      });
    }
  }
}

/**
 * The confirmation for deleting data in one workspace. Each "Delete all"
 * reaches the active workspace only. `workspaceName` is set when the person
 * has more than one workspace, and the confirmation then names it, so an
 * irreversible delete says where it lands; with only Personal there is
 * nothing to tell apart, and it names none.
 */
function deleteDataCopy(
  action: DeleteDataAction,
  personal: boolean,
  workspaceName: string | null,
): { title: string; message: string } {
  const where = workspaceName ? ` in ${workspaceName}` : "";
  const undo = "This action cannot be undone.";
  // In an organization, what a person created there may be shared.
  const shared = personal ? "" : " Colleagues lose the ones you shared.";
  switch (action) {
    case "chats":
      return {
        title: `Delete all chats${where}?`,
        message: `This will permanently delete your assistant, Word add-in and tabular review chat history${where}. ${undo}`,
      };
    case "tabular-reviews":
      return {
        title: `Delete all tabular reviews${where}?`,
        message: `This will permanently delete all tabular reviews you own${where}, including their cells and review chats. ${undo}`,
      };
    case "projects":
      return {
        title: `Delete all projects${where}?`,
        message: personal
          ? `This will permanently delete all projects you own${where}, including their documents, chats, and tabular reviews. ${undo}`
          : `This will permanently delete all projects you created${where}, including their documents, chats, and tabular reviews. Colleagues lose them too. ${undo}`,
      };
    case "library":
      return {
        title: `Delete all library files${where}?`,
        message: `This will permanently delete every file and template in your library${where}, with their folders and version history. Documents in projects and skills are not affected. ${undo}`,
      };
    case "playbooks":
      return {
        title: `Delete all playbooks${where}?`,
        message: `This will permanently delete the playbooks you created${where}, including their review history and reference documents, and the playbook reviews you ran.${shared} ${undo}`,
      };
    case "skills":
      return {
        title: `Delete all skills${where}?`,
        message: `This will permanently delete the skills you created${where}, including their assets and the quick actions that use them.${shared} ${undo}`,
      };
    case "memory":
      return {
        title: `Delete all memory${where}?`,
        message: personal
          ? `This permanently deletes your ${workspaceName ? `${workspaceName} memory` : "app memory"} and memories for private projects you created. Project collaborators will also lose those memories. Memory remains enabled and can be rebuilt from future conversations. ${undo}`
          : `This permanently deletes your memory${where}. Project memories there are not affected. Memory remains enabled and can be rebuilt from future conversations. ${undo}`,
      };
    case "all":
      return {
        title: `Delete all data${where}?`,
        message: personal
          ? `This will permanently delete your chats, projects, library, tabular reviews, playbooks, skills and memory${where}. Your account and its settings stay. Consider exporting anything you need to keep first. ${undo}`
          : `This will permanently delete your chats, the projects you created, your library, tabular reviews, playbooks, skills and memory${where}. Colleagues lose what you shared with them. Your membership stays. Consider exporting anything you need to keep first. ${undo}`,
      };
  }
}

// Exports and deletion work on the active workspace, and in an organization
// only as far as its owners allow members. Keyed by workspace, so switching
// drops a confirmation or verification still open for the old one rather
// than carrying it into the new one.
export default function PrivacyDataPage() {
  const { workspaceId, activeOrganization } = useWorkspace();
  const multipleWorkspaces = useHasMultipleWorkspaces();
  const { canExport, canDelete } = useMemberDataActions();
  const workspace = workspaceId ?? PERSONAL_WORKSPACE;
  if (!canExport && !canDelete) {
    return (
      <EmptyState
        title="Managed by your organization"
        description={`Exporting and bulk-deleting your data in ${activeOrganization?.name ?? "this organization"} is managed by its owners and is not available to members.`}
      />
    );
  }
  return (
    <PrivacyData
      key={workspace}
      workspace={workspace}
      workspaceName={
        multipleWorkspaces
          ? (activeOrganization?.name ?? PERSONAL_WORKSPACE_LABEL)
          : null
      }
      canExport={canExport}
      canDelete={canDelete}
    />
  );
}

function PrivacyData({
  workspace,
  workspaceName,
  canExport,
  canDelete,
}: {
  /** "personal" or an organization id. */
  workspace: string;
  /** The workspace's name when the person has more than one, else null. */
  workspaceName: string | null;
  canExport: boolean;
  canDelete: boolean;
}) {
  const { loadChats, setCurrentChatId } = useChatHistoryContext();
  const [pendingDeleteAction, setPendingDeleteAction] =
    useState<DeleteDataAction | null>(null);
  const [deletingAction, setDeletingAction] = useState<DeleteDataAction | null>(
    null,
  );
  const [pendingMfaAction, setPendingMfaAction] =
    useState<MfaRetryAction | null>(null);
  // Exports run independently, so several can build at once.
  const [exporting, setExporting] = useState<ReadonlySet<ExportDataType>>(
    () => new Set(),
  );
  const setExportRunning = (type: ExportDataType, running: boolean) =>
    setExporting((current) => {
      const next = new Set(current);
      if (running) next.add(type);
      else next.delete(type);
      return next;
    });
  const [isExportingAll, setIsExportingAll] = useState(false);

  const downloadBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // Exports run as durable backend jobs: schedule, poll until built, then
  // download the artifact. A double click dedupes onto the running job
  // server-side, and a build that outlives this tab can be re-downloaded by
  // clicking the button again (the poll finds the finished job).
  const EXPORT_POLL_MS = process.env.NODE_ENV === "test" ? 10 : 2000;
  const EXPORT_POLL_LIMIT = 150; // ~5 minutes
  const runAsyncExport = async (
    type: UserExportType,
    fallbackFilename: string,
  ) => {
    const { export_id } = await startUserExport(type, { workspace });
    for (let i = 0; i < EXPORT_POLL_LIMIT; i++) {
      await new Promise((resolve) => setTimeout(resolve, EXPORT_POLL_MS));
      const status = await getUserExportStatus(export_id);
      if (status.status === "failed") {
        throw new UserVisibleError(
          "Mike couldn't build the export. Try again, and contact support if it keeps happening.",
          { retryable: true },
        );
      }
      if (status.status === "done") {
        const { blob, filename } = await downloadUserExport(export_id);
        downloadBlob(blob, filename ?? status.filename ?? fallbackFilename);
        return;
      }
    }
    throw new UserVisibleError(
      "The export is taking longer than expected. It may still be building, so try again in a few minutes.",
      { retryable: true },
    );
  };

  const handleExport = async (row: ExportRow) => {
    devLog("[privacy-data/mfa] export requested", { type: row.type });
    setExportRunning(row.type, true);
    try {
      if (await needsMfaVerification()) {
        setPendingMfaAction({ kind: "export", type: row.type });
        return;
      }
      await runAsyncExport(row.type, row.fallbackFilename);
    } catch (error) {
      devLog("[privacy-data/mfa] export failed", {
        type: row.type,
        isMfaRequired: isMfaRequiredError(error),
        error,
      });
      if (isMfaRequiredError(error)) {
        setPendingMfaAction({ kind: "export", type: row.type });
        return;
      }
      notifyError(error, {
        action: row.action,
        onRetry: () => void handleExport(row),
      });
    } finally {
      setExportRunning(row.type, false);
    }
  };

  // Everything the person owns here: one archive the backend builds (every
  // export, their memory and all their files), split into numbered parts
  // only when it is very large.
  const handleExportAll = async () => {
    devLog("[privacy-data/mfa] export all requested");
    setIsExportingAll(true);
    try {
      if (await needsMfaVerification()) {
        setPendingMfaAction({ kind: "export-all" });
        return;
      }
      await runUserExportParts(
        "everything-zip",
        { workspace },
        ({ blob, filename, part, parts }) =>
          downloadBlob(
            blob,
            filename ??
              (parts > 1
                ? `mike-export-everything-part-${part}-of-${parts}.zip`
                : "mike-export-everything.zip"),
          ),
      );
    } catch (error) {
      devLog("[privacy-data/mfa] export all failed", {
        isMfaRequired: isMfaRequiredError(error),
        error,
      });
      if (isMfaRequiredError(error)) {
        setPendingMfaAction({ kind: "export-all" });
        return;
      }
      notifyError(error, {
        action: "export all your data",
        onRetry: () => void handleExportAll(),
      });
    } finally {
      setIsExportingAll(false);
    }
  };

  const handleDeleteData = async (action: DeleteDataAction) => {
    devLog("[privacy-data/mfa] delete requested", { action });
    setDeletingAction(action);
    try {
      if (await needsMfaVerification()) {
        setPendingDeleteAction(null);
        setPendingMfaAction({ kind: "delete", action });
        return;
      }
      const result = await DELETE_FUNCTIONS[action](workspace);
      if (CLEARS_CHATS.has(action)) {
        // The chat this tab had open may be one of those just deleted.
        setCurrentChatId(null);
        await loadChats();
      }
      if (CLEARS_REVIEWS.has(action)) notifyTabularReviewsChanged();
      if (CLEARS_PLAYBOOK_RUNS.has(action)) notifyPlaybookRunsChanged();
      reportKept(action, result);
      setPendingDeleteAction(null);
    } catch (error) {
      devLog("[privacy-data/mfa] delete failed", {
        action,
        isMfaRequired: isMfaRequiredError(error),
        error,
      });
      if (isMfaRequiredError(error)) {
        setPendingDeleteAction(null);
        setPendingMfaAction({ kind: "delete", action });
        return;
      }
      // A delete of several kinds may have finished some before it failed:
      // reload what may have changed, so no list shows what is gone.
      if (CLEARS_CHATS.has(action)) {
        setCurrentChatId(null);
        void loadChats();
      }
      if (CLEARS_REVIEWS.has(action)) notifyTabularReviewsChanged();
      if (CLEARS_PLAYBOOK_RUNS.has(action)) notifyPlaybookRunsChanged();
      if (action === "projects" || action === "all") notifyProjectsChanged();
      const row = DELETE_ROWS.find((candidate) => candidate.action === action);
      notifyError(error, {
        action: row?.failure ?? "delete your data",
        // Re-open the confirmation rather than deleting again from the
        // notice: this erases data permanently, so it is always the dialog
        // that starts it.
        onRetry: () => setPendingDeleteAction(action),
      });
    } finally {
      setDeletingAction(null);
    }
  };

  const handleMfaVerified = async () => {
    const pending = pendingMfaAction;
    devLog("[privacy-data/mfa] verification callback", { pending });
    setPendingMfaAction(null);
    if (!pending) return;

    if (pending.kind === "export") {
      const row = EXPORT_ROWS.find((candidate) => candidate.type === pending.type);
      if (row) await handleExport(row);
    } else if (pending.kind === "export-all") {
      await handleExportAll();
    } else {
      await handleDeleteData(pending.action);
    }
  };

  const personal = workspace === PERSONAL_WORKSPACE;
  const context: RowContext = { personal };
  const pendingDeleteCopy = pendingDeleteAction
    ? deleteDataCopy(pendingDeleteAction, personal, workspaceName)
    : null;

  return (
    <div className="space-y-8">
      {canExport && (
        <section className="space-y-3">
          <SettingsHeading id="export-data">Export data</SettingsHeading>
          <GlassCardUI>
            {EXPORT_ROWS.map((row) => {
              const running = exporting.has(row.type);
              return (
                <SettingsRow key={row.type}>
                  <div className="space-y-1">
                    <SettingsLabel>{row.label}</SettingsLabel>
                    <SettingsDescription>
                      {row.description(context)}
                    </SettingsDescription>
                  </div>
                  <PillButtonUI
                    tone="black"
                    size="sm"
                    aria-label={row.label}
                    onClick={() => void handleExport(row)}
                    disabled={running}
                    loading={running}
                    className="shrink-0"
                  >
                    <Download className="h-4 w-4 shrink-0" />
                    {running ? "Exporting..." : "Export"}
                  </PillButtonUI>
                </SettingsRow>
              );
            })}
          </GlassCardUI>
          <GlassCardUI>
            <SettingsRow>
              <div className="space-y-1">
                <SettingsLabel>Export everything</SettingsLabel>
                <SettingsDescription>
                  {personal
                    ? "Download everything you own in one ZIP archive: your account, every feature above, your memory and all your files. Mike builds it for you, which can take a few minutes."
                    : "Download everything you own in this workspace in one ZIP archive: every feature above, your memory and all your files. Mike builds it for you, which can take a few minutes."}
                </SettingsDescription>
              </div>
              <PillButtonUI
                tone="black"
                size="sm"
                aria-label="Export everything"
                onClick={() => void handleExportAll()}
                disabled={isExportingAll}
                loading={isExportingAll}
                className="shrink-0"
              >
                <Download className="h-4 w-4 shrink-0" />
                {isExportingAll ? "Exporting..." : "Export all"}
              </PillButtonUI>
            </SettingsRow>
          </GlassCardUI>
        </section>
      )}

      {canDelete && (
        <section className="space-y-3">
          <SettingsHeading id="delete-data">Delete data</SettingsHeading>
          <GlassCardUI>
            {DELETE_ROWS.filter((row) => row.action !== "all").map((row) => (
              <SettingsRow key={row.action}>
                <div className="space-y-1">
                  <SettingsLabel>{row.label}</SettingsLabel>
                  <SettingsDescription>
                    {row.description(context)}
                  </SettingsDescription>
                </div>
                <PillButtonUI
                  tone="danger"
                  size="sm"
                  aria-label={row.label}
                  onClick={() => setPendingDeleteAction(row.action)}
                  disabled={!!deletingAction}
                  loading={deletingAction === row.action}
                  className="w-full shrink-0 sm:w-auto"
                >
                  <Trash2 className="h-4 w-4 shrink-0" />
                  Delete
                </PillButtonUI>
              </SettingsRow>
            ))}
          </GlassCardUI>
          <GlassCardUI>
            <SettingsRow>
              <div className="space-y-1">
                <SettingsLabel>{DELETE_ALL_ROW.label}</SettingsLabel>
                <SettingsDescription>
                  {DELETE_ALL_ROW.description(context)}
                </SettingsDescription>
              </div>
              <PillButtonUI
                tone="danger"
                size="sm"
                aria-label={DELETE_ALL_ROW.label}
                onClick={() => setPendingDeleteAction("all")}
                disabled={!!deletingAction}
                loading={deletingAction === "all"}
                className="w-full shrink-0 sm:w-auto"
              >
                <Trash2 className="h-4 w-4 shrink-0" />
                Delete all
              </PillButtonUI>
            </SettingsRow>
          </GlassCardUI>
        </section>
      )}
      <ConfirmPopup
        open={!!pendingDeleteAction}
        title={pendingDeleteCopy?.title}
        message={pendingDeleteCopy?.message}
        confirmLabel="Delete"
        confirmVariant="danger"
        confirmStatus={deletingAction ? "loading" : "idle"}
        cancelLabel="Cancel"
        onCancel={() => {
          if (deletingAction) return;
          setPendingDeleteAction(null);
        }}
        onConfirm={() => {
          if (!pendingDeleteAction) return;
          void handleDeleteData(pendingDeleteAction);
        }}
      />
      <MfaVerificationPopup
        open={!!pendingMfaAction}
        onCancel={() => setPendingMfaAction(null)}
        onVerified={() => void handleMfaVerified()}
        title="Two-factor verification required"
        message="This action is sensitive. Enter a code from your authenticator app to continue."
      />
    </div>
  );
}
