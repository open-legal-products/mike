import { afterEach, describe, expect, it, vi } from "vitest";
import { notifyTabularReviewsChanged, subscribeTabularReviewChanges } from "./tabularReviewChanges";

const settled = () => new Promise((resolve) => setTimeout(resolve, 250));

describe("changes to tabular reviews", () => {
    const channels: BroadcastChannel[] = [];
    afterEach(() => {
        for (const channel of channels.splice(0)) channel.close();
    });

    it("tells its listeners, with the reviews that changed when they are known", () => {
        const listener = vi.fn();
        const unsubscribe = subscribeTabularReviewChanges(listener);
        notifyTabularReviewsChanged();
        expect(listener).toHaveBeenLastCalledWith(undefined);
        const statuses = [{ id: "r1", updated_at: "2026-01-01T00:00:00Z", is_running: true, title: "Leases", project_id: null, org_id: null }];
        notifyTabularReviewsChanged(statuses);
        expect(listener).toHaveBeenLastCalledWith(statuses);
        unsubscribe();
        notifyTabularReviewsChanged();
        expect(listener).toHaveBeenCalledTimes(2);
    });

    it("refreshes for a change made in another tab", async () => {
        const listener = vi.fn();
        const unsubscribe = subscribeTabularReviewChanges(listener);
        const other = new BroadcastChannel("mike:changes");
        channels.push(other);
        other.postMessage({ topic: "tabular-review" });
        await settled();
        expect(listener).toHaveBeenCalledExactlyOnceWith(undefined);
        unsubscribe();
    });
});
