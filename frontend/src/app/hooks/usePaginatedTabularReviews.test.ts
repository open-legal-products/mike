import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TabularReview } from "@/app/components/shared/types";
import { listTabularReviewIds, listTabularReviews } from "@/app/lib/mikeApi";
import { usePaginatedTabularReviews } from "./usePaginatedTabularReviews";

vi.mock("@/app/lib/mikeApi", () => ({
    listTabularReviews: vi.fn(),
    listTabularReviewIds: vi.fn(),
}));

const listTabularReviewsMock = vi.mocked(listTabularReviews);
const listTabularReviewIdsMock = vi.mocked(listTabularReviewIds);

function review(id: string): TabularReview {
    return {
        id,
        project_id: null,
        user_id: "user-1",
        title: `Review ${id}`,
        columns_config: [],
        document_ids: [],
        skill_id: null,
        created_at: "2026-07-27T00:00:00.000Z",
        updated_at: "2026-07-27T00:00:00.000Z",
    };
}

describe("usePaginatedTabularReviews", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("scopes selected IDs to the current search query", async () => {
        listTabularReviewsMock.mockResolvedValue([review("one")]);

        const { result, rerender } = renderHook(
            ({ search }) =>
                usePaginatedTabularReviews({
                    search,
                    selectionKey: search,
                }),
            { initialProps: { search: "" } },
        );

        await waitFor(() => expect(result.current.loading).toBe(false));
        act(() => result.current.setSelectedReviewIds(["one"]));
        expect(result.current.selectedReviewIds).toEqual(["one"]);

        rerender({ search: "another query" });
        expect(result.current.selectedReviewIds).toEqual([]);
    });

    it("blocks select all until the debounced search matches the typed search", async () => {
        const firstPageRows = Array.from({ length: 21 }, (_, index) =>
            review(`row-${index}`),
        );
        listTabularReviewsMock.mockResolvedValue(firstPageRows);

        const { result, rerender } = renderHook(
            ({ search, selectionKey }) =>
                usePaginatedTabularReviews({ search, selectionKey }),
            {
                initialProps: {
                    search: "",
                    selectionKey: "",
                },
            },
        );
        await waitFor(() => expect(result.current.loading).toBe(false));

        rerender({ search: "", selectionKey: "new search" });
        expect(result.current.selectingAll).toBe(true);

        await act(async () => {
            await result.current.selectAllMatching();
        });
        expect(listTabularReviewIdsMock).not.toHaveBeenCalled();
        expect(result.current.selectedReviewIds).toEqual([]);

        const matchingIds = [{ id: "matching", user_id: "user-1" }];
        listTabularReviewIdsMock.mockResolvedValueOnce(matchingIds);
        rerender({ search: "new search", selectionKey: "new search" });
        expect(result.current.selectingAll).toBe(false);

        await act(async () => {
            await result.current.selectAllMatching();
        });
        expect(listTabularReviewIdsMock).toHaveBeenCalledWith(undefined, {
            search: "new search",
            scope: "all",
        });
        expect(result.current.selectedReviewIds).toEqual(["matching"]);
    });

    it("clears a row selected during a debounced query transition", async () => {
        listTabularReviewsMock.mockResolvedValue([review("old-row")]);

        const { result, rerender } = renderHook(
            ({ search, selectionKey }) =>
                usePaginatedTabularReviews({ search, selectionKey }),
            {
                initialProps: {
                    search: "old",
                    selectionKey: "old",
                },
            },
        );
        await waitFor(() => expect(result.current.loading).toBe(false));

        rerender({ search: "old", selectionKey: "new" });
        act(() => result.current.setSelectedReviewIds(["old-row"]));
        expect(result.current.selectedReviewIds).toEqual(["old-row"]);

        rerender({ search: "new", selectionKey: "new" });
        expect(result.current.selectedReviewIds).toEqual([]);
    });

    it("aborts an obsolete request when the query changes", async () => {
        let firstSignal: AbortSignal | undefined;
        listTabularReviewsMock
            .mockImplementationOnce((_projectId, options) => {
                firstSignal = options?.signal;
                return new Promise<TabularReview[]>((_resolve, reject) => {
                    firstSignal?.addEventListener("abort", () => {
                        reject(new DOMException("Aborted", "AbortError"));
                    });
                });
            })
            .mockResolvedValueOnce([review("new")]);

        const { result, rerender } = renderHook(
            ({ search }) => usePaginatedTabularReviews({ search }),
            { initialProps: { search: "old" } },
        );
        await waitFor(() => expect(firstSignal).toBeDefined());

        rerender({ search: "new" });
        expect(firstSignal?.aborted).toBe(true);
        await waitFor(() =>
            expect(result.current.reviews).toEqual([review("new")]),
        );
        expect(result.current.error).toBeNull();
    });

    it("exposes initial-load errors and retries the query", async () => {
        listTabularReviewsMock
            .mockRejectedValueOnce(new Error("network unavailable"))
            .mockResolvedValueOnce([review("retry")]);

        const { result } = renderHook(() => usePaginatedTabularReviews({}));

        await waitFor(() =>
            expect(result.current.error?.message).toBe("network unavailable"),
        );
        act(() => result.current.retry());

        await waitFor(() =>
            expect(result.current.reviews).toEqual([review("retry")]),
        );
        expect(result.current.error).toBeNull();
    });

    it("selects every review matching the filters via a single lightweight ids request", async () => {
        // First page load: 30 rows + 1 to signal more pages exist.
        const firstPageRows = Array.from({ length: 31 }, (_, i) =>
            review(`row-${i}`),
        );
        listTabularReviewsMock.mockResolvedValueOnce(firstPageRows);

        const { result } = renderHook(() =>
            usePaginatedTabularReviews({ scope: "in-project" }),
        );
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.reviews).toHaveLength(30);
        expect(result.current.hasMore).toBe(true);

        // selectAllMatching should ask for ids only (not full review rows) —
        // this stands in for a filter match spanning far more than one page.
        const allMatches = Array.from({ length: 150 }, (_, i) => ({
            id: `all-${i}`,
            user_id: "user-1",
        }));
        listTabularReviewIdsMock.mockResolvedValueOnce(allMatches);

        await act(async () => {
            await result.current.selectAllMatching();
        });

        const expectedIds = allMatches.map((row) => row.id);
        expect(result.current.selectedReviewIds).toEqual(expectedIds);

        // It's a single round trip for ids/owners, not a loop over full pages.
        expect(listTabularReviewIdsMock).toHaveBeenCalledTimes(1);
        expect(listTabularReviewIdsMock).toHaveBeenCalledWith(undefined, {
            search: undefined,
            scope: "in-project",
        });
        // No extra calls to the full-row endpoint beyond the initial page load.
        expect(listTabularReviewsMock).toHaveBeenCalledTimes(1);

        // Ids beyond the loaded page still resolve an owner for bulk actions
        // (e.g. delete) that need to know who can delete each selection.
        expect(result.current.getReviewOwnerId("all-149")).toBe("user-1");
        expect(result.current.getReviewOwnerId("row-0")).toBe("user-1");
    });

    it("clears selectingAll when the search changes while the ids request is in flight", async () => {
        // 30 rows + 1 over-fetch row, so hasMore is true and select-all has
        // to go to the network.
        listTabularReviewsMock.mockResolvedValue(
            Array.from({ length: 31 }, (_, index) => review(`row-${index}`)),
        );
        let resolveIds!: (rows: { id: string; user_id: string }[]) => void;
        listTabularReviewIdsMock.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveIds = resolve;
                }),
        );

        const { result, rerender } = renderHook(
            ({ search }) => usePaginatedTabularReviews({ search }),
            { initialProps: { search: "" } },
        );
        await waitFor(() => expect(result.current.loading).toBe(false));

        let pending!: Promise<void>;
        act(() => {
            pending = result.current.selectAllMatching();
        });
        expect(result.current.selectingAll).toBe(true);

        // The user keeps typing: the list query is re-issued (and the list
        // request version bumps) while the ids request is still open.
        rerender({ search: "lease" });
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            resolveIds([{ id: "stale", user_id: "user-1" }]);
            await pending;
        });

        // The checkbox is usable again...
        expect(result.current.selectingAll).toBe(false);
        // ...and the ids fetched for the previous query were not applied.
        expect(result.current.selectedReviewIds).toEqual([]);
    });

    it("selects already-loaded reviews without a network request once everything is loaded", async () => {
        listTabularReviewsMock.mockResolvedValueOnce([
            review("one"),
            review("two"),
        ]);

        const { result } = renderHook(() => usePaginatedTabularReviews({}));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.hasMore).toBe(false);

        await act(async () => {
            await result.current.selectAllMatching();
        });

        expect(listTabularReviewIdsMock).not.toHaveBeenCalled();
        expect(result.current.selectedReviewIds).toEqual(["one", "two"]);
    });
});

describe("usePaginatedTabularReviews and the app's other tabs", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("reads a review table's rows again in place when another tab changes a review", async () => {
        let rows = Array.from({ length: 12 }, (_, index) => review(`row-${index}`));
        listTabularReviewsMock.mockImplementation(async () => rows);
        const seen: { loading: boolean; count: number }[] = [];
        // A table, not the sidebar: it does not retain its rows on its own
        // refreshes, and still must not empty for another tab's change.
        const { result } = renderHook(() => {
            const value = usePaginatedTabularReviews({});
            seen.push({ loading: value.loading, count: value.reviews.length });
            return value;
        });
        await waitFor(() => expect(result.current.reviews).toHaveLength(12));

        rows = [review("made-elsewhere"), ...rows];
        const before = seen.length;
        // A second channel of the same name stands in for another tab.
        const otherTab = new BroadcastChannel("mike:changes");
        otherTab.postMessage({ topic: "tabular-review" });
        otherTab.close();

        await waitFor(() =>
            expect(result.current.reviews[0]?.id).toBe("made-elsewhere"),
        );
        for (const state of seen.slice(before)) {
            expect(state.loading).toBe(false);
            expect(state.count).toBeGreaterThanOrEqual(12);
        }
    });

    it("does not bring back a review deleted here while that read was on its way", async () => {
        const rows = Array.from({ length: 12 }, (_, index) => review(`row-${index}`));
        listTabularReviewsMock.mockResolvedValueOnce(rows);
        const { result } = renderHook(() => usePaginatedTabularReviews({}));
        await waitFor(() => expect(result.current.reviews).toHaveLength(12));

        // The read starts, the review is deleted here, and then the read
        // answers with the list as it was before the delete.
        let answer!: (rows: ReturnType<typeof review>[]) => void;
        listTabularReviewsMock.mockImplementationOnce(
            () => new Promise((resolve) => { answer = resolve; }),
        );
        const otherTab = new BroadcastChannel("mike:changes");
        otherTab.postMessage({ topic: "tabular-review" });
        otherTab.close();
        await waitFor(() => expect(listTabularReviewsMock).toHaveBeenCalledTimes(2));
        act(() => {
            result.current.setReviews((current) =>
                current.filter((candidate) => candidate.id !== "row-3"),
            );
        });
        await act(async () => answer(rows));

        expect(result.current.reviews).toHaveLength(11);
        expect(result.current.reviews.map((row) => row.id)).not.toContain("row-3");
    });

    it("keeps a review renamed here while that read was on its way", async () => {
        const rows = Array.from({ length: 12 }, (_, index) => review(`row-${index}`));
        listTabularReviewsMock.mockResolvedValueOnce(rows);
        const { result } = renderHook(() => usePaginatedTabularReviews({}));
        await waitFor(() => expect(result.current.reviews).toHaveLength(12));

        // The read starts, the review is renamed here and saved, and then
        // the read answers with the list as it was before.
        let answer!: (rows: ReturnType<typeof review>[]) => void;
        listTabularReviewsMock.mockImplementationOnce(
            () => new Promise((resolve) => { answer = resolve; }),
        );
        const otherTab = new BroadcastChannel("mike:changes");
        otherTab.postMessage({ topic: "tabular-review" });
        otherTab.close();
        await waitFor(() => expect(listTabularReviewsMock).toHaveBeenCalledTimes(2));
        act(() => {
            result.current.setReviews((current) =>
                current.map((candidate) =>
                    candidate.id === "row-3" ? { ...candidate, title: "Renamed here" } : candidate,
                ),
            );
        });
        await act(async () => answer(rows));

        expect(result.current.reviews).toHaveLength(12);
        expect(result.current.reviews[3]).toMatchObject({ id: "row-3", title: "Renamed here" });
    });
});
