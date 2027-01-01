/**
 * Tells this app's other tabs that something changed, so a list showing it
 * can refresh without a reload. The desktop app opens each page in a tab of
 * one window, and a browser can have several tabs open on the app; both are
 * reached the same way.
 *
 * Only the kind of thing is sent, never its content: the other tab asks the
 * server again.
 */

const CHANNEL_NAME = "mike:changes";
/** Changes arriving together cause one refresh. */
const SETTLE_MS = 150;

export type ChangeTopic = "chat" | "projects" | "tabular-review";

const TOPIC_OF_PATH: [prefix: string, topic: ChangeTopic][] = [
    ["/chat", "chat"],
    ["/projects", "projects"],
    ["/tabular-review", "tabular-review"],
];

let channel: BroadcastChannel | null | undefined;
const listeners = new Map<ChangeTopic, Set<() => void>>();
const timers = new Map<ChangeTopic, ReturnType<typeof setTimeout>>();

function deliver(topic: ChangeTopic, heard: Set<() => void>) {
    if (timers.has(topic)) return;
    timers.set(
        topic,
        setTimeout(() => {
            timers.delete(topic);
            for (const listener of [...heard]) listener();
        }, SETTLE_MS),
    );
}

function open(): BroadcastChannel | null {
    if (channel !== undefined) return channel;
    if (typeof BroadcastChannel === "undefined") return (channel = null);
    channel = new BroadcastChannel(CHANNEL_NAME);
    // Outside a browser (tests) an open channel must not keep the process up.
    (channel as { unref?: () => void }).unref?.();
    channel.onmessage = (event: MessageEvent) => {
        const topic = (event.data as { topic?: unknown } | null)?.topic;
        const heard = typeof topic === "string" ? listeners.get(topic as ChangeTopic) : undefined;
        if (heard) deliver(topic as ChangeTopic, heard);
    };
    return channel;
}

/** Which kind of thing a request to the API changes, if any tab lists it. */
export function topicOfApiPath(path: string): ChangeTopic | null {
    for (const [prefix, topic] of TOPIC_OF_PATH) {
        if (path === prefix || path.startsWith(`${prefix}/`) || path.startsWith(`${prefix}?`)) {
            return topic;
        }
    }
    return null;
}

/** Tells the other tabs. This tab's own lists are the caller's to refresh. */
export function announceChange(topic: ChangeTopic) {
    try {
        open()?.postMessage({ topic });
    } catch {
        // A closed channel only means the other tabs refresh later.
    }
}

/** Runs `listener` when another tab announces a change of this kind. */
export function subscribeOtherTabChanges(topic: ChangeTopic, listener: () => void) {
    open();
    const set = listeners.get(topic) ?? new Set<() => void>();
    set.add(listener);
    listeners.set(topic, set);
    return () => {
        set.delete(listener);
    };
}
