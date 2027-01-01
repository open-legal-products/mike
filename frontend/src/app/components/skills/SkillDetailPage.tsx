"use client";

import { SelectionActionsMenu } from "@/app/components/shared/SelectionActionsMenu";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
} from "react";
import { useRouter, useSearchParams } from "next/navigation";
import dynamic from "next/dynamic";
import {
  Check,
  Download,
  Globe,
  Pencil,
  Play,
  Plus,
  Trash2,
  Users,
} from "lucide-react";
import {
  deleteSkillShare,
  deleteSkill,
  getSkill,
  getSkillPeople,
  listSkillShares,
  shareSkill,
  updateSkill,
  type ProjectPeople,
} from "@/app/lib/mikeApi";
import { can, roleFromLoaded } from "@/app/lib/permissions";
import { reportFault,
  userFacingApiError,
  type Operation,
} from "@/app/lib/userFacingError";
import { useAssignLatest, useLatestRef } from "@/app/hooks/useLatestRef";
import { UseSkillModal } from "@/app/components/skills/UseSkillModal";
import { SkillEditColumnModal } from "@/app/components/skills/SkillEditColumnModal";
import { SkillColumnViewModal } from "@/app/components/skills/SkillColumnViewModal";
import { AddColumnModal } from "@/app/components/tabular/AddColumnModal";
import type {
  ColumnConfig,
  Document,
  Skill,
} from "@/app/components/shared/types";
import {
  formatIcon,
  formatIconClassName,
  formatLabel,
} from "@/app/components/tabular/columnFormat";
import { ConfirmPopup } from "@/app/components/popups/ConfirmPopup";
import {
  HeaderActionsMenu,
  type HeaderActionsMenuItem,
} from "@/app/components/shared/HeaderActionsMenu";
import { AccessModal } from "@/app/components/sharing";
import { DESKTOP } from "@/app/lib/target";
import { AddDocumentsModal } from "@/app/components/modals/AddDocumentsModal";
import { OpenSourceSkillModal } from "@/app/components/skills/OpenSourceSkillModal";
import { PageHeader } from "@/app/components/shared/PageHeader";
import { OpenPage } from "@/app/components/shared/PageSheet";
import { EmptyState } from "@/app/components/ui/empty-state";
import { PillButtonUI, TabPillButtonUI } from "@mike/ui";
import {
  EDITOR_SURFACE_CLASS,
} from "@/app/components/ui/liquid-surface";
import { NewSkillModal } from "@/app/components/skills/NewSkillModal";
import { TabularReviewSkeuoIcon } from "@/app/components/shared/AppSidebarSkeuoIcons";
import {
  TABLE_CHECKBOX_CLASS,
  SkeletonCheckbox,
  SkeletonLine,
  TableBody,
  TableCell,
  TableEmptyState,
  TableHeaderCell,
  TableHeaderRow,
  TablePrimaryCell,
  TableRow,
  TableScrollArea,
  TableStickyCell,
  selectedIdsAfterRangeClick,
  selectedIdsAfterShiftClick,
} from "@/app/components/shared/TablePrimitive";
import { TableToolbar } from "@/app/components/shared/TableToolbar";
import { RowActions, RowActionMenuItems } from "@/app/components/shared/RowActions";
import { TRExpandedCellSurface } from "@/app/components/tabular/TRExpandedCellSurface";
import { UploadOverlay } from "@/app/components/assistant/UploadOverlay";
import { DocumentUploadMenu } from "@/app/components/shared/DocumentUploadMenu";
import { useAuth } from "@/app/contexts/AuthContext";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { DocumentWorkspaceScope } from "@/app/contexts/WorkspaceContext";
import { useItemWorkspace } from "@/app/hooks/useItemWorkspace";
import { useQueryParamTab } from "@/app/hooks/useQueryParamTab";
import {
  describeError,
  isAbortError,
  notifyError,
} from "@/app/lib/userFacingError";
import { downloadSkillZip } from "./skillZipExport";
import { SkillAssets, type SkillAssetsHandle } from "./SkillAssets";
// dynamic import keeps Tiptap (browser-only) out of the SSR bundle
const MarkdownEditor = dynamic(
  () =>
    import("@/app/components/ui/markdown-editor").then((m) => ({
      default: m.MarkdownEditor,
    })),
  { ssr: false },
);

interface Props {
  id: string;
  skillType: Skill["metadata"]["type"];
}

type SaveStatus = "idle" | "saving" | "saved" | "error";
type DeleteStatus = "idle" | "loading" | "complete";
type AssistantTab = "prompt" | "assets";
type SkillShare = Awaited<ReturnType<typeof listSkillShares>>[number];

const NAME_COL_W = "w-[332px] shrink-0";
const PROMPT_COL_W = "min-w-[240px] max-w-[360px] flex-1";
const PROMPT_HEADER_WITH_ACTIONS_W = "min-w-[272px] max-w-[392px] flex-1 pr-8";
// The second name is the one this setting had before workflows became skills.
const SKILL_CONTRIBUTIONS_ENABLED =
  (process.env.NEXT_PUBLIC_SKILL_CONTRIBUTIONS_ENABLED ??
    process.env.NEXT_PUBLIC_WORKFLOW_CONTRIBUTIONS_ENABLED) === "true";
const ASSISTANT_TABS: readonly AssistantTab[] = ["prompt", "assets"];

// The prompt editor's card: its edges line up with the page's title on the
// left and the header's buttons on the right.
const PROMPT_EDITOR_WRAPPER_CLASS =
  "mx-3 mb-2 min-h-0 min-w-0 flex-1 md:mb-3";

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
export function SkillDetailPage({ id, skillType }: Props) {
  // Every failure on this screen belongs to the skill it edits.
  const skillOperation: Operation = "skills.run";
  const router = useRouter();
  const { user } = useAuth();
  const { profile } = useUserProfile();
  const [skill, setSkill] = useState<Skill | null>(null);
  // Opening a skill opens its workspace. A built-in one belongs to none.
  useItemWorkspace(
    skill?.id,
    skill && !skill.is_system ? (skill.org_id ?? null) : undefined,
  );
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  // A load that failed for a reason other than "this does not exist". The
  // screen must not claim the skill is missing when the request never
  // arrived.
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  // Setters only, so a stale closure is harmless here.
  const retryLoad = useCallback(() => {
    // Without this the screen falls through to "Skill not found." until
    // the retry answers.
    setLoading(true);
    setLoadFailed(false);
    setReloadToken((token) => token + 1);
  }, []);
  const lastColumnsAttemptRef = useRef<ColumnConfig[] | null>(null);

  const skillRole = roleFromLoaded(skill);
  const readOnly =
    skill?.is_system === true || skill?.allow_edit === false || !can(skillRole, "content.edit");
  const canManageAccess = can(skillRole, "access.manage");
  const canShare = !DESKTOP && canManageAccess;
  const canOpenSource =
    SKILL_CONTRIBUTIONS_ENABLED &&
    canManageAccess &&
    skill?.is_system !== true;

  // Editor state
  const [promptMd, setPromptMd] = useState("");
  const promptMdRef = useLatestRef(promptMd);
  const [columns, setColumns] = useState<ColumnConfig[]>([]);
  const [assetsUploading, setAssetsUploading] = useState(false);
  const [assetsSelected, setAssetsSelected] = useState(false);
  const [assetActionsSlot, setAssetActionsSlot] =
    useState<HTMLElement | null>(null);
  const [draggingAssets, setDraggingAssets] = useState(false);
  const [addSavedAssetsOpen, setAddSavedAssetsOpen] = useState(false);
  const assetsRef = useRef<SkillAssetsHandle>(null);
  const pendingAssetsRef = useRef<File[] | null>(null);
  const searchParams = useSearchParams();
  const [assistantTab, setAssistantTab] = useQueryParamTab(
    ASSISTANT_TABS,
    "prompt",
    false,
    skillType === "assistant",
  );
  const previewEmptyStates = searchParams.get("emptyStates") === "1";
  const visibleColumns = previewEmptyStates ? [] : columns;

  // Save status
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const saveStatusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  // Every save-status change goes through here, so an earlier save's
  // "Saved" fade cannot clear a later "Saving…" or "Couldn't save".
  const showSaveStatus = useCallback((status: SaveStatus) => {
    if (saveStatusTimerRef.current) clearTimeout(saveStatusTimerRef.current);
    saveStatusTimerRef.current =
      status === "saved"
        ? setTimeout(() => setSaveStatus("idle"), 2000)
        : null;
    setSaveStatus(status);
  }, []);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Column selection
  const [selectedColIndices, setSelectedColIndices] = useState<number[]>([]);
  const columnSelectionAnchorRef = useRef<number | null>(null);
  const [expandedPromptIndex, setExpandedPromptIndex] = useState<number | null>(
    null,
  );

  // Column modal
  const [addColumnOpen, setAddColumnOpen] = useState(false);
  const [editingColumn, setEditingColumn] = useState<ColumnConfig | null>(null);
  const [viewingColumn, setViewingColumn] = useState<ColumnConfig | null>(null);

  // Share / use / details popovers
  const [shareOpen, setShareOpen] = useState(false);
  const [skillShares, setSkillShares] = useState<SkillShare[]>([]);
  // A roster re-read that failed after a change the server accepted. Shown
  // beside the list rather than in place of the success.
  const [shareRefreshError, setShareRefreshError] = useState<string | null>(
    null,
  );
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [useOpen, setUseOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteStatus, setDeleteStatus] = useState<DeleteStatus>("idle");
  const [openSourceOpen, setOpenSourceOpen] = useState(false);

  // Column actions dropdown
  const [colActionsOpen, setColActionsOpen] = useState(false);


  useEffect(() => {
    if (assistantTab !== "assets" || !pendingAssetsRef.current) return;
    const pendingFiles = pendingAssetsRef.current;
    pendingAssetsRef.current = null;
    assetsRef.current?.uploadFiles(pendingFiles);
  }, [assistantTab]);

  function hasFilePayload(dataTransfer: DataTransfer) {
    return Array.from(dataTransfer.types).includes("Files");
  }

  function handleAssetDragOver(event: DragEvent<HTMLDivElement>) {
    if (!hasFilePayload(event.dataTransfer)) return;
    event.preventDefault();
    if (
      skill?.metadata.type !== "assistant" ||
      readOnly ||
      assetsUploading
    ) {
      return;
    }
    event.dataTransfer.dropEffect = "copy";
    setDraggingAssets(true);
  }

  function handleAssetDragLeave(event: DragEvent<HTMLDivElement>) {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDraggingAssets(false);
    }
  }

  function handleAssetDrop(event: DragEvent<HTMLDivElement>) {
    if (!hasFilePayload(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    setDraggingAssets(false);
    if (skill?.metadata.type !== "assistant" || readOnly) return;
    // A batch is already uploading: dropping more files now would interleave
    // with it (SkillAssets also rejects and explains). The toolbar
    // button is disabled for the same window.
    if (assetsUploading) return;

    const files = Array.from(event.dataTransfer.files);
    if (files.length === 0) return;
    if (assistantTab === "assets" && assetsRef.current) {
      assetsRef.current.uploadFiles(files);
      return;
    }
    pendingAssetsRef.current = files;
    setAssistantTab("assets");
  }

  // ---------------------------------------------------------------------------
  // Load skill
  // ---------------------------------------------------------------------------
  useEffect(() => {
    getSkill(id)
      .then((loaded) => {
        setLoadFailed(false);
        if (loaded.metadata.type !== skillType) {
          setNotFound(true);
          return;
        }
        setSkill(loaded);
        setPromptMd(loaded.skill_md ?? "");
        setColumns(
          (loaded.columns_config ?? []).slice().sort((a, b) => a.index - b.index),
        );
      })
      .catch((error) => {
        // A transient failure would otherwise render as "Skill not found",
        // which tells the user the wrong thing about their own data.
        // A 404 is answered by the "Skill not found." screen itself; a
        // notice on top would say the same thing twice.
        if (describeError(error).kind === "not_found") {
          setNotFound(true);
          return;
        }
        // A cancelled request is not a failure the user needs to hear about.
        if (isAbortError(error)) {
          setNotFound(true);
          return;
        }
        // The whole screen could not render, so the screen itself says so
        // with its own "Try again"; a notice with a second Retry for the same
        // failure would only repeat it. The API client has already reported
        // any server fault.
        setLoadFailed(true);
      })
      .finally(() => setLoading(false));
  }, [id, skillType, reloadToken, retryLoad]);

  const fetchSkillShares = useCallback(async () => {
    const shares = await listSkillShares(id);
    setSkillShares(shares);
    return shares;
  }, [id]);

  /**
   * Re-read the roster after a change the server has already accepted, and
   * say so when that read fails instead of leaving the modal showing the
   * roles as they were before the change.
   */
  const refreshShares = useCallback(async () => {
    try {
      await fetchSkillShares();
      setShareRefreshError(null);
    } catch (error) {
      reportFault(error, { operation: skillOperation });
      setShareRefreshError(
        userFacingApiError(error, "The change was saved, but this list could not be reloaded. Reopen Access to see the current one."),
      );
    }
  }, [fetchSkillShares]);

  const fetchSkillAccess = useCallback(async (): Promise<ProjectPeople> => {
    return getSkillPeople(id);
  }, [id]);

  const retryRef = useRef<{
    savePrompt: () => void;
    saveColumns: () => void;
  } | null>(null);
  // ---------------------------------------------------------------------------
  // Debounced auto-save for prompt
  // ---------------------------------------------------------------------------
  const persistPrompt = useCallback(
    async (newPromptMd: string) => {
      showSaveStatus("saving");
      try {
        await updateSkill(id, { skill_md: newPromptMd });
        showSaveStatus("saved");
      } catch (error) {
        // An autosave that fails silently loses the user's writing without
        // ever saying so. One notice per skill however many ticks fail,
        // and "Retry" saves what is in the editor *now*, not the draft this
        // tick happened to carry.
        showSaveStatus("error");
        notifyError(error, {
          action: "save your changes",
          operation: skillOperation,
          dedupeKey: `skill-autosave:${id}`,
          onRetry: () => retryRef.current?.savePrompt(),
        });
      }
    },
    [id, showSaveStatus],
  );

  const save = useCallback(
    (newPromptMd: string) => {
      if (readOnly) return;
      if (debounceRef.current) clearTimeout(debounceRef.current);
      showSaveStatus("saving");
      debounceRef.current = setTimeout(() => {
        void persistPrompt(newPromptMd);
      }, 800);
    },
    [persistPrompt, readOnly, showSaveStatus],
  );

  async function handleDeleteSkill() {
    if (!skill || readOnly || skill.is_owner === false) return;
    setDeleteStatus("loading");
    try {
      await deleteSkill(id);
      setDeleteStatus("complete");
      setTimeout(() => router.push("/skills"), 600);
    } catch (error) {
      // The dialog otherwise just returns to its resting state and the
      // skill is still there, which reads as "nothing happened".
      setDeleteStatus("idle");
      notifyError(error, {
        action: "delete this skill",
        operation: skillOperation,
        dedupeKey: `skill-delete:${id}`,
        // Retry re-opens the confirmation rather than deleting from the
        // notice: a destructive action is always confirmed.
        onRetry: () => setDeleteOpen(true),
      });
    }
  }

  function handlePromptChange(val: string | undefined) {
    const next = val ?? "";
    setPromptMd(next);
    save(next);
  }

  // ---------------------------------------------------------------------------
  // Column save
  // ---------------------------------------------------------------------------
  async function saveColumns(next: ColumnConfig[]) {
    if (readOnly) return;
    // Captured before the request: every caller sets `columns` optimistically
    // and then calls this, so this closure still holds the pre-edit list.
    const previous = columns;
    lastColumnsAttemptRef.current = next;
    // A newer column save carries this edit too (each caller builds on the
    // list on screen) and settles the table and status itself. Letting this
    // one roll back or report would undo or contradict it.
    const superseded = () => lastColumnsAttemptRef.current !== next;
    showSaveStatus("saving");
    try {
      const updated = await updateSkill(id, { columns_config: next });
      if (superseded()) return;
      setSkill((current) => ({
        ...updated,
        open_source_submission:
          updated.open_source_submission ??
          current?.open_source_submission ??
          null,
      }));
      showSaveStatus("saved");
    } catch (error) {
      if (superseded()) return;
      // Put the table back before saying so, so the screen never shows a
      // column layout the server never accepted.
      setColumns(previous);
      showSaveStatus("error");
      notifyError(error, {
        action: "save the columns",
        operation: skillOperation,
        dedupeKey: `skill-columns:${id}`,
        onRetry: () => retryRef.current?.saveColumns(),
      });
    }
  }

  // "Retry" re-enters the current closures (see useLatestRef): the prompt
  // retry must save what the editor holds now, not the draft the failing
  // tick carried.
  useAssignLatest(retryRef, {
    savePrompt: () => void persistPrompt(promptMdRef.current),
    saveColumns: () => {
      const attempted = lastColumnsAttemptRef.current;
      if (!attempted) return;
      // Like every other column change: show it, then save it. The failure
      // put the old list back on screen.
      setColumns(attempted);
      void saveColumns(attempted);
    },
  });

  function handleColumnsAdded(added: ColumnConfig[]) {
    const next = [
      ...columns,
      ...added.map((c, i) => ({ ...c, index: columns.length + i })),
    ];
    setColumns(next);
    saveColumns(next);
    setAddColumnOpen(false);
  }

  function deleteColumns(indices: number[]) {
    if (readOnly) return;
    const next = columns
      .filter((column) => !indices.includes(column.index))
      .map((column, index) => ({ ...column, index }));
    setColumns(next);
    saveColumns(next);
    setSelectedColIndices([]);
    setColActionsOpen(false);
  }

  function columnActions(col: ColumnConfig | undefined, indices: number[]) {
    return {
      onView:
        col && indices.length === 1
          ? () => {
              setExpandedPromptIndex(null);
              if (readOnly) setViewingColumn(col);
              else setEditingColumn(col);
            }
          : undefined,
      onDelete: readOnly ? undefined : () => deleteColumns(indices),
      deleteLabel:
        indices.length > 1 ? `Delete ${indices.length} columns` : undefined,
    };
  }

  function handleColumnSaved(updated: ColumnConfig) {
    const next = columns.map((c) => (c.index === updated.index ? updated : c));
    setColumns(next);
    saveColumns(next);
    setEditingColumn(null);
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------
  if (loading) {
    return (
      <OpenPage>
        <PageHeader
          shrink
          breadcrumbs={[
            {
              label: "Skills",
              onClick: () => router.push("/skills"),
              title: "Back to Skills",
            },
            { loading: true, skeletonClassName: "w-40" },
          ]}
        />
        <div className="flex min-h-0 flex-1 flex-col">
          {skillType === "tabular" ? (
            <TabularSkillEditorSkeleton />
          ) : (
            <AssistantSkillEditorSkeleton />
          )}
        </div>
      </OpenPage>
    );
  }

  if (loadFailed && !skill) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <EmptyState
          tone="error"
          title="Couldn't load this skill"
          description="The skill could not be loaded. It has not been changed."
          action={
            <PillButtonUI
              type="button"
              tone="black"
              size="sm"
              onClick={retryLoad}
            >
              Try again
            </PillButtonUI>
          }
        />
      </div>
    );
  }

  if (notFound || !skill) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <p className="text-gray-400 font-serif">Skill not found.</p>
      </div>
    );
  }

  const defaultContributorName =
    profile?.displayName?.trim() ||
    (DESKTOP ? undefined : user?.email) ||
    "your account name";
  const openSourcePending =
    skill.open_source_submission?.status === "pending";
  const skillActionItems: HeaderActionsMenuItem[] = [
    {
      label: "Download skill",
      icon: Download,
      onSelect: () => downloadSkillZip(skill, promptMd, columns),
    },
    {
      label: readOnly ? "View details" : "View and Edit details",
      icon: Pencil,
      onSelect: () => setDetailsOpen(true),
    },
  ];

  if (!readOnly) {
    if (canOpenSource) {
      skillActionItems.push({
        label: "Open source this",
        icon: Globe,
        onSelect: () => setOpenSourceOpen(true),
      });
    }

    skillActionItems.push({
      label: "Delete",
      icon: Trash2,
      variant: "danger",
      disabled: skill.is_owner === false,
      onSelect: () => {
        setDeleteStatus("idle");
        setDeleteOpen(true);
      },
    });
  }

  return (
    <OpenPage
      onDragOver={handleAssetDragOver}
      onDragLeave={handleAssetDragLeave}
      onDrop={handleAssetDrop}
    >
      <UploadOverlay
        open={draggingAssets}
        label="Drop files here to add as skill assets"
      />
      {/* Page header */}
      <PageHeader
        shrink
        breadcrumbs={[
          {
            label: "Skills",
            onClick: () => router.push("/skills"),
            title: "Back to Skills",
          },
          {
            label: (
              <span className="text-gray-900 truncate max-w-xs">
                {skill.metadata.title}
              </span>
            ),
          },
        ]}
        actionGroups={[
          saveStatus !== "idle"
            ? [
                {
                  type: "custom",
                  render: (
                    <span
                      className={`inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-sm ${
                        saveStatus === "error"
                          ? "text-red-600"
                          : "text-gray-500"
                      }`}
                      aria-live="polite"
                    >
                      {saveStatus === "saved" ? (
                        <Check className="h-3.5 w-3.5 text-green-600" />
                      ) : null}
                      {saveStatus === "saving"
                        ? "Saving…"
                        : saveStatus === "error"
                          ? "Couldn't save"
                          : "Saved"}
                    </span>
                  ),
                },
              ]
            : [],
          skill.metadata.type === "assistant" &&
          assistantTab === "assets" &&
          !readOnly
            ? [
                {
                  type: "custom",
                  render: (
                    <DocumentUploadMenu
                      onSavedFiles={() => setAddSavedAssetsOpen(true)}
                      onUploadFiles={() =>
                        assetsRef.current?.openUploadPicker()
                      }
                      disabled={assetsUploading}
                    />
                  ),
                },
              ]
            : [],
          [
            canShare
              ? {
                  onClick: () => {
                    setShareRefreshError(null);
                    setShareOpen(true);
                  },
                  title: "Open skill access",
                  iconOnly: true,
                  icon: <Users className="h-4 w-4" />,
                }
              : null,
            {
              type: "custom",
              render: (
                <HeaderActionsMenu
                  title="Skill actions"
                  items={skillActionItems}
                />
              ),
            },
          ],
          [
            {
              label: "Use",
              icon: <Play className="h-3.5 w-3.5" />,
              onClick: () => setUseOpen(true),
            },
          ],
        ]}
      />
      <UseSkillModal
        skill={useOpen ? skill : null}
        onClose={() => setUseOpen(false)}
        skipSelect
      />
      <DocumentWorkspaceScope orgId={skill.org_id ?? null}>
        <AddDocumentsModal
          open={addSavedAssetsOpen}
          onClose={() => setAddSavedAssetsOpen(false)}
          onSelect={(documents: Document[]) => {
            assetsRef.current?.addSavedDocuments(documents);
            setAddSavedAssetsOpen(false);
          }}
          breadcrumb={[
            "Skills",
            skill.metadata.title,
            "Assets",
            "Add Assets",
          ]}
          keepMounted
        />
      </DocumentWorkspaceScope>
      <NewSkillModal
        open={detailsOpen}
        editSkill={skill}
        readOnly={readOnly}
        onClose={() => setDetailsOpen(false)}
        onCreated={() => undefined}
        onUpdated={(updated) => {
          setSkill((current) =>
            current
              ? {
                  ...current,
                  ...updated,
                  shared_by_name:
                    updated.shared_by_name ?? current.shared_by_name ?? null,
                  open_source_submission:
                    updated.open_source_submission ??
                    current.open_source_submission ??
                    null,
                }
              : updated,
          );
          setDetailsOpen(false);
        }}
      />
      {shareOpen && (
        <AccessModal
          open={shareOpen}
          onClose={() => setShareOpen(false)}
          resource={{ id }}
          fetchAccess={fetchSkillAccess}
          currentUserEmail={user?.email ?? null}
          // Both identifiers, so a roster row without an email still cannot
          // offer the caller a Remove that locks them out of their own row.
          currentUserId={user?.id ?? null}
          breadcrumb={["Skills", skill.metadata.title, "Access"]}
          access={{
            grants: skillShares.map((share) => ({
              email: share.shared_with_email,
              role: share.role,
            })),
            orgId: skill.org_id ?? null,
            ownerLabel: "Skill owners",
            canManage: canShare,
            visibility: skill.visibility ?? "private",
            error: shareRefreshError,
            // The refresh is deliberately not part of the mutation's result:
            // AccessModal reports a rejection as "Could not change that role"
            // / "Could not remove access", so a failing re-read would blame
            // the grant that actually succeeded.
            //
            // It is not nothing, either. `.catch(() => {})` left the list
            // showing the roles as they were BEFORE a change the server had
            // accepted, with no sign that the screen had stopped tracking the
            // server — the next click would then be aimed at a row whose role
            // is not the role it shows. The mutation still reads as a
            // success; the stale list says it is stale.
            onGrant: async (email, role) => {
              await shareSkill(id, { emails: [email], role });
              await refreshShares();
            },
            onRevoke: async (email) => {
              const share = skillShares.find(
                (entry) =>
                  entry.shared_with_email.trim().toLowerCase() ===
                  email.trim().toLowerCase(),
              );
              if (share) await deleteSkillShare(id, share.id);
              await refreshShares();
            },
          }}
        />
      )}
      <ConfirmPopup
        open={deleteOpen}
        title="Delete skill?"
        message={
          skill.is_default
            ? "Deleting this default skill also permanently deletes its corresponding Quick Action. The default skill will not be created again automatically."
            : "This skill will be permanently deleted."
        }
        confirmLabel="Delete"
        confirmVariant="danger"
        confirmStatus={deleteStatus}
        onConfirm={() => void handleDeleteSkill()}
        onCancel={() => {
          if (deleteStatus === "loading") return;
          setDeleteOpen(false);
          setDeleteStatus("idle");
        }}
      />
      <OpenSourceSkillModal
        open={openSourceOpen}
        onClose={() => setOpenSourceOpen(false)}
        skillId={id}
        defaultContributorName={defaultContributorName}
        pending={openSourcePending}
        onSubmitted={(submission) =>
          setSkill((current) =>
            current
              ? {
                  ...current,
                  open_source_submission: submission,
                }
              : current,
          )
        }
      />

      {/* Body */}
      <div className="flex-1 min-h-0 flex flex-col">
        {skill.metadata.type === "assistant" ? (
          /* ── Assistant: WYSIWYG editor ── */
          <>
            {/* One toolbar for both tabs, so switching tabs keeps focus on
                the tab that was pressed. The assets table draws the
                "Actions" menu for its selected rows into the slot. */}
            <TableToolbar<AssistantTab>
              items={[
                { id: "prompt", label: "Prompt" },
                { id: "assets", label: "Assets" },
              ]}
              active={assistantTab}
              onChange={setAssistantTab}
              actions={
                assistantTab === "assets" && assetsSelected ? (
                  <div ref={setAssetActionsSlot} className="contents" />
                ) : undefined
              }
            />
            {assistantTab === "prompt" ? (
              <div className={PROMPT_EDITOR_WRAPPER_CLASS}>
                <MarkdownEditor
                  ariaLabel="Skill prompt"
                  value={promptMd}
                  onChange={readOnly ? undefined : handlePromptChange}
                  readOnly={readOnly}
                />
              </div>
            ) : (
              <SkillAssets
                ref={assetsRef}
                skillId={id}
                readOnly={readOnly}
                onUploadingChange={setAssetsUploading}
                toolbarActionsContainer={assetActionsSlot}
                onHasSelectionChange={setAssetsSelected}
              />
            )}
          </>
        ) : (
          /* ── Tabular: Column table ── */
          <>
            {!readOnly && (
              <TableToolbar
                actions={
                  <div className="flex items-center gap-2">
                    {visibleColumns.length > 0 &&
                      selectedColIndices.length > 0 && (
                        <SelectionActionsMenu
                          open={colActionsOpen}
                          onOpenChange={setColActionsOpen}
                          renderItems={(close) => <RowActionMenuItems onClose={close} {...columnActions(columns.find((column) => column.index === selectedColIndices[0]), selectedColIndices)} />}
                        />
                      )}
                    <TabPillButtonUI onClick={() => setAddColumnOpen(true)}>
                      <Plus className="h-3.5 w-3.5" />
                      Add Column
                    </TabPillButtonUI>
                  </div>
                }
              />
            )}
            {readOnly && (
              <div className="mx-3 mb-1 flex h-10 shrink-0 items-center">
                <span className="text-xs font-medium text-gray-500">
                  Read-only
                </span>
              </div>
            )}

            <TableScrollArea
              header={
                <TableHeaderRow className="md:pr-10">
                  <TableStickyCell header widthClassName={NAME_COL_W}>
                    {visibleColumns.length > 0 ? (
                      <input
                        type="checkbox"
                        checked={
                          selectedColIndices.length === visibleColumns.length
                        }
                        ref={(el) => {
                          if (el)
                            el.indeterminate =
                              selectedColIndices.length > 0 &&
                              selectedColIndices.length < visibleColumns.length;
                        }}
                        onChange={() => {
                          columnSelectionAnchorRef.current = null;
                          setSelectedColIndices(
                            selectedColIndices.length === visibleColumns.length
                              ? []
                              : visibleColumns.map((column) => column.index),
                          );
                        }}
                        className={TABLE_CHECKBOX_CLASS}
                      />
                    ) : (
                      <span
                        className="mr-3 h-2.5 w-2.5 shrink-0"
                        aria-hidden="true"
                      />
                    )}
                    <span>Column Title</span>
                  </TableStickyCell>
                  <TableHeaderCell className="ml-auto w-36">
                    Format
                  </TableHeaderCell>
                  <TableHeaderCell
                    className={
                      readOnly ? PROMPT_COL_W : PROMPT_HEADER_WITH_ACTIONS_W
                    }
                  >
                    Prompt
                  </TableHeaderCell>
                </TableHeaderRow>
              }
            >
              {visibleColumns.length === 0 ? (
                <TableEmptyState>
                  <EmptyState
                    icon={<TabularReviewSkeuoIcon />}
                    title="Columns"
                    description="Add columns to define what this tabular review skill extracts from each document."
                    action={
                      !readOnly && (
                        <PillButtonUI
                          tone="black"
                          size="sm"
                          onClick={() => setAddColumnOpen(true)}
                        >
                          <Plus className="h-3.5 w-3.5" />
                          Add Column
                        </PillButtonUI>
                      )
                    }
                  />
                </TableEmptyState>
              ) : (
                <TableBody>
                  {visibleColumns.map((col) => {
                    const FormatIcon = formatIcon(col.format ?? "text");
                    const isChecked = selectedColIndices.includes(col.index);
                    return (
                      <TableRow
                        key={col.index}
                        selected={isChecked}
                        rightClickDropdown={(close) => <RowActionMenuItems onClose={close} {...columnActions(col, isChecked ? selectedColIndices : [col.index])} />}
                        onClick={(event) => {
                          if (event.shiftKey) {
                            event.preventDefault();
                            const anchorIndex =
                              columnSelectionAnchorRef.current;
                            setSelectedColIndices((current) =>
                              selectedIdsAfterRangeClick(
                                col.index,
                                visibleColumns.map((column) => column.index),
                                current,
                                anchorIndex,
                              ),
                            );
                            columnSelectionAnchorRef.current = col.index;
                            return;
                          }
                          if (event.ctrlKey || event.metaKey) {
                            event.preventDefault();
                            setSelectedColIndices((current) =>
                              selectedIdsAfterShiftClick(col.index, current),
                            );
                            columnSelectionAnchorRef.current = col.index;
                            return;
                          }
                          setExpandedPromptIndex(null);
                          if (readOnly) setViewingColumn(col);
                          else setEditingColumn(col);
                        }}
                        className="md:pr-10"
                      >
                        <TablePrimaryCell
                          widthClassName={NAME_COL_W}
                          selected={isChecked}
                          onSelectionChange={() =>
                            setSelectedColIndices((previous) => {
                              columnSelectionAnchorRef.current = col.index;
                              return previous.includes(col.index)
                                ? previous.filter(
                                    (index) => index !== col.index,
                                  )
                                : [...previous, col.index];
                            })
                          }
                          label={col.name}
                        />
                        <TableCell className="ml-auto w-36">
                          <span className="inline-flex items-center gap-1.5 text-xs text-gray-600">
                            <FormatIcon
                              className={`h-3.5 w-3.5 ${formatIconClassName(col.format ?? "text")}`}
                            />
                            {formatLabel(col.format ?? "text")}
                          </span>
                        </TableCell>
                        <TableCell
                          className={`${PROMPT_COL_W} relative !overflow-visible pr-4 text-xs`}
                        >
                          <button
                            type="button"
                            aria-expanded={expandedPromptIndex === col.index}
                            title={
                              expandedPromptIndex === col.index
                                ? "Collapse prompt"
                                : "Expand prompt"
                            }
                            onClick={(event) => {
                              event.stopPropagation();
                              setExpandedPromptIndex((current) =>
                                current === col.index ? null : col.index,
                              );
                            }}
                            className="block w-full min-w-0 truncate text-left text-gray-600"
                          >
                            {col.prompt || "—"}
                          </button>
                          {expandedPromptIndex === col.index && (
                            <TRExpandedCellSurface>
                              <button
                                type="button"
                                aria-label="Collapse prompt"
                                onClick={(event) => {
                                  event.stopPropagation();
                                  setExpandedPromptIndex(null);
                                }}
                                className="block w-full whitespace-pre-wrap p-3 text-left text-xs leading-relaxed text-gray-700"
                              >
                                {col.prompt || "—"}
                              </button>
                            </TRExpandedCellSurface>
                          )}
                        </TableCell>
                        <div
                          className="flex w-8 shrink-0 justify-end"
                          onClick={(event) => event.stopPropagation()}
                        >
                          <RowActions {...columnActions(col, [col.index])} />
                        </div>
                      </TableRow>
                    );
                  })}
                </TableBody>
              )}
            </TableScrollArea>
          </>
        )}
      </div>

      {/* Read-only column view modal */}
      {viewingColumn && (
        <SkillColumnViewModal
          col={viewingColumn}
          onClose={() => setViewingColumn(null)}
        />
      )}

      <DocumentWorkspaceScope orgId={skill.org_id ?? null}>
        <AddColumnModal
          open={addColumnOpen}
          existingCount={columns.length}
          onClose={() => setAddColumnOpen(false)}
          onAdd={handleColumnsAdded}
        />

        {editingColumn && (
          <SkillEditColumnModal
            column={editingColumn}
            onClose={() => setEditingColumn(null)}
            onSave={handleColumnSaved}
            onDelete={() => {
              const next = columns
                .filter((c) => c.index !== editingColumn.index)
                .map((c, i) => ({ ...c, index: i }));
              setColumns(next);
              saveColumns(next);
              setEditingColumn(null);
            }}
          />
        )}
      </DocumentWorkspaceScope>
    </OpenPage>
  );
}

function AssistantSkillEditorSkeleton() {
  return (
    <>
      <TableToolbar<AssistantTab>
        items={[
          { id: "prompt", label: "Prompt" },
          { id: "assets", label: "Assets" },
        ]}
        active="prompt"
      />
      <div className={PROMPT_EDITOR_WRAPPER_CLASS}>
        <div
          className={`h-full px-5 py-4 ${EDITOR_SURFACE_CLASS}`}
        >
          <div className="space-y-3">
            <div className="h-3 w-24 animate-pulse rounded bg-gray-100" />
            <div className="h-3 w-5/6 animate-pulse rounded bg-gray-100" />
            <div className="h-3 w-3/4 animate-pulse rounded bg-gray-100" />
            <div className="h-3 w-4/5 animate-pulse rounded bg-gray-100" />
          </div>
          <div className="mt-8 space-y-3">
            <div className="h-3 w-28 animate-pulse rounded bg-gray-100" />
            <div className="h-3 w-11/12 animate-pulse rounded bg-gray-100" />
            <div className="h-3 w-2/3 animate-pulse rounded bg-gray-100" />
            <div className="h-3 w-10/12 animate-pulse rounded bg-gray-100" />
          </div>
          <div className="mt-8 space-y-3">
            <div className="h-3 w-20 animate-pulse rounded bg-gray-100" />
            <div className="h-3 w-4/6 animate-pulse rounded bg-gray-100" />
            <div className="h-3 w-5/6 animate-pulse rounded bg-gray-100" />
          </div>
        </div>
      </div>
    </>
  );
}

function TabularSkillEditorSkeleton() {
  const titleWidths = ["w-36", "w-44", "w-40", "w-52", "w-48"];
  const promptWidths = ["w-64", "w-80", "w-72", "w-96", "w-60"];

  return (
    <>
      <TableToolbar
        actions={<SkeletonLine className="h-7 w-24 rounded-full" />}
      />
      <TableScrollArea
        header={
          <TableHeaderRow className="md:pr-10">
            <TableStickyCell header hover={false} widthClassName={NAME_COL_W}>
              <SkeletonCheckbox />
              <SkeletonLine className="h-2.5 w-20" />
            </TableStickyCell>
            <TableHeaderCell className="ml-auto w-36">
              <SkeletonLine className="h-2.5 w-14" />
            </TableHeaderCell>
            <TableHeaderCell className={PROMPT_HEADER_WITH_ACTIONS_W}>
              <SkeletonLine className="h-2.5 w-12" />
            </TableHeaderCell>
          </TableHeaderRow>
        }
      >
        <TableBody>
          {[1, 2, 3, 4, 5].map((i) => (
            <TableRow key={i} interactive={false} className="md:pr-10">
              <TableStickyCell hover={false} widthClassName={NAME_COL_W}>
                <div className="flex min-w-0 flex-1 items-center">
                  <SkeletonCheckbox />
                  <SkeletonLine className={`h-3 ${titleWidths[i - 1]}`} />
                </div>
              </TableStickyCell>
              <TableCell className="ml-auto w-36">
                <SkeletonLine className="w-16" />
              </TableCell>
              <TableCell className={`${PROMPT_COL_W} pr-4`}>
                <SkeletonLine className={promptWidths[i - 1]} />
              </TableCell>
              <TableCell className="w-8" />
            </TableRow>
          ))}
        </TableBody>
      </TableScrollArea>
    </>
  );
}
