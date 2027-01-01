/**
 * Desktop: what the app says about a project's folder. A project's documents
 * are the files in the folder Mike makes for it in its Projects folder.
 */

import { trashName } from "./desktopFiles";

/** What deleting one project does to its folder, for the confirmation. */
export function projectDeleteMessage(): string {
    return `Its folder and the documents in it move to the ${trashName()}. Its chats and tabular reviews are deleted.`;
}

/** The same for several projects at once. */
export function projectsDeleteMessage(): string {
    return `Their folders and the documents in them move to the ${trashName()}. Their chats and tabular reviews are deleted.`;
}
