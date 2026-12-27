/**
 * Every storage key a finished export.build job's result names: its one
 * artifact, or each part of an archive split into parts.
 */
export function exportArtifactPaths(result: unknown): string[] {
    if (!result || typeof result !== "object") return [];
    const { storage_path: storagePath, parts } = result as {
        storage_path?: unknown;
        parts?: unknown;
    };
    const paths = new Set<string>();
    if (typeof storagePath === "string" && storagePath) paths.add(storagePath);
    if (Array.isArray(parts)) {
        for (const part of parts) {
            const key = (part as { storage_path?: unknown } | null)?.storage_path;
            if (typeof key === "string" && key) paths.add(key);
        }
    }
    return [...paths];
}
