// The workspace tools' names, and how a recorded action maps back to one.
// Kept free of imports so the turn replay (../contextBuilders) can name these
// tools without reaching the modules that run them (see workspaceTools.ts).
import type { WorkspaceActionEvent } from "@mike/contracts";

export const WORKSPACE_TOOL_NAMES = {
  listProjects: "list_projects",
  getProject: "get_project",
  createProject: "create_project",
  updateProject: "update_project",
  deleteProject: "delete_project",
} as const;

const NAMES: ReadonlySet<string> = new Set(Object.values(WORKSPACE_TOOL_NAMES));

export function isWorkspaceResourceTool(name: string | null | undefined): boolean {
  return !!name && NAMES.has(name);
}

/** How the approval card and the replayed turn name where an action ran. */
export const WORKSPACE_APPROVAL_SOURCE = "Mike";

/**
 * The tool an event came from, as the model knows it: the name the replayed
 * record of a turn uses.
 */
export function workspaceToolName(
  event: Pick<WorkspaceActionEvent, "resource" | "action">,
): string {
  if (event.action === "list") return WORKSPACE_TOOL_NAMES.listProjects;
  if (event.action === "read") return WORKSPACE_TOOL_NAMES.getProject;
  if (event.action === "create") return WORKSPACE_TOOL_NAMES.createProject;
  if (event.action === "update") return WORKSPACE_TOOL_NAMES.updateProject;
  return WORKSPACE_TOOL_NAMES.deleteProject;
}

/** Whether an event changed the workspace, as opposed to reading it. */
export function isWorkspaceMutation(
  event: Pick<WorkspaceActionEvent, "action" | "status">,
): boolean {
  return (
    event.status === "ok" && event.action !== "list" && event.action !== "read"
  );
}
