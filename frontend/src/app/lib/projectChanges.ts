type Listener = () => void;
const listeners = new Set<Listener>();

/** Refresh lists of projects after one is created, renamed or deleted. */
export function notifyProjectsChanged() {
    for (const listener of listeners) listener();
}

export function subscribeProjectChanges(listener: Listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
