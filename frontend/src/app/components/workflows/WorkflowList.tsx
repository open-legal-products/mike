"use client";

import { SelectionActionsMenu } from "@/app/components/shared/SelectionActionsMenu";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Plus,
} from "lucide-react";
import {
  deleteWorkflow,
  getWorkflowFilterOptions,
  type WorkflowFilterOptions,
  getWorkflowAddon,
  importWorkflowAddon,
  listWorkflowAddons,
} from "@/app/lib/mikeApi";
import { useDebouncedValue } from "@/app/hooks/useDebouncedValue";
import { useQueryParamTab } from "@/app/hooks/useQueryParamTab";
import { usePaginatedWorkflows } from "@/app/hooks/usePaginatedWorkflows";
import { deleteTabularReviewsWithConcurrency } from "@/app/lib/deleteTabularReviewsWithConcurrency";
import { restoreOptimisticallyDeletedRows } from "@/app/lib/optimisticRows";
import type { Workflow, WorkflowAddon } from "../shared/types";
import { UseWorkflowModal } from "./UseWorkflowModal";
import { NewWorkflowModal } from "./NewWorkflowModal";
import { TableToolbar } from "../shared/TableToolbar";
import { RowActionMenuItems, RowActions } from "../shared/RowActions";
import { PageHeader } from "@/app/components/shared/PageHeader";
import { OpenPage } from "@/app/components/shared/PageSheet";
import { PAGE_HEADER_TITLE_CLASS } from "@/app/components/shared/pageHeaderStyles";
import { SubfolderSvgIcon } from "@/app/components/shared/FolderSvgIcon";
import { EmptyState } from "@/app/components/ui/empty-state";
import { LIQUID_GLASS_HOVER_CLASS } from "@/app/components/ui/liquid-surface";
import { NoticeCardUI, PillButtonUI, TabPillButtonUI } from "@mike/ui";
import {
  ChatSkeuoIcon,
  TabularReviewSkeuoIcon,
  WorkflowSkeuoIcon,
} from "@/app/components/shared/AppSidebarSkeuoIcons";
import { workflowDetailPath } from "./workflowRoutes";
import { ConfirmPopup } from "../popups/ConfirmPopup";
import { WorkflowAddonPreviewModal } from "./WorkflowAddonPreviewModal";
import { TableLoadMoreRow } from "@/app/components/shared/TableLoadMoreRow";
import { userFacingApiError } from "@/app/lib/userFacingError";
import { useWorkspaceParam } from "@/app/contexts/WorkspaceContext";
import {
  SkeletonCheckbox,
  SkeletonLine,
  TABLE_CHECKBOX_CLASS,
  rowActionSelectionIds,
  selectedIdsAfterRangeClick,
  selectedIdsAfterShiftClick,
  tableTreeCellStyle,
  TableBody,
  TableCell,
  TableEmptyState,
  TableFilters,
  TableSortFilter,
  type TableFilterOption,
  TableHeaderCell,
  TableHeaderRow,
  TablePrimaryCell,
  TableRow,
  TableScrollArea,
  type TableSortDirection,
  TableStickyCell,
} from "../shared/TablePrimitive";
import { AccessScopeLabel } from "../shared/AccessScopeLabel";
import { settleBulkRequests } from "@/app/lib/bulkRequests";
import { useIdSet } from "@/app/hooks/useIdSet";

type WorkflowListTab = "all" | "assistant" | "tabular" | "addons";

const WORKFLOW_TABS: { id: WorkflowListTab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "assistant", label: "Assistant" },
  { id: "tabular", label: "Tabular" },
  { id: "addons", label: "Add-ons" },
];
const WORKFLOW_TAB_IDS = WORKFLOW_TABS.map((tab) => tab.id);

// Public: open to the whole organization. Private: everything else, whether
// it is its creator's alone or shared with individuals.
type AccessFilter = "public" | "private";
const ACCESS_FILTER_OPTIONS: TableFilterOption<AccessFilter>[] = [
  { value: "public", label: "Public" },
  { value: "private", label: "Private" },
];

function workflowFilterOptions(
  values: (string | null | undefined)[],
  labelForValue: (value: string) => string = (value) => value,
): TableFilterOption<string>[] {
  return Array.from(
    new Set(
      values
        .map((value) => value?.trim())
        .filter((value): value is string => !!value),
    ),
  )
    .sort((a, b) => a.localeCompare(b))
    .map((value) => ({ value, label: labelForValue(value) }));
}

export function WorkflowList({
  initialTab = "all",
  packKey = null,
}: {
  initialTab?: WorkflowListTab;
  packKey?: string | null;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [addons, setAddons] = useState<WorkflowAddon[]>([]);
  const [addonsLoading, setAddonsLoading] = useState(true);
  const [selected, setSelected] = useState<Workflow | null>(null);
  const [newModalOpen, setNewModalOpen] = useState(false);
  const workspace = useWorkspaceParam();
  const [activeTab, setActiveTab] = useQueryParamTab(
    WORKFLOW_TAB_IDS,
    packKey ? "addons" : initialTab,
    !!packKey || initialTab === "addons",
  );
  const [search, setSearch] = useState("");
  const [nameSortDirection, setNameSortDirection] =
    useState<TableSortDirection | null>(null);
  const [typeFilter, setTypeFilter] = useState<string | null>(null);
  const [practiceFilter, setPracticeFilter] = useState<string | null>(null);
  const [jurisdictionFilter, setJurisdictionFilter] = useState<string | null>(
    null,
  );
  const [languageFilter, setLanguageFilter] = useState<string | null>(null);
  const [accessFilter, setAccessFilter] = useState<AccessFilter | null>(null);
  const [databaseFilterOptions, setDatabaseFilterOptions] =
    useState<WorkflowFilterOptions>({
      practices: [],
      jurisdictions: [],
      languages: [],
    });
  const [selectedAddon, setSelectedAddon] = useState<WorkflowAddon | null>(
    null,
  );
  const [selectedAddonIds, setSelectedAddonIds] = useState<string[]>([]);
  const selectedAddonIdSet = useIdSet(selectedAddonIds);
  const [workflowActionsOpen, setWorkflowActionsOpen] = useState(false);
  const [pendingDeleteWorkflows, setPendingDeleteWorkflows] = useState<
    Workflow[]
  >([]);
  const [pendingDeleteIds, setPendingDeleteIds] = useState<string[]>([]);
  const [deleteStatus, setDeleteStatus] = useState<
    "idle" | "loading" | "complete"
  >("idle");
  const [importingAddonId, setImportingAddonId] = useState<string | null>(null);
  const [importedAddonIds, setImportedAddonIds] = useState<string[]>([]);
  const importedAddonIdSet = useIdSet(importedAddonIds);
  const [bulkImportingAddonIds, setBulkImportingAddonIds] = useState<string[]>([]);
  const bulkImportingAddons = bulkImportingAddonIds.length > 0;
  const [addonsError, setAddonsError] = useState("");
  const [actionError, setActionError] = useState<{
    title: string;
    message: string;
  } | null>(null);
  const openAddonIdRef = useRef<string | null>(null);
  const previewEmptyStates = searchParams.get("emptyStates") === "1";
  const debouncedSearch = useDebouncedValue(search, 250);
  const selectedType =
    activeTab === "assistant" || activeTab === "tabular"
      ? activeTab
      : typeFilter === "assistant" || typeFilter === "tabular"
        ? typeFilter
        : undefined;
  const {
    dbWorkflows: workflows,
    setDbWorkflows: setWorkflows,
    loading: workflowsLoading,
    loadingMore,
    hasMore,
    error: workflowsError,
    loadMoreError,
    loadMore,
    retry: refreshWorkflows,
    selectedWorkflowIds,
    setSelectedWorkflowIds,
    selectAllMatching,
    selectingAll,
  } = usePaginatedWorkflows({
    dbEnabled: activeTab !== "addons",
    systemEnabled: false,
    type: selectedType,
    search: debouncedSearch,
    selectionKey: search,
    practiceFilter,
    languageFilter,
    jurisdictionFilter,
    scope:
      accessFilter === "private"
        ? "nonpublic"
        : accessFilter === "public"
          ? "public"
          : "all",
    sort: nameSortDirection
      ? { key: "name", direction: nameSortDirection }
      : null,
  });
  const loading = activeTab === "addons" ? addonsLoading : workflowsLoading;

  useEffect(() => {
    listWorkflowAddons()
      .then(setAddons)
      .catch((error) => {
        setAddonsError(userFacingApiError(error, "Unable to load add-ons."));
      })
      .finally(() => setAddonsLoading(false));
  }, []);

  useEffect(() => {
    if (activeTab === "addons") return;
    const controller = new AbortController();
    void getWorkflowFilterOptions({
      type: selectedType,
      workspace,
      signal: controller.signal,
    })
      .then((options) => {
        if (!controller.signal.aborted) setDatabaseFilterOptions(options);
      })
      .catch(() => {
        // Silent on purpose: these only populate optional filter menus, the
        // list itself still loads and reports its own failures, and the next
        // tab or type change refetches them.
        if (!controller.signal.aborted) {
          setDatabaseFilterOptions({
            practices: [],
            jurisdictions: [],
            languages: [],
          });
        }
      });
    return () => controller.abort();
  }, [activeTab, selectedType, workspace]);


  const query = search.trim().toLowerCase();
  const visibleWorkflows = useMemo(() => {
    return previewEmptyStates ? [] : workflows;
  }, [previewEmptyStates, workflows]);

  const visibleAddons = useMemo(() => {
    if (previewEmptyStates) return [];
    return addons.filter(
      (addon) =>
        !query ||
        addon.title.toLowerCase().includes(query) ||
        addon.description?.toLowerCase().includes(query) ||
        addon.pack_title?.toLowerCase().includes(query) ||
        addon.practice?.toLowerCase().includes(query),
    );
  }, [addons, previewEmptyStates, query]);
  const activePack = useMemo(() => {
    if (!packKey) return null;
    const addon = addons.find((item) => item.pack_key === packKey);
    if (!addon) return null;
    return {
      key: packKey,
      title: addon.pack_title || packKey,
    };
  }, [addons, packKey]);

  function openAddonPack(nextPackKey: string) {
    setSearch("");
    setSelectedAddonIds([]);
    setActiveTab(
      "addons",
      `/workflows/addons/packs/${encodeURIComponent(nextPackKey)}`,
    );
  }

  function closeAddonPack() {
    setSelectedAddonIds([]);
    setActiveTab("addons", "/workflows/addons");
  }

  function changeTab(tab: WorkflowListTab) {
    if (tab !== "all") setTypeFilter(null);
    setSelectedWorkflowIds([]);
    setSelectedAddonIds([]);
    setWorkflowActionsOpen(false);

    if (tab === "addons") {
      if (packKey) closeAddonPack();
      else if (initialTab !== "addons") {
        setActiveTab("addons", "/workflows/addons");
      } else {
        setActiveTab("addons");
      }
      return;
    }

    if (packKey || initialTab === "addons") {
      setActiveTab(tab, "/workflows");
    } else {
      setActiveTab(tab);
    }
  }

  async function openAddon(addon: WorkflowAddon) {
    openAddonIdRef.current = addon.id;
    setSelectedAddon(addon);
    try {
      const detailed = await getWorkflowAddon(addon.id);
      if (openAddonIdRef.current === addon.id) setSelectedAddon(detailed);
    } catch {
      // Silent on purpose: the panel is already open on the list payload,
      // which is a complete preview; only the extra detail is missing.
    }
  }

  function closeAddon() {
    openAddonIdRef.current = null;
    setSelectedAddon(null);
  }

  async function importAddon(addon: WorkflowAddon) {
    if (bulkImportingAddons || importingAddonId || importedAddonIdSet.has(addon.id)) return;
    setImportingAddonId(addon.id);
    setActionError(null);
    try {
      const workflow = await importWorkflowAddon(addon.id);
      setWorkflows((current) => [workflow, ...current]);
      setImportedAddonIds((current) => [...new Set([...current, addon.id])]);
      setSelectedAddonIds((current) => current.filter((id) => id !== addon.id));
      closeAddon();
    } catch (error) {
      setActionError({
        title: "Add-on not imported",
        message: userFacingApiError(error, `Could not import "${addon.title}".`),
      });
    } finally {
      setImportingAddonId(null);
    }
  }

  function importSelectedAddons() {
    return importAddons(
      addons.filter((addon) => selectedAddonIdSet.has(addon.id)),
    );
  }

  async function importAddons(selectedAddons: WorkflowAddon[]) {
    if (bulkImportingAddons || importingAddonId) return;
    const targets = selectedAddons.filter((addon) => !importedAddonIdSet.has(addon.id));
    if (targets.length === 0) return;
    setBulkImportingAddonIds(targets.map((addon) => addon.id));
    setActionError(null);
    try {
      const { succeeded, values: imported } = await settleBulkRequests(
        targets,
        (addon) => importWorkflowAddon(addon.id),
      );
      if (imported.length > 0) {
        setWorkflows((current) => [...imported, ...current]);
        setImportedAddonIds((current) => [
          ...new Set([...current, ...succeeded.map((addon) => addon.id)]),
        ]);
      }
      setSelectedAddonIds([]);
      if (imported.length !== targets.length) {
        setActionError({
          title: "Some add-ons not imported",
          message: "Some selected add-ons could not be imported.",
        });
      }
    } finally {
      setBulkImportingAddonIds([]);
    }
  }

  function requestWorkflowDeletion(
    workflowsToDelete: Workflow[],
    ids = workflowsToDelete.map((workflow) => workflow.id),
  ) {
    setPendingDeleteWorkflows(workflowsToDelete);
    setPendingDeleteIds(ids);
    setWorkflowActionsOpen(false);
    setDeleteStatus("idle");
  }

  async function confirmWorkflowDeletion() {
    const ids = pendingDeleteIds;
    if (ids.length === 0) return;
    setDeleteStatus("loading");
    const snapshot = workflows;
    const deletingIds = new Set(ids);
    setWorkflows((current) =>
      current.filter((workflow) => !deletingIds.has(workflow.id)),
    );
    const { deletedIds, failedIds } = await deleteTabularReviewsWithConcurrency(
      ids,
      deleteWorkflow,
    );
    const deletedIdSet = new Set(deletedIds);
    setSelectedWorkflowIds((current) =>
      current.filter((id) => !deletedIdSet.has(id)),
    );
    if (failedIds.length > 0) {
      setWorkflows((current) =>
        restoreOptimisticallyDeletedRows(current, snapshot, failedIds),
      );
      setActionError({
        title: "Some workflows not deleted",
        message: "Some selected workflows could not be deleted.",
      });
    }
    setDeleteStatus("complete");
    window.setTimeout(() => {
      setPendingDeleteWorkflows([]);
      setPendingDeleteIds([]);
      setDeleteStatus("idle");
    }, 500);
  }

  function renderWorkflowActions(
    workflow: Workflow | undefined,
    close?: () => void,
  ) {
    const actionIds = workflow
      ? rowActionSelectionIds(workflow.id, selectedWorkflowIds)
      : selectedWorkflowIds;
    const appliesToSelection = actionIds.length > 1;
    const canManage = workflow?.is_owner !== false;
    return (
      <RowActionMenuItems
        onClose={close}
        onView={
          !appliesToSelection && workflow
            ? () => setSelected(workflow)
            : undefined
        }
        onEditDetails={
          !appliesToSelection && workflow && canManage
            ? () => router.push(workflowDetailPath(workflow))
            : undefined
        }
        editDetailsLabel="Edit"
        onDelete={
          appliesToSelection || !workflow
            ? () => {
                const targetIds = new Set(actionIds);
                requestWorkflowDeletion(
                  workflows.filter((item) => targetIds.has(item.id)),
                  actionIds,
                );
              }
            : canManage
              ? () => requestWorkflowDeletion([workflow])
              : undefined
        }
        deleteLabel={
          appliesToSelection ? `Delete ${actionIds.length} workflows` : undefined
        }
      />
    );
  }

  const workflowToolbarActions =
    activeTab !== "addons" && selectedWorkflowIds.length > 0 ? (
      <SelectionActionsMenu
        open={workflowActionsOpen}
        onOpenChange={setWorkflowActionsOpen}
        renderItems={(close) => renderWorkflowActions(workflows.find((workflow) => workflow.id === selectedWorkflowIds[0]), close)}
      />
    ) : undefined;
  const addonToolbarActions =
    activeTab === "addons" && selectedAddonIds.length > 0 ? (
      <TabPillButtonUI
        disabled={bulkImportingAddons}
        onClick={() => void importSelectedAddons()}
      >
        <Plus className="h-3.5 w-3.5" />
        {bulkImportingAddons
          ? "Importing…"
          : `Import${selectedAddonIds.length > 1 ? ` (${selectedAddonIds.length})` : ""}`}
      </TabPillButtonUI>
    ) : undefined;
  const pendingDefaultDeleteCount = pendingDeleteWorkflows.filter(
    (workflow) => workflow.is_default,
  ).length;
  const includesUnloadedWorkflows =
    pendingDeleteIds.length > pendingDeleteWorkflows.length;
  const deleteWarningMessage = includesUnloadedWorkflows
    ? "This will permanently delete every selected workflow, including matching workflows that are not currently shown. If any are default workflows, their corresponding Quick Actions will also be deleted and will not be recreated automatically."
    : pendingDefaultDeleteCount > 0
      ? pendingDeleteWorkflows.length === 1
        ? "Deleting this default workflow also permanently deletes its corresponding Quick Action. The default workflow will not be created again automatically."
        : `The selected workflows will be permanently deleted. ${pendingDefaultDeleteCount} ${pendingDefaultDeleteCount === 1 ? "is a default workflow, so its corresponding Quick Action will" : "are default workflows, so their corresponding Quick Actions will"} also be deleted. Deleted defaults will not be created again automatically.`
      : pendingDeleteWorkflows.length === 1
        ? "This workflow will be permanently deleted."
        : "The selected workflows will be permanently deleted.";

  return (
    <OpenPage>
      <PageHeader
        shrink
        loading={loading}
        breadcrumbs={
          packKey
            ? [
                {
                  label: "Workflows",
                  onClick: () => router.push("/workflows"),
                },
                { label: "Add-ons", onClick: closeAddonPack },
                {
                  label: activePack?.title || packKey,
                  loading: addonsLoading && !activePack,
                },
              ]
            : undefined
        }
        actions={[
          {
            type: "search",
            value: search,
            onChange: setSearch,
            placeholder:
              activeTab === "addons" ? "Search add-ons…" : "Search workflows…",
          },
          {
            type: "new",
            onClick: () => setNewModalOpen(true),
            title: "New workflow",
          },
        ]}
      >
        <h1 className={`${PAGE_HEADER_TITLE_CLASS} text-gray-900`}>
          Workflows
        </h1>
      </PageHeader>

      <TableToolbar
        items={packKey ? [] : WORKFLOW_TABS}
        active={activeTab}
        onChange={changeTab}
        leading={
          packKey ? (
            <TabPillButtonUI onClick={closeAddonPack}>
              <ChevronLeft className="h-3.5 w-3.5" />
              Back
            </TabPillButtonUI>
          ) : undefined
        }
        actions={
          activeTab === "addons" ? addonToolbarActions : workflowToolbarActions
        }
      />

      {actionError && (
        <NoticeCardUI
          role="alert"
          className="mx-3 mb-2"
          title={actionError.title}
          message={actionError.message}
          onDismiss={() => setActionError(null)}
          dismissLabel="Dismiss warning"
        />
      )}

      {activeTab === "addons" ? (
        <AddonTable
          addons={visibleAddons}
          loading={loading}
          error={addonsError}
          selectedIds={selectedAddonIds}
          onSelectedIdsChange={setSelectedAddonIds}
          importingAddonId={importingAddonId}
          importedAddonIds={importedAddonIds}
          bulkImportingIds={bulkImportingAddonIds}
          activePackKey={packKey}
          onOpenPack={openAddonPack}
          onOpen={openAddon}
          onImport={importAddon}
          onImportMany={(selected) => void importAddons(selected)}
        />
      ) : (
        <WorkflowTable
          key={activeTab}
          workflows={visibleWorkflows}
          loading={loading}
          error={workflowsError ? "Unable to load workflows." : ""}
          onOpen={setSelected}
          onEdit={(workflow) => router.push(workflowDetailPath(workflow))}
          onDelete={(workflow) => requestWorkflowDeletion([workflow])}
          renderActions={renderWorkflowActions}
          onCreate={() => setNewModalOpen(true)}
          selectedIds={selectedWorkflowIds}
          onSelectedIdsChange={setSelectedWorkflowIds}
          onSelectAll={() => {
            if (accessFilter) {
              setSelectedWorkflowIds(
                visibleWorkflows
                  .filter((workflow) => workflow.is_owner !== false)
                  .map((workflow) => workflow.id),
              );
              return;
            }
            void selectAllMatching([], "owned");
          }}
          selectingAll={selectingAll}
          nameSortDirection={nameSortDirection}
          onNameSortDirectionChange={setNameSortDirection}
          typeFilter={typeFilter}
          onTypeFilterChange={setTypeFilter}
          practiceFilter={practiceFilter}
          onPracticeFilterChange={setPracticeFilter}
          jurisdictionFilter={jurisdictionFilter}
          onJurisdictionFilterChange={setJurisdictionFilter}
          languageFilter={languageFilter}
          onLanguageFilterChange={setLanguageFilter}
          accessFilter={accessFilter}
          onAccessFilterChange={setAccessFilter}
          filterOptions={databaseFilterOptions}
          loadingMore={loadingMore}
          hasMore={hasMore}
          loadMoreError={!!loadMoreError}
          onLoadMore={() => void loadMore()}
        />
      )}

      <UseWorkflowModal workflow={selected} onClose={() => setSelected(null)} />

      <NewWorkflowModal
        open={newModalOpen}
        onClose={(createdWithoutHandoff) => {
          setNewModalOpen(false);
          // The workflow exists but never reached onCreated (its access
          // grants failed), so nothing has inserted a row for it. Refetch
          // rather than leave it invisible until a page reload.
          if (createdWithoutHandoff) refreshWorkflows();
        }}
        onCreated={(workflow) => {
          setWorkflows((current) => [workflow, ...current]);
          setNewModalOpen(false);
          router.push(workflowDetailPath(workflow));
        }}
      />

      <WorkflowAddonPreviewModal
        addon={selectedAddon}
        importing={selectedAddon?.id === importingAddonId}
        onClose={closeAddon}
        onImport={importAddon}
      />

      <ConfirmPopup
        open={pendingDeleteIds.length > 0}
        title={
          pendingDeleteIds.length === 1
            ? "Delete workflow?"
            : "Delete workflows?"
        }
        message={deleteWarningMessage}
        confirmLabel="Delete"
        confirmVariant="danger"
        confirmStatus={deleteStatus}
        onConfirm={() => void confirmWorkflowDeletion()}
        onCancel={() => {
          if (deleteStatus === "loading") return;
          setPendingDeleteWorkflows([]);
          setPendingDeleteIds([]);
          setDeleteStatus("idle");
        }}
      />
    </OpenPage>
  );
}

function WorkflowTable({
  workflows,
  loading,
  error,
  onOpen,
  onEdit,
  onDelete,
  renderActions,
  onCreate,
  selectedIds,
  onSelectedIdsChange,
  onSelectAll,
  selectingAll,
  nameSortDirection,
  onNameSortDirectionChange,
  typeFilter,
  onTypeFilterChange,
  practiceFilter,
  onPracticeFilterChange,
  jurisdictionFilter,
  onJurisdictionFilterChange,
  languageFilter,
  onLanguageFilterChange,
  accessFilter,
  onAccessFilterChange,
  filterOptions,
  loadingMore,
  hasMore,
  loadMoreError,
  onLoadMore,
}: {
  workflows: Workflow[];
  loading: boolean;
  error: string;
  onOpen: (workflow: Workflow) => void;
  onEdit: (workflow: Workflow) => void;
  onDelete: (workflow: Workflow) => void;
  renderActions: (workflow: Workflow, close?: () => void) => React.ReactNode;
  onCreate: () => void;
  selectedIds: string[];
  onSelectedIdsChange: (ids: string[]) => void;
  onSelectAll: () => void;
  selectingAll: boolean;
  nameSortDirection: TableSortDirection | null;
  onNameSortDirectionChange: (direction: TableSortDirection | null) => void;
  typeFilter: string | null;
  onTypeFilterChange: (value: string | null) => void;
  practiceFilter: string | null;
  onPracticeFilterChange: (value: string | null) => void;
  jurisdictionFilter: string | null;
  onJurisdictionFilterChange: (value: string | null) => void;
  languageFilter: string | null;
  onLanguageFilterChange: (value: string | null) => void;
  accessFilter: AccessFilter | null;
  onAccessFilterChange: (value: AccessFilter | null) => void;
  filterOptions: WorkflowFilterOptions;
  loadingMore: boolean;
  hasMore: boolean;
  loadMoreError: boolean;
  onLoadMore: () => void;
}) {
  const rowSelectionAnchorIdRef = useRef<string | null>(null);
  const selectedIdSet = useIdSet(selectedIds);
  const typeOptions = useMemo<TableFilterOption<string>[]>(
    () => [
      { value: "assistant", label: "Assistant" },
      { value: "tabular", label: "Tabular" },
    ],
    [],
  );
  const practiceOptions = useMemo(
    () => workflowFilterOptions(filterOptions.practices),
    [filterOptions.practices],
  );
  const jurisdictionOptions = useMemo(
    () => workflowFilterOptions(filterOptions.jurisdictions),
    [filterOptions.jurisdictions],
  );
  const languageOptions = useMemo(
    () => workflowFilterOptions(filterOptions.languages),
    [filterOptions.languages],
  );
  const displayedWorkflows = workflows;
  const selectableIds = displayedWorkflows
    .filter((workflow) => workflow.is_owner !== false)
    .map((workflow) => workflow.id);
  const allSelected =
    selectableIds.length > 0 &&
    selectableIds.every((id) => selectedIdSet.has(id));
  const someSelected =
    !allSelected && selectableIds.some((id) => selectedIdSet.has(id));

  function toggleAll() {
    rowSelectionAnchorIdRef.current = null;
    if (allSelected) {
      onSelectedIdsChange([]);
      return;
    }
    onSelectAll();
  }

  function toggleOne(id: string) {
    rowSelectionAnchorIdRef.current = id;
    onSelectedIdsChange(
      selectedIdSet.has(id)
        ? selectedIds.filter((selectedId) => selectedId !== id)
        : [...selectedIds, id],
    );
  }

  function handleNameSortChange(direction: TableSortDirection | null) {
    rowSelectionAnchorIdRef.current = null;
    onNameSortDirectionChange(direction);
    onSelectedIdsChange([]);
  }

  function handleFilterChange<T extends string>(
    setter: (value: T | null) => void,
    value: T | null,
  ) {
    rowSelectionAnchorIdRef.current = null;
    setter(value);
    onSelectedIdsChange([]);
  }

  return (
    <TableScrollArea
      onScroll={(event) => {
        if (loading || loadingMore || !hasMore) return;
        const element = event.currentTarget;
        const distanceToBottom =
          element.scrollHeight - element.scrollTop - element.clientHeight;
        if (distanceToBottom < 200) onLoadMore();
      }}
      header={
        <TableHeaderRow>
          <TableStickyCell header>
            {loading ? (
              <SkeletonCheckbox />
            ) : (
              <input
                type="checkbox"
                checked={allSelected}
                ref={(element) => {
                  if (element) element.indeterminate = someSelected;
                }}
                disabled={selectableIds.length === 0 || selectingAll}
                onChange={toggleAll}
                className={TABLE_CHECKBOX_CLASS}
                title="Select all deletable workflows"
              />
            )}
            <span className="mr-1">Name</span>
            {!loading && (
              <TableSortFilter
                label="Sort by workflow name"
                value={nameSortDirection}
                align="right"
                onChange={handleNameSortChange}
              />
            )}
          </TableStickyCell>
          <TableHeaderCell className="ml-auto w-32">
            <span className="mr-1">Access</span>
            {!loading && (
              <TableFilters
                label="Filter by access"
                value={accessFilter}
                allLabel="All Access"
                widthClassName="w-40"
                options={ACCESS_FILTER_OPTIONS}
                onChange={(value) =>
                  handleFilterChange(onAccessFilterChange, value)
                }
              />
            )}
          </TableHeaderCell>
          <TableHeaderCell className="flex w-28 items-center gap-1">
            <span>Type</span>
            {!loading && (
              <TableFilters
                label="Filter by workflow type"
                value={typeFilter}
                allLabel="All Types"
                widthClassName="w-40"
                options={typeOptions}
                onChange={(value) =>
                  handleFilterChange(onTypeFilterChange, value)
                }
              />
            )}
          </TableHeaderCell>
          <TableHeaderCell className="flex w-52 items-center gap-1">
            <span>Practice</span>
            {!loading && (
              <TableFilters
                label="Filter by practice"
                value={practiceFilter}
                allLabel="All Practices"
                widthClassName="w-52"
                options={practiceOptions}
                onChange={(value) =>
                  handleFilterChange(onPracticeFilterChange, value)
                }
              />
            )}
          </TableHeaderCell>
          <TableHeaderCell className="flex w-40 items-center gap-1">
            <span>Jurisdiction</span>
            {!loading && (
              <TableFilters
                label="Filter by jurisdiction"
                value={jurisdictionFilter}
                allLabel="All Jurisdictions"
                widthClassName="w-48"
                options={jurisdictionOptions}
                onChange={(value) =>
                  handleFilterChange(onJurisdictionFilterChange, value)
                }
              />
            )}
          </TableHeaderCell>
          <TableHeaderCell className="flex w-28 items-center gap-1">
            <span>Language</span>
            {!loading && (
              <TableFilters
                label="Filter by language"
                value={languageFilter}
                allLabel="All Languages"
                widthClassName="w-44"
                options={languageOptions}
                onChange={(value) =>
                  handleFilterChange(onLanguageFilterChange, value)
                }
              />
            )}
          </TableHeaderCell>
          <TableHeaderCell className="w-8" />
        </TableHeaderRow>
      }
    >
      {loading ? (
        <TableBody>
          {[1, 2, 3].map((index) => (
            <TableRow key={index} interactive={false}>
              <TableStickyCell hover={false}>
                <SkeletonCheckbox />
                <SkeletonLine className="h-3.5 w-48" />
              </TableStickyCell>
              <TableCell className="ml-auto w-32">
                <SkeletonLine className="w-16" />
              </TableCell>
              <TableCell className="w-28">
                <SkeletonLine className="w-16" />
              </TableCell>
              <TableCell className="w-52">
                <SkeletonLine className="w-24" />
              </TableCell>
              <TableCell className="w-40">
                <SkeletonLine className="w-24" />
              </TableCell>
              <TableCell className="w-28">
                <SkeletonLine className="w-16" />
              </TableCell>
              <div className="flex w-8 shrink-0 justify-end">
                <div className="h-6 w-6 rounded bg-gray-100 animate-pulse" />
              </div>
            </TableRow>
          ))}
        </TableBody>
      ) : workflows.length === 0 ? (
        <TableEmptyState>
          <EmptyState
            icon={<WorkflowSkeuoIcon />}
            title="Workflows"
            description={
              error || "Create a reusable workflow or import one from Add-ons."
            }
            action={
              <PillButtonUI tone="black" size="sm" onClick={onCreate}>
                Create
              </PillButtonUI>
            }
          />
        </TableEmptyState>
      ) : displayedWorkflows.length === 0 ? (
        <TableEmptyState>
          <EmptyState
            icon={<WorkflowSkeuoIcon />}
            title="No matching workflows"
            description="Adjust the table filters to see more workflows."
          />
        </TableEmptyState>
      ) : (
        <>
          <TableBody>
            {displayedWorkflows.map((workflow) => {
              const Icon =
                workflow.metadata.type === "tabular"
                  ? TabularReviewSkeuoIcon
                  : ChatSkeuoIcon;
              const canManage = workflow.is_owner !== false;
              const canDelete = canManage;
              const isSelected = selectedIdSet.has(workflow.id);
              return (
                <TableRow
                  key={workflow.id}
                  selected={isSelected}
                  onClick={(event) => {
                    if (event.shiftKey) {
                      event.preventDefault();
                      if (canManage) {
                        const anchorId = rowSelectionAnchorIdRef.current;
                        onSelectedIdsChange(
                          selectedIdsAfterRangeClick(
                            workflow.id,
                            selectableIds,
                            selectedIds,
                            anchorId,
                          ),
                        );
                        rowSelectionAnchorIdRef.current = workflow.id;
                      }
                      return;
                    }
                    if (event.ctrlKey || event.metaKey) {
                      event.preventDefault();
                      if (canManage) {
                        onSelectedIdsChange(
                          selectedIdsAfterShiftClick(workflow.id, selectedIds),
                        );
                        rowSelectionAnchorIdRef.current = workflow.id;
                      }
                      return;
                    }
                    onOpen(workflow);
                  }}
                  rightClickDropdown={(close) => renderActions(workflow, close)}
                >
                  <TablePrimaryCell
                    label={workflow.metadata.title}
                    selected={isSelected}
                    onSelectionChange={() => toggleOne(workflow.id)}
                    selectionIndicator={
                      canDelete ? undefined : (
                        <input
                          type="checkbox"
                          disabled
                          className={TABLE_CHECKBOX_CLASS}
                          title="Shared workflows cannot be deleted"
                          aria-label={`Select ${workflow.metadata.title}`}
                        />
                      )
                    }
                  />
                  <TableCell className="ml-auto w-32">
                    <AccessScopeLabel
                      scope={
                        workflow.access_scope ??
                        (workflow.org_id
                          ? "organization"
                          : workflow.is_owner === false
                            ? "shared"
                            : "private")
                      }
                      organizationName={workflow.organization_name}
                      directGrantCount={workflow.direct_grant_count}
                    />
                  </TableCell>
                  <TableCell className="w-28">
                    <span className="inline-flex items-center gap-1.5 text-xs text-gray-600">
                      <Icon className="h-3 w-3 shrink-0" />
                      {workflow.metadata.type === "tabular"
                        ? "Tabular"
                        : "Assistant"}
                    </span>
                  </TableCell>
                  <TableCell className="w-52 text-xs text-gray-600">
                    {workflow.metadata.practice || "—"}
                  </TableCell>
                  <TableCell className="w-40 truncate text-xs text-gray-600">
                    {workflow.metadata.jurisdictions?.join(", ") || "—"}
                  </TableCell>
                  <TableCell className="w-28 text-xs text-gray-600">
                    {workflow.metadata.language || "—"}
                  </TableCell>
                  <div
                    className="flex w-8 shrink-0 justify-end"
                    onClick={(event) => event.stopPropagation()}
                  >
                    <RowActions
                      onView={() => onOpen(workflow)}
                      onEditDetails={
                        canManage ? () => onEdit(workflow) : undefined
                      }
                      editDetailsLabel="Edit"
                      onDelete={
                        canManage ? () => onDelete(workflow) : undefined
                      }
                    />
                  </div>
                </TableRow>
              );
            })}
          </TableBody>
          <TableLoadMoreRow
            loading={loading}
            hasMore={hasMore}
            itemCount={displayedWorkflows.length}
            loadingMore={loadingMore}
            hasError={loadMoreError}
            onLoadMore={onLoadMore}
          />
        </>
      )}
    </TableScrollArea>
  );
}

function AddonTable({
  addons,
  loading,
  error,
  selectedIds,
  onSelectedIdsChange,
  importingAddonId,
  importedAddonIds,
  bulkImportingIds,
  activePackKey,
  onOpenPack,
  onOpen,
  onImport,
  onImportMany,
}: {
  addons: WorkflowAddon[];
  loading: boolean;
  error: string;
  selectedIds: string[];
  onSelectedIdsChange: (ids: string[]) => void;
  importingAddonId: string | null;
  importedAddonIds: string[];
  bulkImportingIds: string[];
  activePackKey: string | null;
  onOpenPack: (packKey: string) => void;
  onOpen: (addon: WorkflowAddon) => void;
  onImport: (addon: WorkflowAddon) => Promise<void>;
  onImportMany: (addons: WorkflowAddon[]) => void;
}) {
  const bulkImporting = bulkImportingIds.length > 0;
  const [expandedPackKeys, setExpandedPackKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const rowSelectionAnchorIdRef = useRef<string | null>(null);
  const selectedIdSet = useIdSet(selectedIds);
  const importedAddonIdSet = useIdSet(importedAddonIds);
  const packs = useMemo(() => {
    const grouped = new Map<
      string,
      {
        key: string;
        title: string;
        description: string | null;
        addons: WorkflowAddon[];
      }
    >();
    for (const addon of addons) {
      if (!addon.pack_key) continue;
      const existing = grouped.get(addon.pack_key);
      if (existing) {
        existing.addons.push(addon);
      } else {
        grouped.set(addon.pack_key, {
          key: addon.pack_key,
          title: addon.pack_title || addon.pack_key,
          description: addon.pack_description,
          addons: [addon],
        });
      }
    }
    return [...grouped.values()].sort((a, b) => a.title.localeCompare(b.title));
  }, [addons]);
  const activePack = activePackKey
    ? (packs.find((pack) => pack.key === activePackKey) ?? null)
    : null;
  const standaloneAddons = addons.filter((addon) => !addon.pack_key);
  const isEmpty = activePackKey
    ? !activePack || activePack.addons.length === 0
    : packs.length === 0 && standaloneAddons.length === 0;
  const addonIds = (activePack?.addons ?? addons).map((addon) => addon.id);
  const allSelected =
    addonIds.length > 0 && addonIds.every((id) => selectedIdSet.has(id));
  const someSelected =
    !allSelected && addonIds.some((id) => selectedIdSet.has(id));

  function toggleAll() {
    rowSelectionAnchorIdRef.current = null;
    onSelectedIdsChange(allSelected ? [] : addonIds);
  }

  function toggleOne(addonId: string) {
    rowSelectionAnchorIdRef.current = addonId;
    onSelectedIdsChange(
      selectedIdSet.has(addonId)
        ? selectedIds.filter((id) => id !== addonId)
        : [...selectedIds, addonId],
    );
  }

  function togglePackSelection(packAddons: WorkflowAddon[]) {
    const packIds = packAddons.map((addon) => addon.id);
    const packIdSet = new Set(packIds);
    rowSelectionAnchorIdRef.current = packIds[0] ?? null;
    const packSelected = packIds.every((id) => selectedIdSet.has(id));
    onSelectedIdsChange(
      packSelected
        ? selectedIds.filter((id) => !packIdSet.has(id))
        : [...new Set([...selectedIds, ...packIds])],
    );
  }

  function togglePack(packKey: string) {
    setExpandedPackKeys((current) => {
      const next = new Set(current);
      if (next.has(packKey)) next.delete(packKey);
      else next.add(packKey);
      return next;
    });
  }

  // Right-click menu for a row standing for `rowAddons`: one add-on, or every
  // add-on in a pack. A selected row acts on the whole selection.
  function renderRowMenu(
    rowAddons: WorkflowAddon[],
    onView: () => void,
    viewLabel: string,
    close: () => void,
  ) {
    const rowSelected =
      rowAddons.length > 0 &&
      rowAddons.every((addon) => selectedIdSet.has(addon.id));
    const targets = (
      rowSelected
        ? addons.filter((addon) => selectedIdSet.has(addon.id))
        : rowAddons
    ).filter((addon) => !importedAddonIdSet.has(addon.id));
    const importDisabled = bulkImporting || importingAddonId !== null;
    return (
      <RowActionMenuItems
        onClose={close}
        onDeselect={rowSelected ? () => onSelectedIdsChange([]) : undefined}
        onView={rowSelected && selectedIds.length > 1 ? undefined : onView}
        viewLabel={viewLabel}
        onAdd={
          targets.length === 0 || importDisabled
            ? undefined
            : targets.length === 1
              ? () => void onImport(targets[0])
              : () => onImportMany(targets)
        }
        addLabel={targets.length > 1 ? `Import ${targets.length}` : "Import"}
      />
    );
  }

  function renderImportButton(rowAddons: WorkflowAddon[]) {
    const targets = rowAddons.filter((addon) => !importedAddonIdSet.has(addon.id));
    const imported = targets.length === 0;
    const importing = rowAddons.some((addon) =>
      importingAddonId === addon.id || bulkImportingIds.includes(addon.id),
    );
    const label = imported ? "Imported" : importing ? "Importing…" : "Import";
    return (
      <button
        type="button"
        disabled={bulkImporting || importingAddonId !== null || imported}
        aria-label={label}
        aria-busy={importing || undefined}
        title={label}
        onClick={(event) => {
          event.stopPropagation();
          if (targets.length === 1) void onImport(targets[0]);
          else onImportMany(targets);
        }}
        className={`flex h-6 w-6 items-center justify-center rounded transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 disabled:cursor-not-allowed ${
          imported
            ? "text-green-600"
            : `text-gray-600 hover:text-gray-950 disabled:text-gray-400 ${LIQUID_GLASS_HOVER_CLASS}`
        }`}
      >
        {imported ? (
          <Check aria-hidden="true" className="h-3.5 w-3.5" />
        ) : importing ? (
          <Loader2 aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Plus aria-hidden="true" className="h-3.5 w-3.5" />
        )}
      </button>
    );
  }

  function renderAddonRow(addon: WorkflowAddon, nested = false) {
    const Icon =
      addon.type === "tabular" ? TabularReviewSkeuoIcon : ChatSkeuoIcon;
    return (
      <TableRow
        key={addon.id}
        selected={selectedIdSet.has(addon.id)}
        onClick={(event) => {
          if (event.shiftKey) {
            event.preventDefault();
            const anchorId = rowSelectionAnchorIdRef.current;
            onSelectedIdsChange(
              selectedIdsAfterRangeClick(
                addon.id,
                addonIds,
                selectedIds,
                anchorId,
              ),
            );
            rowSelectionAnchorIdRef.current = addon.id;
            return;
          }
          if (event.ctrlKey || event.metaKey) {
            event.preventDefault();
            onSelectedIdsChange(
              selectedIdsAfterShiftClick(addon.id, selectedIds),
            );
            rowSelectionAnchorIdRef.current = addon.id;
            return;
          }
          onOpen(addon);
        }}
        rightClickDropdown={(close) =>
          renderRowMenu([addon], () => onOpen(addon), "View", close)
        }
      >
        <TablePrimaryCell
          style={nested ? tableTreeCellStyle(1) : undefined}
          label={addon.title}
          selected={selectedIdSet.has(addon.id)}
          onSelectionChange={() => toggleOne(addon.id)}
        />
        <TableCell className="ml-auto w-28">
          <span className="inline-flex items-center gap-1.5 text-xs text-gray-600">
            <Icon className="h-3 w-3 shrink-0" />
            {addon.type === "tabular" ? "Tabular" : "Assistant"}
          </span>
        </TableCell>
        <TableCell className="w-52 text-xs text-gray-600">
          {addon.practice || "—"}
        </TableCell>
        <TableCell className="w-40 truncate text-xs text-gray-600">
          {addon.jurisdictions?.join(", ") || "—"}
        </TableCell>
        <TableCell className="w-28 text-xs text-gray-600">
          {addon.language || "—"}
        </TableCell>
        <TableCell className="flex w-8 justify-end">
          {renderImportButton([addon])}
        </TableCell>
      </TableRow>
    );
  }

  return (
    <TableScrollArea
      header={
        <TableHeaderRow>
          <TableStickyCell header>
            {loading ? (
              <SkeletonCheckbox />
            ) : (
              <input
                type="checkbox"
                checked={allSelected}
                ref={(element) => {
                  if (element) element.indeterminate = someSelected;
                }}
                disabled={addonIds.length === 0 || bulkImporting}
                onChange={toggleAll}
                className={TABLE_CHECKBOX_CLASS}
                title="Select all add-ons"
              />
            )}
            Name
          </TableStickyCell>
          <TableHeaderCell className="ml-auto w-28">Type</TableHeaderCell>
          <TableHeaderCell className="w-52">Practice</TableHeaderCell>
          <TableHeaderCell className="w-40">Jurisdiction</TableHeaderCell>
          <TableHeaderCell className="w-28">Language</TableHeaderCell>
          <TableHeaderCell className="w-8" />
        </TableHeaderRow>
      }
    >
      {loading ? (
        <TableBody>
          {[1, 2, 3].map((index) => (
            <TableRow key={index} interactive={false}>
              <TableStickyCell hover={false}>
                <SkeletonCheckbox />
                <SkeletonLine className="h-3.5 w-48" />
              </TableStickyCell>
              <TableCell className="ml-auto flex w-28 items-center">
                <div className="mr-1.5 h-4 w-4 shrink-0 rounded bg-gray-100 animate-pulse" />
                <SkeletonLine className="w-14" />
              </TableCell>
              <TableCell className="w-52">
                <SkeletonLine className="w-24" />
              </TableCell>
              <TableCell className="w-40">
                <SkeletonLine className="w-24" />
              </TableCell>
              <TableCell className="w-28">
                <SkeletonLine className="w-16" />
              </TableCell>
              <TableCell className="flex w-8 justify-end">
                <SkeletonLine className="w-4" />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      ) : isEmpty ? (
        <TableEmptyState>
          <EmptyState
            icon={<WorkflowSkeuoIcon />}
            title="Add-ons"
            description={
              error ||
              (activePackKey ? "This pack is empty." : "No add-ons found.")
            }
          />
        </TableEmptyState>
      ) : (
        <TableBody>
          {activePack ? (
            activePack.addons.map((addon) => renderAddonRow(addon))
          ) : (
            <>
              {packs.map((pack) => {
                const expanded = expandedPackKeys.has(pack.key);
                const packSelected = pack.addons.every((addon) =>
                  selectedIdSet.has(addon.id),
                );
                const packPartiallySelected =
                  !packSelected &&
                  pack.addons.some((addon) => selectedIdSet.has(addon.id));
                return [
                  <TableRow
                    key={`${pack.key}:folder`}
                    selected={packSelected}
                    aria-expanded={expanded}
                    onClick={(event) => {
                      const packIds = pack.addons.map((addon) => addon.id);
                      const anchorId = packIds[0] ?? null;
                      if (event.shiftKey) {
                        event.preventDefault();
                        onSelectedIdsChange([
                          ...new Set([
                            ...selectedIds,
                            ...(anchorId
                              ? selectedIdsAfterRangeClick(
                                  anchorId,
                                  addonIds,
                                  [],
                                  rowSelectionAnchorIdRef.current,
                                )
                              : []),
                            ...packIds,
                          ]),
                        ]);
                        rowSelectionAnchorIdRef.current = anchorId;
                        return;
                      }
                      if (event.ctrlKey || event.metaKey) {
                        event.preventDefault();
                        onSelectedIdsChange([
                          ...new Set([...selectedIds, ...packIds]),
                        ]);
                        rowSelectionAnchorIdRef.current = anchorId;
                        return;
                      }
                      onOpenPack(pack.key);
                    }}
                    rightClickDropdown={(close) =>
                      renderRowMenu(
                        pack.addons,
                        () => onOpenPack(pack.key),
                        "Open",
                        close,
                      )
                    }
                  >
                    <TablePrimaryCell
                      selected={packSelected}
                      onSelectionChange={() => togglePackSelection(pack.addons)}
                      selectionIndicator={
                        <input
                          type="checkbox"
                          checked={packSelected}
                          ref={(element) => {
                            if (element) {
                              element.indeterminate = packPartiallySelected;
                            }
                          }}
                          disabled={bulkImporting}
                          onChange={() => togglePackSelection(pack.addons)}
                          onClick={(event) => event.stopPropagation()}
                          className={TABLE_CHECKBOX_CLASS}
                          title={`Select ${pack.title}`}
                          aria-label={`Select ${pack.title}`}
                        />
                      }
                      label={
                        <span className="flex min-w-0 items-center">
                          <button
                            type="button"
                            aria-label={
                              expanded
                                ? `Collapse ${pack.title}`
                                : `Expand ${pack.title}`
                            }
                            onClick={(event) => {
                              event.stopPropagation();
                              togglePack(pack.key);
                            }}
                            className="mr-2 flex h-4 w-4 shrink-0 items-center justify-center"
                          >
                            {expanded ? (
                              <ChevronDown className="h-4 w-4 text-gray-400" />
                            ) : (
                              <ChevronRight className="h-4 w-4 text-gray-400" />
                            )}
                          </button>
                          <SubfolderSvgIcon
                            open={expanded}
                            className="mr-2 h-4 w-4 shrink-0"
                          />
                          <span className="truncate text-xs text-gray-700">
                            {pack.title}
                          </span>
                        </span>
                      }
                    />
                    <TableCell className="ml-auto w-28 text-xs text-gray-600">
                      Pack
                    </TableCell>
                    <TableCell className="w-52 text-xs text-gray-600">
                      {pack.addons.length} workflow
                      {pack.addons.length === 1 ? "" : "s"}
                    </TableCell>
                    <TableCell className="w-40 text-xs text-gray-600">
                      —
                    </TableCell>
                    <TableCell className="w-28 text-xs text-gray-600">
                      —
                    </TableCell>
                    <TableCell className="flex w-8 justify-end">
                      {renderImportButton(pack.addons)}
                    </TableCell>
                  </TableRow>,
                  ...(expanded
                    ? pack.addons.map((addon) => renderAddonRow(addon, true))
                    : []),
                ];
              })}
              {standaloneAddons.map((addon) => renderAddonRow(addon))}
            </>
          )}
        </TableBody>
      )}
    </TableScrollArea>
  );
}
