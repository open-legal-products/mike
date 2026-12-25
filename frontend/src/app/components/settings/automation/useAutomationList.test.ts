import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useAutomationList } from "./useAutomationList";

describe("useAutomationList", () => {
  it("does not show a read that started before a change over it, and reads again", async () => {
    let finishFirst: (rows: string[]) => void = () => {};
    const read = vi
      .fn<() => Promise<string[]>>()
      .mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
      .mockResolvedValueOnce(["old", "new"]);
    const { result } = renderHook(() => useAutomationList(read, vi.fn()));
    // A row is made while the first read is out.
    act(() => result.current.change((current) => [...(current ?? []), "new"]));
    await act(async () => finishFirst(["old"]));
    await waitFor(() => expect(result.current.rows).toEqual(["old", "new"]));
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("shows only the newest of overlapping reads", async () => {
    let finishFirst: (rows: string[]) => void = () => {};
    const read = vi
      .fn<() => Promise<string[]>>()
      .mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
      .mockResolvedValueOnce(["newer"]);
    const { result } = renderHook(() => useAutomationList(read, vi.fn()));
    await act(async () => {
      await result.current.load();
    });
    expect(result.current.rows).toEqual(["newer"]);
    await act(async () => finishFirst(["older"]));
    expect(result.current.rows).toEqual(["newer"]);
  });

  it("reports a failed read", async () => {
    const onError = vi.fn();
    const error = new Error("offline");
    const read = () => Promise.reject(error);
    const { result } = renderHook(() => useAutomationList(read, onError));
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(onError).toHaveBeenCalledWith(error);
  });
});
