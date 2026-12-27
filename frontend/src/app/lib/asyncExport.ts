// Client half of the durable export flow: schedule the build, poll it, then
// fetch the finished artifact. Used by every caller whose payload is too big
// to build inside a request — the History CSV, bulk document zips and
// Settings' "Export all" — so the export survives a slow build and a closed
// tab alike.

import {
    downloadUserExport,
    getUserExportStatus,
    startUserExport,
    type UserExportStatus,
    type UserExportType,
} from "@/app/lib/mikeApi";

// Tests drive the loop with fake-fast polling; 2s is the interactive rate.
const POLL_MS = process.env.NODE_ENV === "test" ? 10 : 2000;
const POLL_LIMIT = 150; // ~5 minutes

/** Start an export and wait for the backend to finish building it. */
async function awaitUserExport(
    type: UserExportType,
    params?: Record<string, unknown>,
    pollLimit = POLL_LIMIT,
): Promise<{ exportId: string; status: Extract<UserExportStatus, { status: "done" }> }> {
    const { export_id } = await startUserExport(type, params);
    for (let i = 0; i < pollLimit; i++) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        const status = await getUserExportStatus(export_id);
        if (status.status === "failed") throw new Error("Export build failed");
        if (status.status === "done") return { exportId: export_id, status };
    }
    throw new Error("Export timed out");
}

export async function runUserExport(
    type: UserExportType,
    params?: Record<string, unknown>,
): Promise<{ blob: Blob; filename: string | null }> {
    const { exportId, status } = await awaitUserExport(type, params);
    const { blob, filename } = await downloadUserExport(exportId);
    return { blob, filename: filename ?? status.filename };
}

/**
 * An export the backend may split into numbered parts ("Export all"). Each
 * part is fetched and handed to `onPart` before the next is fetched, so only
 * one is held in memory. Answers how many parts there were. An archive of
 * every file can take far longer to build than one JSON file, so it is
 * polled for up to an hour.
 */
export async function runUserExportParts(
    type: UserExportType,
    params: Record<string, unknown> | undefined,
    onPart: (part: { blob: Blob; filename: string | null; part: number; parts: number }) => void,
): Promise<number> {
    const { exportId, status } = await awaitUserExport(type, params, POLL_LIMIT * 12);
    const parts = status.parts ?? [];
    if (parts.length === 0) {
        const { blob, filename } = await downloadUserExport(exportId);
        onPart({ blob, filename: filename ?? status.filename, part: 1, parts: 1 });
        return 1;
    }
    for (const part of parts) {
        const { blob, filename } = await downloadUserExport(exportId, part.part);
        onPart({ blob, filename: filename ?? part.filename, part: part.part, parts: parts.length });
    }
    return parts.length;
}
