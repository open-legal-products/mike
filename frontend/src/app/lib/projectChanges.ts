import { subscribeOtherTabChanges } from "./crossTab";

type Listener = () => void;
const listeners = new Set<Listener>();
let hearsOtherTabs = false;

/** Refresh lists of projects after one is created, renamed or deleted. */
export function notifyProjectsChanged() {
    for (const listener of listeners) listener();
}

export function subscribeProjectChanges(listener: Listener) {
    // A change made in another tab of the app refreshes the same lists.
    if (!hearsOtherTabs) {
        hearsOtherTabs = true;
        subscribeOtherTabChanges("projects", notifyProjectsChanged);
    }
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
