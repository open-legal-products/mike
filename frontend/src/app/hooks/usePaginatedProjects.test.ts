/**
 * Select-all lifecycle for the paginated projects list. The header checkbox
 * is disabled while `selectingAll` is true, so the flag has to come back down
 * for every request that raised it — including one that is still open when
 * the user keeps typing in the search box.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/app/components/shared/types";
import { listProjectIds, listProjectsPage } from "@/app/lib/mikeApi";
import { usePaginatedProjects } from "./usePaginatedProjects";

vi.mock("@/app/lib/mikeApi", () => ({
    listProjectsPage: vi.fn(),
    listProjectIds: vi.fn(),
}));

const listProjectsPageMock = vi.mocked(listProjectsPage);
const listProjectIdsMock = vi.mocked(listProjectIds);

function project(id: string): Project {
    return {
        id,
        user_id: "user-1",
        name: `Project ${id}`,
        cm_number: null,
        practice: null,
        memory_enabled: false,
        created_at: "2026-09-01T00:00:00.000Z",
        updated_at: "2026-09-01T00:00:00.000Z",
    };
}

describe("usePaginatedProjects select-all", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("clears selectingAll when the search changes while the ids request is in flight", async () => {
        // 30 rows + 1 over-fetch row, so hasMore is true and select-all has
        // to go to the network.
        listProjectsPageMock.mockResolvedValue(
            Array.from({ length: 31 }, (_, index) => project(`row-${index}`)),
        );
        let resolveIds!: (rows: { id: string; user_id: string }[]) => void;
        listProjectIdsMock.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveIds = resolve;
                }),
        );

        const { result, rerender } = renderHook(
            ({ search }) => usePaginatedProjects({ search }),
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
        rerender({ search: "acme" });
        await waitFor(() => expect(result.current.loading).toBe(false));

        await act(async () => {
            resolveIds([{ id: "stale", user_id: "user-1" }]);
            await pending;
        });

        // The checkbox is usable again...
        expect(result.current.selectingAll).toBe(false);
        // ...and the ids fetched for the previous query were not applied.
        expect(result.current.selectedProjectIds).toEqual([]);
    });
});

describe("usePaginatedProjects and the app's other tabs", () => {
    let rows: Project[] = [];
    // A second channel of the same name stands in for another tab.
    const announceFromAnotherTab = () => {
        const otherTab = new BroadcastChannel("mike:changes");
        otherTab.postMessage({ topic: "projects" });
        otherTab.close();
    };

    beforeEach(() => {
        vi.clearAllMocks();
        rows = Array.from({ length: 45 }, (_, index) => project(`row-${index}`));
        listProjectsPageMock.mockImplementation(async (query) => {
            const from = query?.offset ?? 0;
            return rows.slice(from, from + (query?.limit ?? rows.length));
        });
    });

    function renderList() {
        const seen: { loading: boolean; count: number }[] = [];
        const view = renderHook(() => {
            const value = usePaginatedProjects({});
            seen.push({ loading: value.loading, count: value.projects.length });
            return value;
        });
        return { ...view, seen };
    }

    it("reads the loaded pages again in place when another tab changes a project", async () => {
        const { result, seen } = renderList();
        await waitFor(() => expect(result.current.projects).toHaveLength(30));
        await act(() => result.current.loadMore());
        expect(result.current.projects).toHaveLength(45);
        expect(result.current.hasMore).toBe(false);

        rows = [project("made-elsewhere"), ...rows];
        const before = seen.length;
        listProjectsPageMock.mockClear();
        announceFromAnotherTab();

        await waitFor(() =>
            expect(result.current.projects[0]?.id).toBe("made-elsewhere"),
        );
        // Both pages that were on screen, and neither an empty table nor its
        // loading state on the way.
        expect(result.current.projects).toHaveLength(46);
        expect(listProjectsPageMock.mock.calls.map(([query]) => query?.offset)).toEqual([
            undefined,
            30,
        ]);
        for (const state of seen.slice(before)) {
            expect(state.loading).toBe(false);
            expect(state.count).toBeGreaterThanOrEqual(45);
        }
    });

    it("keeps the rows on screen when that read fails", async () => {
        const { result } = renderList();
        await waitFor(() => expect(result.current.projects).toHaveLength(30));

        listProjectsPageMock.mockClear();
        listProjectsPageMock.mockRejectedValueOnce(new Error("offline"));
        announceFromAnotherTab();

        await waitFor(() => expect(listProjectsPageMock).toHaveBeenCalledTimes(1));
        await act(async () => {});
        expect(result.current.projects).toHaveLength(30);
        expect(result.current.error).toBeNull();
        expect(result.current.hasMore).toBe(true);
    });

    it("starts over, not in place, when the query changed since the rows were read", async () => {
        const seen: number[] = [];
        const { result, rerender } = renderHook(
            ({ search }) => {
                const value = usePaginatedProjects({ search });
                seen.push(value.projects.length);
                return value;
            },
            { initialProps: { search: "" } },
        );
        await waitFor(() => expect(result.current.projects).toHaveLength(30));

        // The announcement and a new search arrive together: the rows of
        // the old search are not kept for the new one.
        const before = seen.length;
        announceFromAnotherTab();
        rerender({ search: "lease" });
        await waitFor(() => expect(seen.slice(before)).toContain(0));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.projects).toHaveLength(30);
    });
});
