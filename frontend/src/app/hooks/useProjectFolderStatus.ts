"use client";

import { useCallback, useEffect, useState } from "react";
import {
    getProjectFolderStatus,
    type ProjectFolderStatus,
} from "@/app/lib/mikeApi";
import { isReadingDocuments } from "@/app/lib/projectFolders";
import { DESKTOP } from "@/app/lib/target";
import { useLatestRef } from "./useLatestRef";
import { useLocalFileChanges } from "./useLocalFileChanges";

/** How often to ask while the documents' text is still being read. */
export const READING_POLL_MS = 2_000;
/** How often to look for a folder that is not where it was. */
export const MISSING_POLL_MS = 5_000;

/**
 * Desktop: where a project's folder stands. Whether it is still where it
 * was, and how far reading its documents has got.
 *
 * Asked once when the project opens, again when its files change on disk or
 * the page comes back into view, and on a timer only while there is
 * something to wait for: reading under way, or a folder that cannot be
 * found. `null` asks nothing, and so does the web app.
 */
export function useProjectFolderStatus(projectId: string | null): {
    status: ProjectFolderStatus | null;
    refresh: () => Promise<void>;
} {
    const id = DESKTOP ? projectId : null;
    const [answer, setAnswer] = useState<{
        id: string;
        status: ProjectFolderStatus;
    } | null>(null);
    const latestId = useLatestRef(id);

    const refresh = useCallback(async () => {
        if (!id) return;
        try {
            const status = await getProjectFolderStatus(id);
            // Unless another project was opened meanwhile.
            if (latestId.current === id) setAnswer({ id, status });
        } catch {
            // Nobody asked for this check and nothing the person did fails
            // with it: what is on screen stays, and the next one asks again.
        }
    }, [id, latestId]);

    // An answer about another project says nothing of this one.
    const status = answer && answer.id === id ? answer.status : null;

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- ask where the opened project's folder stands; the state is set when the answer arrives
        void refresh();
    }, [refresh]);

    useLocalFileChanges(id ? { project: id } : null, () => void refresh());

    useEffect(() => {
        if (!id) return;
        const onVisible = () => {
            if (document.visibilityState === "visible") void refresh();
        };
        document.addEventListener("visibilitychange", onVisible);
        return () =>
            document.removeEventListener("visibilitychange", onVisible);
    }, [id, refresh]);

    const pollMs = status?.missing
        ? MISSING_POLL_MS
        : isReadingDocuments(status)
          ? READING_POLL_MS
          : null;
    useEffect(() => {
        if (!id || pollMs === null) return;
        const timer = setInterval(() => {
            if (document.visibilityState !== "hidden") void refresh();
        }, pollMs);
        return () => clearInterval(timer);
    }, [id, pollMs, refresh]);

    return { status, refresh };
}
