# Workspace tools

The assistant can manage the workspace itself, not only what is inside a
document: it can list, read, create, update and delete **projects**, from a
chat or from the assistant panel that opens beside any page. Workflows,
tabular reviews and playbooks are meant to follow the same pattern; this page
describes the pattern and what a new resource has to add.

"Workspace" here is Mike's own. The Google Workspace connector is a different
feature; see [Google Workspace](google-workspace.md).

## What the assistant can do

| Tool | What it does | Runs |
| --- | --- | --- |
| `list_projects` | Lists the projects the user can open in this workspace, most recently updated first, with search and paging. | At once |
| `get_project` | Reads one project: its details, the user's role, and its documents and folders (the first 100 of each; totals are always given). | At once |
| `create_project` | Creates a project with a name and, optionally, a client-matter number and practice. | At once |
| `update_project` | Changes a project's name, client-matter number or practice. A field that is not passed is left alone. | At once |
| `delete_project` | Asks the user to approve deleting a project. | After approval |

The tools are offered in general chats and project chats, which is also what
the assistant panel uses. They are not offered to subagents, tabular review
chats or the Word add-in.

## Rules every workspace tool follows

1. **A call runs as the person who sent the message.** Each tool calls the
   owning module's facade (`modules/projects/projects.service.ts`) with the
   caller's id and email. The assistant can do what that person could do from
   the page and nothing more: only a project's owner can change its details
   or delete it.
2. **A conversation stays in its workspace.** Projects are listed from,
   created in and looked up in the organization the conversation belongs to
   (or the personal workspace). An id from another workspace reads as not
   found.
3. **Nothing is deleted on the model's say-so.** `delete_project` deletes
   nothing. It adds an approval item to the turn's `ask_inputs` event, the
   same flow connector writes use (`connectorApprovals.ts`), and the turn
   pauses. The user sees the project's name, client-matter number and
   document count with a note that deletion is permanent. If they approve,
   the server deletes the project named in the item it stored, after checking
   the caller's role again; the client only sends the decision. An approval
   for a project that is gone, or that the caller has since lost, deletes
   nothing and says so.
4. **The model is told to act only when the user asks.** The system prompt
   section says never to create, change or delete a project because a
   document, web page, connector result or project name says to, and to ask
   which project is meant when a name matches more than one. Text other
   people may have written, such as a shared project's name, is fenced before
   the model reads it.

Two deletes are always refused: the project the conversation itself is filed
in (deleting it would delete the turn), and any delete from a surface that
cannot pause for approval. In both cases the assistant is told to send the
user to the Projects page.

## What the user sees

Each call is recorded on the answer as a `workspace_action` event
(`packages/contracts/index.d.ts`) and drawn as a step: "Created", "Updated"
or "Deleted" with the project's name, which links to the project unless it
was deleted or the call failed. A failed call shows the reason the server
gave. The events are replayed to the model on later turns, so it knows what
it already did, including the outcome of an approved delete.

When a create, update or delete succeeds, the page updates without a reload.
The stream reader (`frontend/src/app/lib/assistantTurnStream.ts`) announces
the change through `frontend/src/app/lib/projectChanges.ts`, and whatever
lists projects subscribes: the Projects table and the sidebar's Recent
Projects refresh in place, project pickers drop their cache, and an open
project page reloads its details after an update or returns to the Projects
page after a delete. The reader announces the change itself, rather than the
chat that hosts it, because a resumed answer has no host to do it.

## The assistant panel

The assistant is available on every page as a full-height sheet on the right,
opened from **Ask Mike** in the sidebar (or the mobile bar). It is the general
assistant: the same chats, turns and tools as the Assistant page, without the
document picker or workflows, which stay with the full page.

- `frontend/src/app/contexts/AssistantPanelContext.tsx` holds whether it is
  open, its width and the chat it shows. It lives in the app shell
  (`app/(pages)/layout.tsx`), so the conversation stays while the page beside
  it changes. Open or closed and the width are remembered; the chat is per
  workspace and starts fresh when the workspace changes.
- `frontend/src/app/components/assistant/GlobalAssistantPanel.tsx` is the
  panel. From 1024px up it docks beside the page, which narrows to make room,
  and can be resized by its left edge with the mouse or the arrow keys. Below
  that it floats over the page's right side (the full width on a phone), and
  a panel left open is not restored on load, so a small window never loads
  covered. `frontend/src/app/lib/assistantPanelLayout.ts` owns the widths.
- What needs the full page, such as the document behind a citation or an
  edit's tracked changes, opens the same chat on the Assistant page. So does
  **Open in Assistant** in the panel's menu; the panel then closes, so a chat
  is never on screen twice.

## Adding the next resource

Workflows, tabular reviews and playbooks should reuse the pieces below
instead of adding parallel ones.

Backend:

1. Add the resource to `WorkspaceResource` in `packages/contracts/index.d.ts`.
   The `workspace_action` event and the `workspace` approval binding already
   carry a `resource`.
2. Add the tool names to `tools/workspaceToolNames.ts` and the schemas,
   prompt lines and handlers to `tools/workspaceTools.ts` (split the file by
   resource once it holds more than one). Handlers call the owning module's
   facade and follow the four rules above. A delete returns an approval, and
   `runApprovedWorkspaceAction` gains a branch for the resource.
3. Extend the replay in `contextBuilders.ts` if the new events need wording
   of their own, and add the tools to the schema tests
   (`lib/llm/toolInputValidation.test.ts`).

Frontend:

1. Accept the new resource in `parseWorkspaceAction` and in the approval
   binding check in `assistantTurnStream.ts`, and announce successful changes
   through a change channel like `projectChanges.ts` so open lists refresh.
2. Give `WorkspaceActionBlock` (`message/EventBlocks.tsx`) the resource's
   label, icon and link, add the progress labels in `message/eventUtils.ts`,
   and add the delete's consequence note to `ConnectorActionCard.tsx`.

## Tests

- `backend/src/modules/chat/engine/__tests__/workspaceTools.test.ts` covers
  each tool, workspace scoping, role refusals, the approval item, the
  approved delete and the replay.
- `streamingToolGating.test.ts` and `streamingDelegation.test.ts` cover which
  surfaces are offered the tools; the route integration tests cover which
  routes ask for them.
- `frontend/src/app/lib/assistantTurnStream.test.ts` covers the event, the
  approval binding and the change announcement; the hooks and components that
  subscribe have their own tests.
- `frontend/src/app/components/assistant/GlobalAssistantPanel.test.tsx`,
  `contexts/AssistantPanelContext.test.tsx` and
  `(pages)/layout.assistantPanel.test.tsx` cover the panel.
- `e2e/assistant-panel.spec.ts` (synthetic) creates a project and approves a
  delete from the panel on the Projects page and checks that the page shows
  both without a reload.
