import { expect, it, vi } from "vitest";
import {
    notifyProjectsChanged,
    subscribeProjectChanges,
} from "./projectChanges";

it("tells every subscriber what changed until it unsubscribes", () => {
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = subscribeProjectChanges(first);
    subscribeProjectChanges(second);

    notifyProjectsChanged({ action: "create", id: "p1" });
    stopFirst();
    notifyProjectsChanged({ action: "delete", id: "p1" });

    expect(first.mock.calls).toEqual([[{ action: "create", id: "p1" }]]);
    expect(second.mock.calls).toEqual([
        [{ action: "create", id: "p1" }],
        [{ action: "delete", id: "p1" }],
    ]);
});
