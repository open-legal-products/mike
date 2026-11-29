import type { Citation, EditAnnotation, EditTarget } from "./types";
import type { EditResolutionHandlers } from "../assistant/editResolution";

/** What the bubble above a highlighted quote or tracked change can do. */
export interface HighlightControls {
    /** Absent where there is nothing before this one. */
    onPrevious?: () => void;
    onNext?: () => void;
    /** Clears the highlight; the document stays open. */
    onClose: () => void;
    /** Only for a tracked change. */
    edit?: EditResolutionHandlers & {
        status: EditAnnotation["status"];
        /** Being accepted or rejected from elsewhere, such as the chat. */
        busy: boolean;
        /** Moves on from this change once it has been accepted or rejected. */
        onAdvance: () => void;
    };
}

/** Steps through the citations of one answer, in the order they are numbered. */
export function citationControls({
    citation,
    siblings,
    open,
    close,
}: {
    citation: Citation;
    siblings: readonly Citation[];
    open: (citation: Citation) => void;
    close: () => void;
}): HighlightControls {
    const ordered = [...siblings].sort((a, b) => a.ref - b.ref);
    const index = ordered.findIndex((other) => other.ref === citation.ref);
    const previous = ordered[index - 1];
    const next = index < 0 ? undefined : ordered[index + 1];
    return {
        onPrevious: previous && (() => open(previous)),
        onNext: next && (() => open(next)),
        onClose: close,
    };
}

/**
 * Steps through the tracked changes of one answer that are still pending, in
 * the order of their cards. One already accepted or rejected has no mark left
 * in its document to visit.
 */
export function editControls({
    edit,
    siblings,
    statuses,
    busy,
    open,
    close,
    ...handlers
}: {
    edit: EditAnnotation;
    siblings: readonly EditTarget[];
    /** Edits resolved since their message was loaded. */
    statuses: Readonly<Partial<Record<string, "accepted" | "rejected">>>;
    busy: boolean;
    open: (target: EditTarget) => void;
    close: () => void;
} & EditResolutionHandlers): HighlightControls {
    const statusOf = (other: EditAnnotation) =>
        statuses[other.edit_id] ?? other.status;
    const index = siblings.findIndex(
        (other) => other.edit.edit_id === edit.edit_id,
    );
    const pending = (target: EditTarget) => statusOf(target.edit) === "pending";
    const previous = siblings.slice(0, Math.max(index, 0)).findLast(pending);
    const next =
        index < 0 ? undefined : siblings.slice(index + 1).find(pending);
    const advanceTo = next ?? previous;
    return {
        onPrevious: previous && (() => open(previous)),
        onNext: next && (() => open(next)),
        onClose: close,
        edit: {
            ...handlers,
            status: statusOf(edit),
            busy,
            onAdvance: advanceTo ? () => open(advanceTo) : close,
        },
    };
}
