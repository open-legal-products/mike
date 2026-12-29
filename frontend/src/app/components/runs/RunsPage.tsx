"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { CalendarClock } from "lucide-react";
import { EmptyState } from "@/app/components/ui/empty-state";
import { PillButtonUI } from "@mike/ui";
import { OpenPage } from "@/app/components/shared/PageSheet";
import { PageHeader } from "@/app/components/shared/PageHeader";
import {
  SkeletonLine,
  TableBody,
  TableCell,
  TableEmptyState,
  TableHeaderCell,
  TableHeaderRow,
  TableRow,
  TableScrollArea,
  TableStickyCell,
} from "@/app/components/shared/TablePrimitive";
import { ConfirmPopup } from "@/app/components/popups/ConfirmPopup";
import { TableLoadMoreRow } from "@/app/components/shared/TableLoadMoreRow";
import { LIQUID_FLOAT_PANEL_SURFACE_CLASS, LIQUID_GLASS_SELECTED_CLASS } from "@/app/components/ui/liquid-surface";
import { useIsDesktop } from "@/app/hooks/useIsDesktop";
import { useWorkspace } from "@/app/contexts/WorkspaceContext";
import { cancelAgentRun, getAgentRun, listAgentRuns, type AgentRun, type AgentRunPage, type AgentRunPageCursor } from "@/app/lib/mikeApi";
import { notifyError } from "@/app/lib/userFacingError";
import { notifyRunsChanged } from "@/app/hooks/useWaitingRunCount";
import { groupRunsByDay, isRunActive, isRunMoving, runSourceName, runTimeLabel } from "./runStatus";
import { RunPreviewPanel, RunSourceIcon } from "./RunPreviewPanel";
import { RunStatusText } from "./RunStatusText";

const OPERATION = "runs.list";
/** Re-read while something is still moving, so statuses do not go stale. */
const ACTIVE_POLL_MS = 15_000;
/**
 * Re-read, less often, while runs wait for remote agents: an answer can
 * complete such a run, or make it wait for the person, hours later.
 */
const AGENTS_POLL_MS = 60_000;
/** Unfinished runs outside the first page re-read one by one on a refresh. */
const MAX_RECONCILED_RUNS = 20;

/** The query parameter that names the run shown beside the list. */
const RUN_PARAM = "run";

/**
 * A re-read first page, keeping the runs it no longer reaches while older
 * pages are loaded: new runs push the oldest of the first page out, and the
 * older pages start after where it used to end. Runs re-read on their own
 * (`fresh`) replace their old copies and are kept whatever their status
 * (one may have come to wait for the person after the page was read). A
 * copy that waited for the person, is not on the page any more and was not
 * re-read is dropped: its old status would be wrong.
 */
export function refreshFirstPage(
  previous: AgentRunPage | null,
  page: AgentRunPage,
  olderLoaded: boolean,
  fresh: ReadonlyMap<string, AgentRun> = new Map(),
): AgentRunPage {
  if (!previous || !olderLoaded) return page;
  const seen = new Set(page.runs.map((run) => run.id));
  const pushedOut = previous.runs
    .filter((run) => !seen.has(run.id))
    .flatMap((run) => {
      const current = fresh.get(run.id);
      if (current) return [current];
      return run.status === "waiting_for_user" ? [] : [run];
    });
  return { runs: [...page.runs, ...pushedOut], next: page.next };
}

/**
 * Re-read the unfinished runs a new first page does not carry (on older
 * pages, or pushed out of the first), so a run cancelled or finished there
 * does not keep its old status. One that cannot be read keeps its copy.
 */
async function rereadUnfinished(
  runs: AgentRun[] | null,
  page: AgentRunPage,
  workspace: string | undefined,
): Promise<Map<string, AgentRun>> {
  const onPage = new Set(page.runs.map((run) => run.id));
  const stale = (runs ?? []).filter((run) => !onPage.has(run.id) && isRunActive(run.status)).slice(0, MAX_RECONCILED_RUNS);
  const reread = await Promise.all(
    stale.map((run) =>
      getAgentRun(run.id, workspace).then(
        (current) => (current ? ([run.id, current] as const) : null),
        () => null,
      ),
    ),
  );
  return new Map(reread.filter((entry): entry is readonly [string, AgentRun] => entry !== null));
}

/**
 * The workspace's runs: what schedules and other agents started, and which
 * of them wait for the person. Picking one previews it beside the list (on a
 * phone, in place of it); its chat is where questions and approvals are
 * answered.
 */
export function RunsPage() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const isDesktop = useIsDesktop();
  const { workspaceId } = useWorkspace();
  const workspace = workspaceId ?? undefined;
  // The first page (with every run that waits for the person) is re-read;
  // older pages, once loaded, are kept and continue from their own cursor.
  const [firstPage, setFirstPage] = useState<AgentRunPage | null>(null);
  const [older, setOlder] = useState<{ runs: AgentRun[]; next: AgentRunPageCursor | null } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [cancelling, setCancelling] = useState<AgentRun | null>(null);
  const [busy, setBusy] = useState(false);

  // The workspace the page shows now: a slow answer for the previous one is
  // dropped instead of replacing this one's list.
  const shownWorkspace = useRef(workspace);
  shownWorkspace.current = workspace;

  const runs = useMemo(() => {
    if (!firstPage) return null;
    // A run can move between pages while they load: the newer read wins.
    const seen = new Set(firstPage.runs.map((run) => run.id));
    return [...firstPage.runs, ...(older?.runs.filter((run) => !seen.has(run.id)) ?? [])];
  }, [firstPage, older]);
  const next = older ? older.next : (firstPage?.next ?? null);
  const olderLoaded = useRef(false);
  olderLoaded.current = older !== null;
  const shownRuns = useRef<AgentRun[] | null>(null);
  shownRuns.current = runs;

  /** Read the first page again, with the unfinished runs it does not carry. */
  const refresh = useCallback(async () => {
    const page = await listAgentRuns(workspace);
    const fresh = olderLoaded.current ? await rereadUnfinished(shownRuns.current, page, workspace) : new Map<string, AgentRun>();
    if (shownWorkspace.current !== workspace) return;
    setFirstPage((previous) => refreshFirstPage(previous, page, olderLoaded.current, fresh));
    if (fresh.size)
      setOlder((current) => current && { ...current, runs: current.runs.map((run) => fresh.get(run.id) ?? run) });
    // Listing settles waiting runs, so the sidebar's count may change.
    notifyRunsChanged();
  }, [workspace]);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      await refresh();
    } catch (error) {
      if (shownWorkspace.current !== workspace) return;
      setFailed(true);
      notifyError(error, { action: "load your runs", operation: OPERATION });
    }
  }, [refresh, workspace]);

  useEffect(() => {
    setFirstPage(null);
    setOlder(null);
    setMoreFailed(false);
    void load();
  }, [load]);

  const loadMore = useCallback(async () => {
    if (!next || loadingMore) return;
    setLoadingMore(true);
    setMoreFailed(false);
    try {
      const page = await listAgentRuns(workspace, next);
      if (shownWorkspace.current !== workspace) return;
      setOlder((current) => ({ runs: [...(current?.runs ?? []), ...page.runs], next: page.next }));
    } catch (error) {
      if (shownWorkspace.current !== workspace) return;
      setMoreFailed(true);
      notifyError(error, { action: "load older runs", operation: OPERATION });
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, next, workspace]);

  // The run picked in the URL, so a phone's back gesture returns to the
  // list. A link can name a run older than the loaded pages: that one is
  // read on its own, again whenever the first page is.
  const pickedId = searchParams.get(RUN_PARAM);
  const listed = runs?.find((run) => run.id === pickedId) ?? null;
  // The linked run as read for its id; null once that id turned out gone.
  const [linked, setLinked] = useState<{ id: string; run: AgentRun | null } | null>(null);
  const linkedNeeded = Boolean(pickedId && runs && !listed);
  useEffect(() => {
    if (!linkedNeeded || !pickedId) return;
    let current = true;
    getAgentRun(pickedId, workspace)
      .then((run) => {
        if (current) setLinked({ id: pickedId, run });
      })
      .catch((error) => {
        if (!current) return;
        setLinked({ id: pickedId, run: null });
        notifyError(error, { action: "open this run", operation: OPERATION });
      });
    return () => {
      current = false;
    };
  }, [linkedNeeded, pickedId, workspace, firstPage]);
  const linkedRead = linkedNeeded && linked?.id === pickedId;
  const picked = listed ?? (linkedRead ? linked.run : null);
  // Until the linked run is read, show no run rather than flash another.
  const linkedPending = linkedNeeded && !linkedRead;

  // A queued or running run changes on its own within minutes, and one
  // waiting for remote agents when an answer comes back; one waiting for the
  // person changes only when they act, which reloads the page.
  const shown = [...(runs ?? []), ...(picked ? [picked] : [])];
  const pollMs = shown.some((run) => isRunMoving(run.status))
    ? ACTIVE_POLL_MS
    : shown.some((run) => run.status === "waiting_for_agents")
      ? AGENTS_POLL_MS
      : null;
  useEffect(() => {
    if (pollMs === null) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      refresh().catch(() => {
        // The first load reports failures; a missed refresh stays quiet.
      });
    }, pollMs);
    return () => clearInterval(timer);
  }, [pollMs, refresh]);

  async function confirmCancel() {
    if (!cancelling) return;
    setBusy(true);
    try {
      await cancelAgentRun(cancelling.id, workspace);
      setCancelling(null);
      await load();
    } catch (error) {
      notifyError(error, { action: "cancel this run", operation: "runs.cancel" });
    } finally {
      setBusy(false);
    }
  }

  // On a wide screen the first run is shown until another is picked.
  const selected = picked ?? (isDesktop && !linkedPending ? (runs?.[0] ?? null) : null);
  // Whether picking a run added a history entry this page can go back from.
  const pushedPick = useRef(false);

  function urlFor(runId: string | null) {
    const params = new URLSearchParams(searchParams.toString());
    if (runId) params.set(RUN_PARAM, runId);
    else params.delete(RUN_PARAM);
    const query = params.toString();
    return query ? `${pathname}?${query}` : pathname;
  }

  function pick(run: AgentRun) {
    if (run.id === pickedId) return;
    // On a phone the preview is a page of its own; on a wide screen picking
    // only changes what sits beside the list.
    if (isDesktop) {
      router.replace(urlFor(run.id), { scroll: false });
    } else {
      pushedPick.current = true;
      router.push(urlFor(run.id), { scroll: false });
    }
  }

  function backToList() {
    if (pushedPick.current) {
      pushedPick.current = false;
      router.back();
    } else {
      router.replace(urlFor(null), { scroll: false });
    }
  }

  const showPreviewOnly = !isDesktop && !!picked;
  const selectedTitle = selected?.chat_title ?? "Untitled run";
  const waitingRuns = runs?.filter((run) => run.status === "waiting_for_user") ?? [];
  const groups = [
    ...(waitingRuns.length ? [{ label: "Needs you", runs: waitingRuns }] : []),
    ...groupRunsByDay(runs?.filter((run) => run.status !== "waiting_for_user") ?? []),
  ];

  const list = failed ? (
    <TableBody className="flex">
      <TableEmptyState>
        <EmptyState
          tone="error"
          icon={<CalendarClock strokeWidth={1.5} className="text-gray-400" />}
          title="Runs unavailable"
          description="Mike couldn't load your runs."
          action={
            <PillButtonUI tone="white" size="xs" onClick={() => void load()}>
              Try again
            </PillButtonUI>
          }
        />
      </TableEmptyState>
    </TableBody>
  ) : runs === null ? (
    <RunsSkeleton />
  ) : runs.length === 0 ? (
    <TableBody className="flex">
      <TableEmptyState>
        <EmptyState
          icon={<CalendarClock strokeWidth={1.5} className="text-gray-400" />}
          title="No runs yet"
          description="Runs appear here when a schedule or an incoming agent starts work in this workspace."
          action={
            <Link
              href="/settings/automation"
              className="rounded text-xs font-medium text-blue-700 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
            >
              Set up automation
            </Link>
          }
        />
      </TableEmptyState>
    </TableBody>
  ) : (
    <TableBody>
      {groups.map((group) => (
        <div key={group.label} role="group" aria-label={group.label}>
          <div className="sticky left-0 w-fit px-3 pb-1 pt-4 text-xs font-medium text-gray-500">{group.label}</div>
          {group.runs.map((run) => (
            <RunRow
              key={run.id}
              run={run}
              selected={selected?.id === run.id}
              wide={isDesktop}
              onPick={() => pick(run)}
            />
          ))}
        </div>
      ))}
      <TableLoadMoreRow
        loading={false}
        hasMore={next !== null}
        itemCount={runs.length}
        loadingMore={loadingMore}
        hasError={moreFailed}
        onLoadMore={() => void loadMore()}
        autoLoadOnVisible
      />
    </TableBody>
  );

  return (
    <OpenPage>
      <PageHeader
        shrink
        breadcrumbs={
          showPreviewOnly
            ? [{ label: "Runs", onClick: backToList, title: "Back to runs" }, { label: selectedTitle }]
            : [{ label: "Runs" }]
        }
      />
      <div className="flex min-h-0 flex-1">
        {!showPreviewOnly && (
          <TableScrollArea
            header={
              isDesktop ? (
                <TableHeaderRow>
                  <TableStickyCell header widthClassName="w-80 shrink-0">
                    Run
                  </TableStickyCell>
                  <TableHeaderCell className="w-44 pr-4">Status</TableHeaderCell>
                  <TableHeaderCell className="w-20 pr-4">Time</TableHeaderCell>
                </TableHeaderRow>
              ) : undefined
            }
          >
            {list}
          </TableScrollArea>
        )}
        {selected && (isDesktop || showPreviewOnly) && (
          <aside
            aria-label="Run preview"
            className={
              isDesktop
                ? `mb-3 mr-3 flex w-[26rem] shrink-0 overflow-hidden ${LIQUID_FLOAT_PANEL_SURFACE_CLASS}`
                : "flex min-h-0 min-w-0 flex-1"
            }
          >
            <RunPreviewPanel key={selected.id} run={selected} onCancel={setCancelling} asPage={!isDesktop} />
          </aside>
        )}
      </div>
      <ConfirmPopup
        open={cancelling !== null}
        title="Cancel run?"
        message="It stops, and nothing it is waiting for you to approve will run. Its chat stays."
        confirmLabel="Cancel run"
        cancelLabel="Keep it"
        confirmVariant="danger"
        confirmStatus={busy ? "loading" : "idle"}
        onConfirm={() => void confirmCancel()}
        onCancel={() => setCancelling(null)}
      />
    </OpenPage>
  );
}

/**
 * One run in the list. The title is a button that shows the run; on a wide
 * screen status and time have their own columns, on a phone they sit under it.
 */
function RunRow({
  run,
  selected,
  wide,
  onPick,
}: {
  run: AgentRun;
  selected: boolean;
  wide: boolean;
  onPick: () => void;
}) {
  const title = run.chat_title ?? "Untitled run";
  const time = runTimeLabel(run.created_at);
  // What the run found; until it has written something, what it was asked.
  const summary = run.answer_excerpt || run.prompt;
  return (
    <TableRow
      selected={selected}
      // A click anywhere on the row is a shortcut to its title button.
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("a, button")) return;
        onPick();
      }}
      className={wide ? "h-auto min-h-12 py-1.5" : "h-auto min-h-12 w-full min-w-0 py-1.5"}
    >
      <TableStickyCell
        widthClassName={wide ? "w-80 shrink-0" : "w-full min-w-0"}
        bgClassName={selected ? LIQUID_GLASS_SELECTED_CLASS : undefined}
        hover={!selected}
        className="flex-col items-start justify-center gap-0.5"
      >
        <button
          type="button"
          onClick={onPick}
          aria-pressed={selected}
          className="rounded text-left text-sm text-gray-900 [overflow-wrap:anywhere] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
        >
          {title}
        </button>
        <span className="line-clamp-2 text-xs text-gray-500 [overflow-wrap:anywhere]">{summary}</span>
        <span className="mt-0.5 inline-flex min-w-0 items-center gap-1 text-xs text-gray-500 [overflow-wrap:anywhere]">
          <RunSourceIcon source={run.source} />
          {runSourceName(run)}
        </span>
        {!wide && (
          <span className="mt-1 flex items-center gap-3">
            <RunStatusText run={run} className="text-xs" />
            <span className="text-xs tabular-nums text-gray-400">{time}</span>
          </span>
        )}
      </TableStickyCell>
      {wide && (
        <>
          <TableCell className="w-44 whitespace-normal pr-4">
            <RunStatusText run={run} />
          </TableCell>
          <TableCell className="w-20 pr-4 text-sm tabular-nums text-gray-500">{time}</TableCell>
        </>
      )}
    </TableRow>
  );
}

function RunsSkeleton() {
  return (
    <TableBody aria-hidden="true">
      <div className="px-3 pb-1 pt-4">
        <SkeletonLine className="w-16" />
      </div>
      {[1, 2, 3, 4].map((row) => (
        <TableRow key={row} interactive={false} className="h-auto min-h-12 py-1.5">
          <TableStickyCell widthClassName="w-80 shrink-0" className="flex-col items-start justify-center gap-1.5">
            <SkeletonLine className="w-48" />
            <SkeletonLine className="w-56" />
            <SkeletonLine className="w-28" />
          </TableStickyCell>
          <TableCell className="w-44 pr-4 max-md:hidden">
            <SkeletonLine className="w-24" />
          </TableCell>
          <TableCell className="w-20 pr-4 max-md:hidden">
            <SkeletonLine className="w-10" />
          </TableCell>
        </TableRow>
      ))}
    </TableBody>
  );
}
