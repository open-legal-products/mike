import {
    useCallback,
    useEffect,
    useRef,
    useState,
    type Dispatch,
    type SetStateAction,
} from "react";
import type { Project } from "@/app/components/shared/types";
import { listProjectIds, listProjectsPage } from "@/app/lib/mikeApi";
import { appendUniqueRows, paginationError, splitOverfetchedPage } from "@/app/lib/paginatedRows";
import { subscribeProjectChanges } from "@/app/lib/projectChanges";
import { useWorkspaceParam } from "@/app/contexts/WorkspaceContext";

export type ProjectSortKey =
  | "name"
  | "cm"
  | "files"
  | "chats"
  | "reviews"
  | "created";
export type ProjectSortDirection = "asc" | "desc";
// "public" and "nonpublic" back the Public and Private tabs: open to the
// whole organization, or not (private to its creator, or shared with
// individuals).
export type ProjectScope =
    | "all"
    | "mine"
    | "shared"
    | "collaborative"
    | "private"
    | "public"
    | "nonpublic";

const PAGE_SIZE = 30;

// Server-side-paginated projects list, cloned from usePaginatedTabularReviews
// (same shape: limit+1 over-fetch to derive hasMore without a count query,
// queryKey-scoped selection state so changing filters can't leak stale
// selection, and a "select all matching" path that fetches ids only once
// everything visible has already been paged in). There's no shared paginated-
// list primitive in this codebase yet — cloning matches the existing
// per-entity convention rather than introducing a generic hook for two users.
export function usePaginatedProjects(options: {
    search?: string;
    selectionKey?: string;
    scope?: ProjectScope;
    practiceFilter?: string | null;
    ownerUserIdFilter?: string | null;
    sort?: {
        key: ProjectSortKey;
        direction: ProjectSortDirection;
    } | null;
}) {
    const [projects, setProjects] = useState<Project[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadingMore, setLoadingMore] = useState(false);
    const [hasMore, setHasMore] = useState(true);
    const [error, setError] = useState<Error | null>(null);
    const [loadMoreError, setLoadMoreError] = useState<Error | null>(null);
    const [selectingAllRequest, setSelectingAllRequest] = useState(false);
    const [retryVersion, setRetryVersion] = useState(0);
    const requestVersionRef = useRef(0);
    // Select-all owns its own counter. requestVersionRef tracks the list
    // query, and a search/scope/sort change bumps it while an ids request is
    // still in flight — gating the "done" flag on that version left the
    // header checkbox disabled until the next full reload.
    const selectAllRequestRef = useRef(0);
    const loadingMoreRef = useRef(false);
    const loadMoreControllerRef = useRef<AbortController | null>(null);
    // Set when the next load is a refresh of the query already on screen
    // (the assistant changed a project), not a new query: see below.
    const refreshInPlaceRef = useRef(false);
    const loadedRequestKeyRef = useRef<string | null>(null);

    // The active workspace narrows the list like any other filter: a change
    // resets the pages and the selection through the query key below.
    const workspace = useWorkspaceParam();
    const {
        search,
        selectionKey,
        scope = "all",
        practiceFilter = null,
        ownerUserIdFilter = null,
        sort,
    } = options;
    const sortKey = sort?.key;
    const sortDirection = sort?.direction;
    const selectionQueryPending =
        selectionKey !== undefined && selectionKey !== search;
    const queryKey = JSON.stringify([
        selectionKey ?? null,
        search ?? null,
        workspace ?? null,
        scope,
        practiceFilter,
        ownerUserIdFilter,
        sortKey ?? null,
        sortDirection ?? null,
    ]);
    const [selection, setSelection] = useState<{
        queryKey: string;
        ids: string[];
    }>({ queryKey, ids: [] });
    const selectedProjectIds =
        selection.queryKey === queryKey ? selection.ids : [];
  const setSelectedProjectIds: Dispatch<SetStateAction<string[]>> = useCallback(
            (value) => {
                setSelection((current) => {
        const currentIds = current.queryKey === queryKey ? current.ids : [];
        const ids = typeof value === "function" ? value(currentIds) : value;
                    return { queryKey, ids };
                });
            },
            [queryKey],
        );
    // Owner lookup for project ids that "select all matching" pulled in but
    // that haven't been paged into `projects` yet — bulk actions (e.g.
    // delete) need the owning user_id without fetching each project's full
    // payload.
    const [selectAllOwners, setSelectAllOwners] = useState<{
        queryKey: string;
        ownerById: Record<string, string>;
    }>({ queryKey, ownerById: {} });
    const getProjectOwnerId = useCallback(
        (id: string): string | undefined => {
            const loaded = projects.find((project) => project.id === id);
            if (loaded) return loaded.user_id;
            return selectAllOwners.queryKey === queryKey
                ? selectAllOwners.ownerById[id]
                : undefined;
        },
        [projects, selectAllOwners, queryKey],
    );

    // A project the assistant created, renamed or deleted (lib/projectChanges)
    // reloads the first page of the query on screen. The rows stay where they
    // are until the new ones arrive, so the table does not drop to its
    // loading state for a change the user is watching happen; a deleted
    // project also leaves the selection, where it could only fail later.
    useEffect(
        () =>
            subscribeProjectChanges((change) => {
                if (change.action === "delete" && change.id) {
                    setSelection((current) => ({
                        ...current,
                        ids: current.ids.filter((id) => id !== change.id),
                    }));
                }
                refreshInPlaceRef.current = true;
                setRetryVersion((current) => current + 1);
            }),
        [],
    );

    useEffect(() => {
        const requestVersion = ++requestVersionRef.current;
        const controller = new AbortController();
        // Only for the query already on screen: a filter changed in the same
        // render is a new query and loads like one.
        const requestKey = JSON.stringify([
            scope,
            practiceFilter,
            ownerUserIdFilter,
            search,
            workspace,
            sortDirection,
            sortKey,
        ]);
        const inPlace =
            refreshInPlaceRef.current &&
            loadedRequestKeyRef.current === requestKey;
        refreshInPlaceRef.current = false;
        loadedRequestKeyRef.current = requestKey;
        loadMoreControllerRef.current?.abort();
        loadMoreControllerRef.current = null;
        loadingMoreRef.current = false;
        setLoadingMore(false);
        setLoadMoreError(null);
        if (!inPlace) {
            setProjects([]);
            setHasMore(true);
            setError(null);
            setLoading(true);
        }

        void listProjectsPage({
            limit: PAGE_SIZE + 1,
            search: search || undefined,
            workspace,
            scope,
            practice: practiceFilter || undefined,
            ownerUserId: ownerUserIdFilter || undefined,
            sortKey,
            sortDirection,
            signal: controller.signal,
        })
            .then((rows) => {
                if (requestVersion !== requestVersionRef.current) return;
        const firstPage = splitOverfetchedPage(rows, PAGE_SIZE);
                setProjects(firstPage.rows);
                setHasMore(firstPage.hasMore);
            })
            .catch((error) => {
                if (
                    controller.signal.aborted ||
                    requestVersion !== requestVersionRef.current
                )
                    return;
                console.error("[projects] failed to load", error);
                // A failed refresh leaves the rows that were already loaded.
                if (inPlace) return;
        setError(paginationError(error, "Unable to load projects"));
                setHasMore(false);
            })
            .finally(() => {
                if (
                    !controller.signal.aborted &&
                    requestVersion === requestVersionRef.current
                )
                    setLoading(false);
            });
        return () => {
            controller.abort();
            loadMoreControllerRef.current?.abort();
        };
    }, [
        retryVersion,
        scope,
        practiceFilter,
        ownerUserIdFilter,
        search,
        workspace,
        sortDirection,
        sortKey,
    ]);

    const loadMore = useCallback(async () => {
        if (loading || loadingMoreRef.current || !hasMore) return;

        const requestVersion = requestVersionRef.current;
        const offset = projects.length;
        const controller = new AbortController();
        loadMoreControllerRef.current?.abort();
        loadMoreControllerRef.current = controller;
        loadingMoreRef.current = true;
        setLoadingMore(true);
        setLoadMoreError(null);

        try {
            const rows = await listProjectsPage({
                limit: PAGE_SIZE + 1,
                offset,
                search: search || undefined,
                workspace,
                scope,
                practice: practiceFilter || undefined,
                ownerUserId: ownerUserIdFilter || undefined,
                sortKey,
                sortDirection,
                signal: controller.signal,
            });
            if (requestVersion !== requestVersionRef.current) return;

      const nextPage = splitOverfetchedPage(rows, PAGE_SIZE);
      setProjects((current) => appendUniqueRows(current, nextPage.rows));
            setHasMore(nextPage.hasMore);
        } catch (error) {
            if (
                !controller.signal.aborted &&
                requestVersion === requestVersionRef.current
            ) {
                console.error("[projects] failed to load more", error);
        setLoadMoreError(paginationError(error, "Unable to load projects"));
            }
        } finally {
            if (
                requestVersion === requestVersionRef.current &&
                loadMoreControllerRef.current === controller
            ) {
                loadMoreControllerRef.current = null;
                loadingMoreRef.current = false;
                setLoadingMore(false);
            }
        }
    }, [
        hasMore,
        loading,
        projects.length,
        scope,
        practiceFilter,
        ownerUserIdFilter,
        search,
        workspace,
        sortDirection,
        sortKey,
    ]);
    const retry = useCallback(() => {
        setRetryVersion((current) => current + 1);
    }, []);

    // Selects every project matching the current filters, not just the
    // page(s) already loaded — a plain "select loaded rows" checkbox is
    // misleading once results span more than one page. Fetches only ids (+
    // owner), not full project payloads, since that's all a bulk selection
    // needs.
    const selectAllMatching = useCallback(async () => {
        if (selectionQueryPending) return;

        if (!hasMore) {
            setSelectedProjectIds(projects.map((project) => project.id));
            return;
        }

        const requestVersion = requestVersionRef.current;
        const selectAllRequest = ++selectAllRequestRef.current;
        setSelectingAllRequest(true);
        try {
            const rows = await listProjectIds({
                search: search || undefined,
                workspace,
                scope,
                practice: practiceFilter || undefined,
                ownerUserId: ownerUserIdFilter || undefined,
            });
            if (requestVersion !== requestVersionRef.current) return;

            setSelectAllOwners({
                queryKey,
        ownerById: Object.fromEntries(rows.map((row) => [row.id, row.user_id])),
            });
            setSelectedProjectIds(rows.map((row) => row.id));
        } catch (error) {
            // Call sites fire this with `void`, so without a catch a failed
            // id fetch is an unhandled rejection and the checkbox just
            // silently does nothing. Surface it the way loadMore does.
            if (requestVersion === requestVersionRef.current) {
                console.error("[projects] failed to select all matching", error);
                setLoadMoreError(
                    paginationError(error, "Unable to select all projects"),
                );
            }
        } finally {
            // Clear for the request that set the flag, whatever the list
            // query has moved on to meanwhile. A newer select-all owns the
            // flag instead.
            if (selectAllRequest === selectAllRequestRef.current) {
                setSelectingAllRequest(false);
            }
        }
    }, [
        hasMore,
        queryKey,
        projects,
        scope,
        practiceFilter,
        ownerUserIdFilter,
        search,
        workspace,
        selectionQueryPending,
        setSelectedProjectIds,
    ]);

    return {
        projects,
        setProjects,
        loading,
        loadingMore,
        hasMore,
        error,
        loadMoreError,
        loadMore,
        retry,
        selectedProjectIds,
        setSelectedProjectIds,
        selectAllMatching,
        selectingAll: selectingAllRequest || selectionQueryPending,
        getProjectOwnerId,
    };
}
