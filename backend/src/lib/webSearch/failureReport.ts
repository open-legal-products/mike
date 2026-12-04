import { logEvent } from "../log";

/** Why a keyless search backend failed, as far as Mike can tell. */
export type SearchBackendFailureKind = "blocked" | "parse" | "network";

const reported = new Set<SearchBackendFailureKind>();

/**
 * The one place a keyless search backend's failure is reported. It logs each
 * kind once per process and is never given the query or the results.
 */
export function reportSearchBackendFailure(
    kind: SearchBackendFailureKind,
    details: { backend: string; libraryVersion: string },
): void {
    if (reported.has(kind)) return;
    reported.add(kind);
    logEvent("warn", "web_search", "search backend failed", {
        backend: details.backend,
        failure_kind: kind,
        library_version: details.libraryVersion,
    });
}
