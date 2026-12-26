// The shape of an entry in the user data inventory (userDataInventory.ts).

/** A JSON export, or one of the archive exports. */
export type InventoryExport =
    | "account"
    | "chats"
    | "tabular-reviews"
    | "projects"
    | "library"
    | "playbooks"
    | "skills"
    | "memory-zip";

/** The Settings > Privacy & Data deletes ("Delete all …"), per workspace. */
export type InventoryDelete =
    | "chats"
    | "projects"
    | "library"
    | "tabular-reviews"
    | "playbooks"
    | "skills"
    | "memory"
    /** "Delete all data": every delete above, and the export artifacts. */
    | "data";

export type InventoryEntry = {
    table: string;
    /**
     * The exports that carry the table's rows, or why none does. "Export
     * everything" carries every JSON export and memory, so it carries
     * whatever any of them does.
     */
    exported: { in: InventoryExport[]; secretColumns?: string[] } | { excluded: string };
    /**
     * What deletes the rows: Settings' deletes, the parent whose delete
     * cascades to them (checked against schema.sql), or why they stay.
     * Everything here is also erased when the account is deleted.
     */
    deleted: { by: InventoryDelete[] } | { cascadeFrom: string } | { kept: string };
    /**
     * Columns that name a storage object, and whether "Export everything"
     * zips its bytes (true) or why not.
     */
    files?: Record<string, true | string>;
};
