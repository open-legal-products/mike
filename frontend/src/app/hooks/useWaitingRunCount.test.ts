import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/lib/mikeApi", () => ({ getWaitingRunCount: vi.fn() }));

import { getWaitingRunCount } from "@/app/lib/mikeApi";
import { WAITING_RUN_POLL_MS, notifyRunsChanged, useWaitingRunCount } from "./useWaitingRunCount";

describe("useWaitingRunCount", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(getWaitingRunCount).mockReset();
  });

  it("reads the workspace's count and re-reads it on an interval", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(getWaitingRunCount).mockResolvedValueOnce(2).mockResolvedValueOnce(0);
    const { result } = renderHook(() => useWaitingRunCount("org-1"));
    await waitFor(() => expect(result.current).toBe(2));
    expect(getWaitingRunCount).toHaveBeenCalledWith("org-1");
    await act(async () => {
      vi.advanceTimersByTime(WAITING_RUN_POLL_MS);
    });
    await waitFor(() => expect(result.current).toBe(0));
  });

  it("stays at zero when the count cannot be read", async () => {
    vi.mocked(getWaitingRunCount).mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useWaitingRunCount(undefined));
    await waitFor(() => expect(getWaitingRunCount).toHaveBeenCalled());
    expect(result.current).toBe(0);
  });

  it("re-reads when runs change elsewhere on the page", async () => {
    vi.mocked(getWaitingRunCount).mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    const { result } = renderHook(() => useWaitingRunCount(undefined));
    await waitFor(() => expect(result.current).toBe(1));
    act(() => notifyRunsChanged());
    await waitFor(() => expect(result.current).toBe(0));
  });

  it("never shows an older read's answer after a newer one", async () => {
    let resolveFirst: (count: number) => void = () => {};
    vi.mocked(getWaitingRunCount)
      .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
      .mockResolvedValueOnce(0);
    const { result } = renderHook(() => useWaitingRunCount(undefined));
    act(() => notifyRunsChanged());
    await waitFor(() => expect(getWaitingRunCount).toHaveBeenCalledTimes(2));
    await act(async () => resolveFirst(2));
    expect(result.current).toBe(0);
  });

  it("never shows the previous workspace's count for the new one", async () => {
    let resolveSecond: (count: number) => void = () => {};
    vi.mocked(getWaitingRunCount)
      .mockResolvedValueOnce(3)
      .mockImplementationOnce(() => new Promise((resolve) => (resolveSecond = resolve)));
    const { result, rerender } = renderHook(({ workspace }) => useWaitingRunCount(workspace), {
      initialProps: { workspace: "org-1" as string | undefined },
    });
    await waitFor(() => expect(result.current).toBe(3));
    rerender({ workspace: "org-2" });
    expect(result.current).toBe(0);
    await act(async () => resolveSecond(1));
    expect(result.current).toBe(1);
  });

  it("does nothing while disabled", () => {
    const { result } = renderHook(() => useWaitingRunCount(undefined, false));
    expect(result.current).toBe(0);
    expect(getWaitingRunCount).not.toHaveBeenCalled();
  });
});
