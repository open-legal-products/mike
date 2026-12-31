import type { TabularReviewHistoryStatus } from "@mike/contracts";
import { subscribeOtherTabChanges } from "./crossTab";

type Activity = Pick<TabularReviewHistoryStatus, "id" | "updated_at" | "is_running" | "title" | "project_id" | "org_id"> &
    Partial<Pick<TabularReviewHistoryStatus, "is_complete">>;
type Listener = (statuses?: Activity[]) => void;
const listeners = new Set<Listener>();
let hearsOtherTabs = false;

/** Refresh workspace lists after a review is created, edited, or deleted. */
export function notifyTabularReviewsChanged(statuses?: Activity[]) {
    for (const listener of listeners) listener(statuses);
}

export function subscribeTabularReviewChanges(listener: Listener) {
    // A change made in another tab of the app refreshes the same lists.
    if (!hearsOtherTabs) {
        hearsOtherTabs = true;
        subscribeOtherTabChanges("tabular-review", () => notifyTabularReviewsChanged());
    }
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
