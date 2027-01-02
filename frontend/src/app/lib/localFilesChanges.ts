/**
 * Desktop: documents are files, and a file can change while Mike is open:
 * saved in Word, renamed in Finder, dropped into the folder. The backend
 * takes the change in within a second or two; this tells the lists on screen
 * to ask again, so the change shows without a reload.
 *
 * One timer per page, running only while something is listening and the
 * page is visible. A listener hears that its folder changed, never what
 * changed.
 */

import { getLocalFilesRevisions, type LocalFilesRevisions } from "./mikeApi";
import { DESKTOP } from "./target";

/** The Library, or one project's folder. */
export type LocalFilesScope = "library" | { project: string };

const POLL_MS = 2_000;
/** How long one answer is waited for before the next tick may ask again. */
const ANSWER_WITHIN_MS = 10_000;

type Listener = () => void;
const listeners = new Map<string, Set<Listener>>();
let seen: LocalFilesRevisions | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
// The request under way, if any. Only its answer is taken: one that comes
// after it was given up on, or after the listening stopped, is nobody's.
let asking: AbortController | null = null;
// There is nothing yet to compare an answer with, and the lists on screen
// are older than the first answer will be: one was asked for and did not
// come, or the page was not in view to ask. Whatever changed on disk since
// the lists were loaded was never told to anyone.
let missed = false;

const keyOf = (scope: LocalFilesScope) => (scope === "library" ? "library" : `project:${scope.project}`);

function revisionOf(revisions: LocalFilesRevisions, key: string): string | undefined {
    return key === "library" ? revisions.library : revisions.projects[key.slice("project:".length)];
}

async function check() {
    if (asking || typeof document === "undefined") return;
    if (document.visibilityState === "hidden") {
        if (!seen) missed = true;
        return;
    }
    const request = new AbortController();
    asking = request;
    // An answer that never comes must not be the last thing asked.
    const deadline = setTimeout(() => {
        request.abort();
        if (asking !== request) return;
        asking = null;
        if (!seen) missed = true;
    }, ANSWER_WITHIN_MS);
    try {
        const now = await getLocalFilesRevisions(request.signal);
        if (asking !== request) return;
        const before = seen;
        seen = now;
        // The first answer is only where things stand; lists were just
        // loaded. Unless it is late: then the lists are older than it is,
        // and there is nothing to compare it with, so every list asks again.
        const late = !before && missed;
        missed = false;
        if (!before && !late) return;
        for (const [key, set] of listeners) {
            if (before && revisionOf(before, key) === revisionOf(now, key)) continue;
            for (const listener of [...set]) listener();
        }
    } catch {
        // Nobody asked for this check and nothing the person did fails with
        // it: the next tick asks again.
        if (asking === request && !seen) missed = true;
    } finally {
        clearTimeout(deadline);
        if (asking === request) asking = null;
    }
}

function start() {
    if (timer !== null || typeof window === "undefined") return;
    timer = setInterval(() => void check(), POLL_MS);
    document.addEventListener("visibilitychange", onVisible);
    void check();
}

function stop() {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
    seen = null;
    missed = false;
    // Whoever listens next asks for themselves.
    asking?.abort();
    asking = null;
    document.removeEventListener("visibilitychange", onVisible);
}

function onVisible() {
    if (document.visibilityState === "visible") void check();
}

/**
 * Runs `listener` when the folder's documents changed on disk. Does nothing
 * outside the desktop app.
 */
export function subscribeLocalFileChanges(scope: LocalFilesScope, listener: Listener): () => void {
    if (!DESKTOP) return () => {};
    const key = keyOf(scope);
    const set = listeners.get(key) ?? new Set<Listener>();
    set.add(listener);
    listeners.set(key, set);
    start();
    return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(key);
        if (listeners.size === 0) stop();
    };
}
