// exportContracts — implementation behind the module facade.
/** The export types a client may request; anything else is a 400 upstream. */
export const EXPORT_TYPES = [
    "account",
    "chats",
    "tabular-reviews",
    "projects",
    "library",
    "playbooks",
    "skills",
    "audit-csv",
    "documents-zip",
    "memory-zip",
    "everything-zip",
] as const;
export type ExportType = (typeof EXPORT_TYPES)[number];
/**
 * The exports Settings > Privacy & Data offers. Each covers one workspace,
 * named by `params.workspace`, and in an organization needs its owners to
 * allow members to export.
 */
const WORKSPACE_EXPORT_TYPES = [
    "account",
    "chats",
    "tabular-reviews",
    "projects",
    "library",
    "playbooks",
    "skills",
    "memory-zip",
    "everything-zip",
] as const satisfies readonly ExportType[];
export function isWorkspaceExportType(type: ExportType): boolean {
    return (WORKSPACE_EXPORT_TYPES as readonly ExportType[]).includes(type);
}
/**
 * The JSON exports: one artifact per (user, type, workspace). "account" is
 * the whole workspace; each of the others is one feature's share of it.
 */
export const JSON_EXPORT_TYPES = [
    "account",
    "chats",
    "tabular-reviews",
    "projects",
    "library",
    "playbooks",
    "skills",
] as const satisfies readonly ExportType[];
export type JsonExportType = (typeof JSON_EXPORT_TYPES)[number];
/**
 * Upper bound on a documents-zip selection. The zip is assembled in memory,
 * so an unbounded selection is an OOM waiting to happen; the route rejects
 * oversized requests with a 400 and the handler treats one that slipped
 * through as malformed rather than retrying it forever.
 */
export const MAX_ZIP_EXPORT_DOCUMENTS = 500;
/** Durable request identity and stored input; execution revalidates permissions. */
export type ExportBuildRequest = {
    id: string;
    payload: Record<string, unknown>;
};
