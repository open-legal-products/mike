/**
 * Select-all lifecycle for the paginated projects list. The header checkbox
 * is disabled while `selectingAll` is true, so the flag has to come back down
 * for every request that raised it — including one that is still open when
 * the user keeps typing in the search box.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/app/components/shared/types";
import { reportError } from "@/app/lib/errorReporting";
import { listProjectIds, listProjectsPage } from "@/app/lib/mikeApi";
import { usePaginatedProjects } from "./usePaginatedProjects";

// The real channel between tabs, with the listeners kept so a test can say
// exactly when an announcement arrives.
const otherTabListeners = vi.hoisted(() => [] as (() => void)[]);
vi.mock("@/app/lib/crossTab", async (original) => {
    const real = await original<typeof import("@/app/lib/crossTab")>();
    return {
        ...real,
        subscribeOtherTabChanges: (...args: Parameters<typeof real.subscribeOtherTabChanges>) => {
            otherTabListeners.push(args[1]);
            return real.subscribeOtherTabChanges(...args);
        },
    };
});

vi.mock("@/app/lib/errorReporting", async (original) => ({
    ...(await original<typeof import("@/app/lib/errorReporting")>()),
    reportError: vi.fn(),
}));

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

    it("reports a fault from that read, which nothing on screen shows", async () => {
        const { result } = renderList();
        await waitFor(() => expect(result.current.projects).toHaveLength(30));

        // An answer that could not be read: nobody else has reported it.
        const unreadable = new SyntaxError("Unexpected token < in JSON");
        listProjectsPageMock.mockRejectedValueOnce(unreadable);
        announceFromAnotherTab();

        await waitFor(() =>
            expect(vi.mocked(reportError)).toHaveBeenCalledWith(
                unreadable,
                expect.objectContaining({
                    tags: expect.objectContaining({ operation: "projects.list" }),
                }),
            ),
        );
        expect(result.current.projects).toHaveLength(30);
        expect(result.current.error).toBeNull();
    });

    /** The next read of the list waits until the test answers it. */
    function holdNextRead() {
        let answer!: (rows: Project[]) => void;
        listProjectsPageMock.mockImplementationOnce(
            () => new Promise((resolve) => { answer = resolve; }),
        );
        return (rows: Project[]) => answer(rows);
    }

    it("does not bring back a project deleted here while that read was on its way", async () => {
        const { result } = renderList();
        await waitFor(() => expect(result.current.projects).toHaveLength(30));
        const beforeDelete = rows.slice(0, 31);

        // The read starts, the project is deleted here, and then the read
        // answers with the list as it was before the delete.
        listProjectsPageMock.mockClear();
        const answer = holdNextRead();
        announceFromAnotherTab();
        await waitFor(() => expect(listProjectsPageMock).toHaveBeenCalledTimes(1));
        act(() => {
            result.current.setProjects((current) =>
                current.filter((candidate) => candidate.id !== "row-3"),
            );
        });
        expect(result.current.projects).toHaveLength(29);
        await act(async () => answer(beforeDelete));

        expect(result.current.projects).toHaveLength(29);
        expect(result.current.projects.map((row) => row.id)).not.toContain("row-3");

        // Put back by the screen (its delete failed), it counts again.
        act(() => {
            result.current.setProjects((current) => [project("row-3"), ...current]);
        });
        announceFromAnotherTab();
        await waitFor(() => expect(listProjectsPageMock).toHaveBeenCalledTimes(2));
        await act(async () => {});
        expect(result.current.projects.map((row) => row.id)).toContain("row-3");
    });

    it("keeps a project renamed here while that read was on its way", async () => {
        const { result } = renderList();
        await waitFor(() => expect(result.current.projects).toHaveLength(30));
        const beforeRename = rows.slice(0, 31);

        // The read starts, the project is renamed here and saved, and then
        // the read answers with the list as it was before.
        listProjectsPageMock.mockClear();
        const answer = holdNextRead();
        announceFromAnotherTab();
        await waitFor(() => expect(listProjectsPageMock).toHaveBeenCalledTimes(1));
        act(() => {
            result.current.setProjects((current) =>
                current.map((candidate) =>
                    candidate.id === "row-3" ? { ...candidate, name: "Renamed here" } : candidate,
                ),
            );
        });
        await act(async () => answer(beforeRename));

        expect(result.current.projects).toHaveLength(30);
        expect(result.current.projects[3]).toMatchObject({ id: "row-3", name: "Renamed here" });

        // A read that begins after the rename has the server's word on it.
        rows = rows.map((row) => (row.id === "row-3" ? { ...row, name: "Renamed elsewhere since" } : row));
        announceFromAnotherTab();
        await waitFor(() => expect(result.current.projects[3]?.name).toBe("Renamed elsewhere since"));
    });

    it("holds the next page until that read has landed", async () => {
        const { result } = renderList();
        await waitFor(() => expect(result.current.projects).toHaveLength(30));

        listProjectsPageMock.mockClear();
        const answer = holdNextRead();
        announceFromAnotherTab();
        await waitFor(() => expect(listProjectsPageMock).toHaveBeenCalledTimes(1));

        // Asked for while the first page is being read again: a page added
        // now would be replaced by that read, and leave a hole behind it.
        await act(() => result.current.loadMore());
        expect(listProjectsPageMock).toHaveBeenCalledTimes(1);

        await act(async () => answer(rows.slice(0, 31)));
        await act(() => result.current.loadMore());
        expect(listProjectsPageMock).toHaveBeenCalledTimes(2);
        expect(result.current.projects).toHaveLength(45);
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
        act(() => {
            otherTabListeners.at(-1)?.();
            rerender({ search: "lease" });
        });
        await waitFor(() => expect(seen.slice(before)).toContain(0));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current.projects).toHaveLength(30);
    });
});
