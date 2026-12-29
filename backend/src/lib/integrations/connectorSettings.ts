// Settings shared by the native Google connectors (Drive, Gmail, Calendar).
// Each stores them on its own grant row; the column names, the disabled-tool
// list and the per-tool permissions behave the same way for all three.
import { toolNeedsApproval, type ToolPermission } from "../connectorOwner";

export type NativeConnectorSettings = {
    enabled?: boolean;
    readOnly?: boolean;
};

/** The grant-row columns to update; empty when nothing valid was sent. */
export function connectorSettingsPatch(
    settings: NativeConnectorSettings,
): Record<string, boolean> {
    const patch: Record<string, boolean> = {};
    if (typeof settings.enabled === "boolean") patch.enabled = settings.enabled;
    if (typeof settings.readOnly === "boolean")
        patch.read_only = settings.readOnly;
    return patch;
}

/** What a person may choose for one tool in Settings. */
export type NativeToolChoice = "allow" | "ask" | "never" | "default";

export const NATIVE_TOOL_CHOICES: readonly NativeToolChoice[] = ["allow", "ask", "never", "default"];

/** The grant-row columns a tool's settings live in. */
export type NativeToolSettingsRow = {
    disabled_tools?: string[] | null;
    tool_permissions?: Record<string, unknown> | null;
    read_only?: boolean | null;
};

/** The person's stored choice for a tool: "allow", "ask", or null for the default. */
export function nativeToolPermission(row: NativeToolSettingsRow | null, toolName: string): ToolPermission {
    const value = row?.tool_permissions?.[toolName];
    return value === "allow" || value === "ask" ? value : null;
}

/** Whether a call to this tool waits for the person's approval. */
export function nativeToolNeedsApproval(
    row: NativeToolSettingsRow | null,
    toolName: string,
    write: boolean,
): boolean {
    return toolNeedsApproval({ write, permission: nativeToolPermission(row, toolName) });
}

/**
 * A tool as Settings shows it: off (or a write on a read-only connection) is
 * "never", a choice is kept, and otherwise a write asks and a read runs.
 */
export function nativeToolView(
    row: NativeToolSettingsRow | null,
    toolName: string,
    write: boolean,
): { enabled: boolean; permission: "allow" | "ask" | "never"; permissionChosen: boolean } {
    const off = (row?.disabled_tools ?? []).includes(toolName);
    if (off || (row?.read_only === true && write))
        return { enabled: false, permission: "never", permissionChosen: off };
    const chosen = nativeToolPermission(row, toolName);
    if (chosen) return { enabled: true, permission: chosen, permissionChosen: true };
    return { enabled: true, permission: write ? "ask" : "allow", permissionChosen: false };
}

/**
 * The disabled-tool list and permissions after one choice: "never" turns the
 * tool off, "default" forgets the choice, and "allow" or "ask" keeps it.
 */
export function applyNativeToolChoice(
    row: NativeToolSettingsRow,
    toolName: string,
    choice: NativeToolChoice,
): { disabled_tools: string[]; tool_permissions: Record<string, unknown> } {
    const disabled = (row.disabled_tools ?? []).filter((name) => name !== toolName);
    const permissions = { ...(row.tool_permissions ?? {}) };
    delete permissions[toolName];
    if (choice === "never") disabled.push(toolName);
    if (choice === "allow" || choice === "ask") permissions[toolName] = choice;
    return { disabled_tools: disabled, tool_permissions: permissions };
}
