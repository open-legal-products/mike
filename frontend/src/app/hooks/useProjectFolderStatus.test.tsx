import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    MISSING_POLL_MS,
    READING_POLL_MS,
    useProjectFolderStatus,
} from "./useProjectFolderStatus";

vi.mock("@/app/lib/target", () => ({ DESKTOP: true }));

const { getProjectFolderStatus, fileChangeListeners } = vi.hoisted(() => ({
    getProjectFolderStatus: vi.fn(),
    fileChangeListeners: new Map<string, () => void>(),
}));

vi.mock("@/app/lib/mikeApi", () => ({ getProjectFolderStatus }));
vi.mock("@/app/lib/projectFolders", () => ({
    isReadingDocuments: (status: { documents: number; read: number } | null) =>
        !!status && status.read < status.documents,
}));
vi.mock("@/app/lib/localFilesChanges", () => ({
    subscribeLocalFileChanges: (
        scope: { project: string },
        listener: () => void,
    ) => {
        fileChangeListeners.set(scope.project, listener);
        return () => fileChangeListeners.delete(scope.project);
    },
}));

const status = (patch: Record<string, unknown> = {}) => ({
    folder: "/Users/ada/Documents/Lease",
    kind: "existing",
    missing: false,
    documents: 10,
    read: 10,
    unreadable: 0,
    ...patch,
});

function setVisibility(state: "visible" | "hidden") {
    Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => state,
    });
    document.dispatchEvent(new Event("visibilitychange"));
}

/** Let the request in flight answer. */
const settle = () => act(async () => {});

describe("useProjectFolderStatus", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        getProjectFolderStatus.mockReset();
        fileChangeListeners.clear();
        setVisibility("visible");
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it("asks once when the project opens, and not again while all is well", async () => {
        getProjectFolderStatus.mockResolvedValue(status());
        const { result } = renderHook(() => useProjectFolderStatus("p1"));
        expect(result.current.status).toBeNull();
        await settle();

        expect(result.current.status).toEqual(status());
        expect(getProjectFolderStatus).toHaveBeenCalledWith("p1");
        await act(async () => {
            await vi.advanceTimersByTimeAsync(60_000);
        });
        expect(getProjectFolderStatus).toHaveBeenCalledTimes(1);
    });

    it("asks every two seconds while documents are being read, and stops when they are", async () => {
        getProjectFolderStatus
            .mockResolvedValueOnce(status({ documents: 214, read: 128 }))
            .mockResolvedValueOnce(status({ documents: 214, read: 190 }))
            .mockResolvedValue(status({ documents: 214, read: 214 }));
        const { result } = renderHook(() => useProjectFolderStatus("p1"));
        await settle();
        expect(result.current.status?.read).toBe(128);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(READING_POLL_MS);
        });
        expect(result.current.status?.read).toBe(190);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(READING_POLL_MS);
        });
        expect(result.current.status?.read).toBe(214);
        expect(getProjectFolderStatus).toHaveBeenCalledTimes(3);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(60_000);
        });
        expect(getProjectFolderStatus).toHaveBeenCalledTimes(3);
    });

    it("does not ask while the page is hidden, and asks when it is back", async () => {
        getProjectFolderStatus.mockResolvedValue(
            status({ documents: 214, read: 128 }),
        );
        renderHook(() => useProjectFolderStatus("p1"));
        await settle();
        expect(getProjectFolderStatus).toHaveBeenCalledTimes(1);

        act(() => setVisibility("hidden"));
        await act(async () => {
            await vi.advanceTimersByTimeAsync(READING_POLL_MS * 5);
        });
        expect(getProjectFolderStatus).toHaveBeenCalledTimes(1);

        act(() => setVisibility("visible"));
        await settle();
        expect(getProjectFolderStatus).toHaveBeenCalledTimes(2);
    });

    it("looks for a missing folder every five seconds until it is found", async () => {
        getProjectFolderStatus
            .mockResolvedValueOnce(status({ missing: true }))
            .mockResolvedValueOnce(status({ missing: true }))
            .mockResolvedValue(status());
        const { result } = renderHook(() => useProjectFolderStatus("p1"));
        await settle();
        expect(result.current.status?.missing).toBe(true);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(MISSING_POLL_MS - 1);
        });
        expect(getProjectFolderStatus).toHaveBeenCalledTimes(1);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1);
        });
        expect(getProjectFolderStatus).toHaveBeenCalledTimes(2);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(MISSING_POLL_MS);
        });
        expect(result.current.status?.missing).toBe(false);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(60_000);
        });
        expect(getProjectFolderStatus).toHaveBeenCalledTimes(3);
    });

    it("asks again when the project's files change on disk", async () => {
        getProjectFolderStatus
            .mockResolvedValueOnce(status())
            .mockResolvedValue(status({ missing: true }));
        const { result } = renderHook(() => useProjectFolderStatus("p1"));
        await settle();
        expect(result.current.status?.missing).toBe(false);

        await act(async () => fileChangeListeners.get("p1")?.());
        expect(result.current.status?.missing).toBe(true);
    });

    it("asks again on request, and keeps what it knew when asking fails", async () => {
        getProjectFolderStatus
            .mockResolvedValueOnce(status({ missing: true }))
            .mockRejectedValueOnce(new Error("offline"))
            .mockResolvedValue(status());
        const { result } = renderHook(() => useProjectFolderStatus("p1"));
        await settle();

        await act(() => result.current.refresh());
        expect(result.current.status?.missing).toBe(true);
        await act(() => result.current.refresh());
        expect(result.current.status?.missing).toBe(false);
    });

    // A look taken before the folder was found can answer after the look
    // taken once it was. It must not put the notice back.
    it("keeps the answer to the later question when an earlier one answers last", async () => {
        getProjectFolderStatus.mockResolvedValue(status({ missing: true }));
        const { result } = renderHook(() => useProjectFolderStatus("p1"));
        await settle();
        expect(result.current.status?.missing).toBe(true);

        let answerEarlier: (value: unknown) => void = () => {};
        getProjectFolderStatus.mockReturnValueOnce(
            new Promise((resolve) => {
                answerEarlier = resolve;
            }),
        );
        getProjectFolderStatus.mockResolvedValueOnce(status());
        let earlier: Promise<unknown> = Promise.resolve();
        let later: Promise<unknown> = Promise.resolve();
        await act(async () => {
            earlier = result.current.refresh();
            later = result.current.refresh();
            await later;
        });
        expect(result.current.status?.missing).toBe(false);
        expect(await later).toEqual(status());

        await act(async () => {
            answerEarlier(status({ missing: true }));
            await earlier;
        });
        expect(result.current.status?.missing).toBe(false);
        // Whoever asked is still told what their own question was answered.
        expect(await earlier).toEqual(status({ missing: true }));
    });

    it("says nothing of one project with another's answer", async () => {
        getProjectFolderStatus.mockResolvedValueOnce(status({ missing: true }));
        const { result, rerender } = renderHook(
            ({ id }) => useProjectFolderStatus(id),
            { initialProps: { id: "p1" as string | null } },
        );
        await settle();
        expect(result.current.status?.missing).toBe(true);

        getProjectFolderStatus.mockReturnValue(new Promise(() => {}));
        rerender({ id: "p2" });
        expect(result.current.status).toBeNull();
        expect(getProjectFolderStatus).toHaveBeenLastCalledWith("p2");
    });

    it("asks nothing without a project", async () => {
        const { result } = renderHook(() => useProjectFolderStatus(null));
        await settle();
        expect(result.current.status).toBeNull();
        expect(getProjectFolderStatus).not.toHaveBeenCalled();
    });
});
