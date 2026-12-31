"use client";

import { useEffect } from "react";
import { subscribeLocalFileChanges, type LocalFilesScope } from "@/app/lib/localFilesChanges";
import { useLatestRef } from "./useLatestRef";

/**
 * Desktop: calls `onChange` when the documents of the Library, or of one
 * project, changed on disk, so the list on screen can ask again. `null`
 * listens to nothing.
 */
export function useLocalFileChanges(scope: LocalFilesScope | null, onChange: () => void) {
    const latest = useLatestRef(onChange);
    const project = scope && scope !== "library" ? scope.project : null;
    const library = scope === "library";
    useEffect(() => {
        if (!library && !project) return;
        return subscribeLocalFileChanges(library ? "library" : { project: project! }, () => latest.current());
    }, [library, project, latest]);
}
