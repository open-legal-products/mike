"use client";

import { useState, type ReactNode } from "react";
import { ChevronDown, Loader2, RefreshCw } from "lucide-react";
import { FieldLabel } from "@/app/components/ui/form-field";
import { Modal } from "@/app/components/modals/Modal";
import { LIQUID_GLASS_FLAT_CLASS, TabPillButtonUI, ToggleSwitchUI } from "@mike/ui";
import { PERMISSION_SELECT_WIDTH_CLASS, PermissionSelect } from "@/app/components/settings/PermissionSelect";
import type { ToolPermission } from "@/app/lib/mikeApi";

export type ConnectorToolView = {
    id: string;
    title: string;
    description: string | null;
    enabled: boolean;
    /** Changes data; asks for approval unless the person chose otherwise. */
    write: boolean;
    /**
     * Set for a connector with per-tool permissions (MCP servers, Google):
     * the tool then shows Always allow / Ask / Never instead of an on/off
     * switch.
     */
    permission?: ToolPermission;
    /** False when `permission` is the default: a write asks, a read runs. */
    permissionChosen?: boolean;
};

export type ConnectorDetailsView = {
    id: string;
    name: string;
    tools: ConnectorToolView[];
    toolCount: number;
    readOnly: boolean;
    /** The account the connection signed in as, when the connector reports one. */
    accountEmail?: string;
    /** Tools carry a permission (MCP servers), so loading rows match the menu. */
    toolPermissions?: boolean;
};

/**
 * The Manage dialog every connector shares — Slack, Notion, custom MCP
 * servers and Google alike: read-only setting, tool permissions, Refresh and
 * Delete. A custom MCP server adds a Details tab through `details`; a
 * connector with its own actions passes them through `actions`, shown under
 * the account.
 */
export function ConnectorDetailsModal({
    connector,
    busyKey,
    toolsLoading,
    details,
    actions,
    reconnecting = false,
    onClose,
    onRefresh,
    onCancelReconnect,
    onDelete,
    onToolEnabled,
    onToolPermission,
    onReadOnly,
}: {
    connector: ConnectorDetailsView | null;
    busyKey: string | null;
    toolsLoading: boolean;
    details?: ReactNode;
    actions?: ReactNode;
    reconnecting?: boolean;
    onClose: () => void;
    onRefresh: () => void;
    onCancelReconnect?: () => void;
    onDelete: () => void;
    onToolEnabled: (toolId: string, enabled: boolean) => void;
    /** For tools with a `permission`. */
    onToolPermission?: (toolId: string, permission: ToolPermission | "default") => void;
    onReadOnly: (enabled: boolean) => void;
}) {
    // The picked section is stored against the connector it was picked for, so
    // opening a different connector falls back to "details" without an effect
    // resetting state after the first render.
    const [picked, setPicked] = useState<{
        connectorId: string | null;
        section: "details" | "tools";
    }>({ connectorId: null, section: "details" });
    const section =
        picked.connectorId === (connector?.id ?? null)
            ? picked.section
            : "details";
    const setSection = (next: "details" | "tools") =>
        setPicked({ connectorId: connector?.id ?? null, section: next });
    const showDetails = !!details && section === "details";
    const contentPadding = details
        ? showDetails ? "pb-4" : "pb-2"
        : "px-2 pt-2 pb-4";
    const toolCount = connector
        ? toolsLoading
            ? connector.toolCount
            : connector.tools.length
        : 0;

    return (
        <Modal
            open={!!connector}
            onClose={onClose}
            breadcrumbs={["Connectors", connector?.name ?? "Connector"]}
            size="lg"
            secondaryAction={
                connector
                    ? {
                          label: "Delete",
                          variant: "danger",
                          onClick: onDelete,
                          disabled: busyKey !== null,
                      }
                    : undefined
            }
        >
            {connector && (
                <div
                    className={`flex min-h-0 flex-1 flex-col gap-5 ${contentPadding}`}
                >
                    {details && (
                        <div className="flex items-center gap-1.5">
                            {(["details", "tools"] as const).map((tab) => (
                                <TabPillButtonUI
                                    key={tab}
                                    active={section === tab}
                                    onClick={() => setSection(tab)}
                                >
                                    {tab === "details" ? "Details" : "Tools"}
                                </TabPillButtonUI>
                            ))}
                        </div>
                    )}
                    {showDetails ? (
                        details
                    ) : (
                        <div className="flex min-h-0 flex-1 flex-col gap-4">
                            {connector.accountEmail && (
                                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                                    <p className="text-sm font-medium text-gray-700">
                                        Account
                                    </p>
                                    <p className="min-w-0 text-sm text-gray-500 [overflow-wrap:anywhere]">
                                        {connector.accountEmail}
                                    </p>
                                </div>
                            )}
                            {actions}
                            <div className="flex items-start justify-between gap-3">
                                <div className="min-w-0">
                                    <p id={`read-only-${connector.id}`} className="text-sm font-medium text-gray-700">
                                        Read-only
                                    </p>
                                    <p id={`read-only-description-${connector.id}`} className="mt-0.5 text-xs text-gray-500">
                                        Disable all write tools. Turn off to restore your individual tool settings.
                                    </p>
                                </div>
                                <ToggleSwitchUI
                                    className="shrink-0"
                                    checked={connector.readOnly}
                                    disabled={busyKey !== null || toolsLoading}
                                    aria-busy={busyKey === `read-only:${connector.id}`}
                                    aria-labelledby={`read-only-${connector.id}`}
                                    aria-describedby={`read-only-description-${connector.id}`}
                                    onCheckedChange={onReadOnly}
                                />
                            </div>
                            <div className="flex min-h-0 flex-1 flex-col">
                                <div className="flex items-baseline justify-between gap-2">
                                    <FieldLabel as="p">
                                        {toolCount}{" "}
                                        {toolCount === 1 ? "Tool" : "Tools"}
                                    </FieldLabel>
                                    <div className="mb-2 flex items-center gap-3">
                                        {reconnecting && onCancelReconnect && (
                                            <button
                                                type="button"
                                                onClick={onCancelReconnect}
                                                className="rounded text-xs font-medium text-gray-500 transition-colors hover:text-gray-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                                            >
                                                Cancel
                                            </button>
                                        )}
                                        <button
                                            type="button"
                                            onClick={onRefresh}
                                            disabled={busyKey !== null}
                                            className="inline-flex items-center gap-1 rounded text-xs font-medium text-gray-500 transition-colors hover:text-gray-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 disabled:cursor-not-allowed disabled:text-gray-300"
                                        >
                                            {busyKey ===
                                            `refresh:${connector.id}` ? (
                                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                            ) : (
                                                <RefreshCw className="h-3.5 w-3.5" />
                                            )}
                                            Refresh
                                        </button>
                                    </div>
                                </div>
                                {(toolsLoading
                                    ? connector.toolPermissions === true
                                    : connector.tools.some((tool) => tool.permission)) && (
                                    <p className="mb-2 text-xs text-gray-500">
                                        By default, Mike asks you before a tool changes data and runs tools that only read. Your choice for a tool applies in every chat.
                                    </p>
                                )}
                                {toolsLoading ? (
                                    <ToolListSkeleton
                                        count={connector.toolCount}
                                        permissions={connector.toolPermissions === true}
                                    />
                                ) : (
                                    <ToolList
                                        tools={connector.tools}
                                        readOnly={connector.readOnly}
                                        busyKey={busyKey}
                                        onToolEnabled={onToolEnabled}
                                        onToolPermission={onToolPermission}
                                    />
                                )}
                            </div>
                        </div>
                    )}
                </div>
            )}
        </Modal>
    );
}

function ToolListSkeleton({ count, permissions }: { count: number; permissions: boolean }) {
    const rowCount = Math.min(Math.max(count || 3, 3), 8);
    return (
        <div className="min-h-0 flex-1 overflow-hidden rounded-lg border border-gray-100 bg-white/60">
            <div>
                {Array.from({ length: rowCount }).map((_, index) => (
                    <div key={index} className="px-3 py-3">
                        <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2">
                            <div className="h-5 w-5" />
                            <div className="h-3.5 w-full max-w-[220px] animate-pulse rounded bg-gray-100" />
                            <div
                                className={
                                    permissions
                                        ? `h-8 animate-pulse rounded-lg bg-gray-100 ${PERMISSION_SELECT_WIDTH_CLASS}`
                                        : "h-4 w-7 animate-pulse rounded-full bg-gray-100"
                                }
                            />
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
}

function ToolList({
    tools,
    readOnly,
    busyKey,
    onToolEnabled,
    onToolPermission,
}: {
    tools: ConnectorToolView[];
    readOnly: boolean;
    busyKey: string | null;
    onToolEnabled: (toolId: string, enabled: boolean) => void;
    onToolPermission?: (toolId: string, permission: ToolPermission | "default") => void;
}) {
    const [expandedToolId, setExpandedToolId] = useState<string | null>(null);

    if (tools.length === 0) {
        return (
            <div
                className={`min-h-0 flex-1 rounded-lg px-3 py-3 text-sm text-gray-500 ${LIQUID_GLASS_FLAT_CLASS}`}
            >
                No tools discovered yet.
            </div>
        );
    }

    return (
        <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-gray-100 bg-white/60">
            <div>
                {tools.map((tool) => {
                    const busy = busyKey === `tool:${tool.id}`;
                    const isExpanded = expandedToolId === tool.id;
                    return (
                        <div key={tool.id} className="px-3 py-3">
                            <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2">
                                <button
                                    type="button"
                                    onClick={() =>
                                        setExpandedToolId(
                                            isExpanded ? null : tool.id,
                                        )
                                    }
                                    className="inline-flex h-5 w-5 items-center justify-center rounded text-gray-400 transition-colors hover:text-gray-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
                                    aria-expanded={isExpanded}
                                    aria-label={`${isExpanded ? "Collapse" : "Expand"} ${tool.title}`}
                                >
                                    <ChevronDown
                                        className={`h-3.5 w-3.5 transition-transform ${
                                            isExpanded ? "" : "-rotate-90"
                                        }`}
                                    />
                                </button>
                                <p className="min-w-0 text-sm font-medium text-gray-700 [overflow-wrap:anywhere]">
                                    {tool.title}
                                    {tool.write && (
                                        <span className="ml-2 text-xs font-normal text-gray-500">
                                            Write
                                        </span>
                                    )}
                                </p>
                                {tool.permission && onToolPermission ? (
                                    <PermissionSelect
                                        label={tool.title}
                                        value={readOnly && tool.write ? "never" : tool.permission}
                                        chosen={tool.permissionChosen !== false || (readOnly && tool.write)}
                                        defaultValue={tool.write ? "ask" : "allow"}
                                        disabled={busyKey !== null || (readOnly && tool.write)}
                                        busy={busy}
                                        onChange={(permission) =>
                                            onToolPermission(tool.id, permission)
                                        }
                                    />
                                ) : (
                                    <ToggleSwitchUI
                                        checked={tool.enabled && !(readOnly && tool.write)}
                                        disabled={busyKey !== null || (readOnly && tool.write)}
                                        aria-busy={busy}
                                        aria-label={`${tool.title} enabled`}
                                        onCheckedChange={(enabled) =>
                                            onToolEnabled(tool.id, enabled)
                                        }
                                    />
                                )}
                            </div>
                            {isExpanded && tool.description && (
                                <p className="ml-7 mt-2 min-w-0 text-xs text-gray-500 [overflow-wrap:anywhere]">
                                    {tool.description}
                                </p>
                            )}
                        </div>
                    );
                })}
            </div>
        </div>
    );
}
