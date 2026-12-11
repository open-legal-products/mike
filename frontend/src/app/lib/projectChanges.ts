/**
 * Projects changed somewhere other than the page showing them: today, by the
 * assistant (see docs/workspace-tools.md). Lists and an open project subscribe
 * so what is on screen agrees with what the assistant just reported.
 */
export type ProjectChange = {
    action: "create" | "update" | "delete";
    /** The project that changed, when the change named one. */
    id?: string;
};

type Listener = (change: ProjectChange) => void;
const listeners = new Set<Listener>();

export function notifyProjectsChanged(change: ProjectChange) {
    for (const listener of listeners) listener(change);
}

export function subscribeProjectChanges(listener: Listener) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
