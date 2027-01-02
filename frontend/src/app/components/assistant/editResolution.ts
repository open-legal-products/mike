import { resolveDocumentEdit } from "@/app/lib/mikeApi";
import type { EditAnnotation } from "../shared/types";
import { docxEditElements } from "../shared/views/docxRevisionElements";
import {
    editConflictCode,
    raiseEditConflict,
    type EditConflictContext,
} from "./editConflict";

export interface EditResolutionHandlers {
    /**
     * Fires immediately when the user clicks Accept or Reject, before the
     * backend round-trip. Parents use this to show an in-progress spinner
     * on download cards / editor panels tied to the same document while
     * the version is being mutated.
     */
    onResolveStart?: (args: {
        editId: string;
        documentId: string;
        verb: "accept" | "reject";
    }) => void;
    onResolved?: (args: {
        editId: string;
        documentId: string;
        status: "accepted" | "rejected";
        versionId: string | null;
        downloadUrl: string | null;
    }) => void;
    /**
     * Fires when the backend accept/reject call fails. The optimistic
     * DOM mutation has already been reverted. Parent should surface a
     * warning (e.g. on the DocxView for this document + version) and
     * clear the per-edit in-flight state keyed on `editId`.
     *
     * An empty `message` is a failure the person has already been told
     * about another way (see `reportEditConflict`): there is nothing more to
     * show, only the in-flight state to clear.
     */
    onError?: (args: {
        editId: string;
        documentId: string;
        versionId: string | null;
        message: string;
    }) => void;
}

/**
 * Desktop: an accept the server refused because of the document's own file,
 * which was changed in another program or is open in one. The person is
 * asked what to do instead (editConflict.ts) and the edit stays pending.
 *
 * Returns false for every other failure, and for any failed reject: the
 * caller reports those as it always has. `pending` is the document's
 * undecided changes the caller holds, this one included.
 */
export function reportEditConflict(
    error: unknown,
    verb: "accept" | "reject",
    annotation: EditAnnotation,
    { onResolved, onError }: EditResolutionHandlers,
    context: EditConflictContext & { pending?: EditAnnotation[] } = {},
): boolean {
    const code = verb === "accept" ? editConflictCode(error) : null;
    if (!code) return false;
    onError?.({
        editId: annotation.edit_id,
        documentId: annotation.document_id,
        versionId: annotation.version_id ?? null,
        message: "",
    });
    void raiseEditConflict({
        code,
        documentId: annotation.document_id,
        filename: context.filename,
        onReview: context.onReview,
        pending: context.pending ?? [annotation],
        onResolved,
    });
    return true;
}

/**
 * Accepts or rejects one tracked change, wherever the reader asked for it.
 * Resolves to its new status, or null when the change could not be saved.
 * `context` is what the caller knows that a refused accept can use: the
 * document's name, and how to open it.
 */
export async function resolveEdit(
    annotation: EditAnnotation,
    verb: "accept" | "reject",
    { onResolveStart, onResolved, onError }: EditResolutionHandlers,
    context?: EditConflictContext,
): Promise<"accepted" | "rejected" | null> {
    const { edit_id: editId, document_id: documentId } = annotation;
    onResolveStart?.({ editId, documentId, verb });
    let revert: (() => void) | null = null;
    try {
        revert = applyOptimisticResolution(annotation, verb);
    } catch (e) {
        console.error("[resolveEdit] optimistic update threw", e);
    }
    try {
        const data = await resolveDocumentEdit(documentId, editId, verb);
        const status =
            data.status ?? (verb === "accept" ? "accepted" : "rejected");
        onResolved?.({
            editId,
            documentId,
            status,
            versionId: data.version_id,
            downloadUrl: data.download_url,
        });
        return status;
    } catch (e) {
        try {
            revert?.();
        } catch (revertErr) {
            console.error("[resolveEdit] revert threw", revertErr);
        }
        if (
            reportEditConflict(
                e,
                verb,
                annotation,
                { onResolved, onError },
                context,
            )
        )
            return null;
        console.error("[resolveEdit] resolve failed", e);
        onError?.({
            editId,
            documentId,
            versionId: annotation.version_id ?? null,
            message:
                verb === "accept"
                    ? "Couldn't save accept — reverted."
                    : "Couldn't save reject — reverted.",
        });
        return null;
    }
}

/**
 * Ephemeral DOM mutation so the tracked change visually resolves the
 * instant the user clicks Accept/Reject, instead of waiting for the
 * backend round-trip + re-render. The real re-render from the new
 * version supersedes this shortly after.
 *
 * Returns a revert function that undoes every style + class the mutation
 * added, so if the backend call later fails we can restore the original look.
 */
export function applyOptimisticResolution(
    annotation: EditAnnotation,
    verb: "accept" | "reject",
): () => void {
    const reverts: (() => void)[] = [];
    if (typeof document === "undefined") return () => {};
    // A font change has no inserted or deleted words to show or hide; the
    // reload after the decision is what restyles them.
    if (annotation.op === "format") return () => {};

    const hide = (el: HTMLElement) => {
        el.classList.add("docx-edit-hidden");
        const prev = el.style.getPropertyValue("display");
        const prevPriority = el.style.getPropertyPriority("display");
        el.style.setProperty("display", "none", "important");
        reverts.push(() => {
            el.classList.remove("docx-edit-hidden");
            if (prev) el.style.setProperty("display", prev, prevPriority);
            else el.style.removeProperty("display");
        });
    };
    const keep = (el: HTMLElement) => {
        el.classList.add("docx-edit-kept");
        const snapshot = {
            color: [
                el.style.getPropertyValue("color"),
                el.style.getPropertyPriority("color"),
            ] as const,
            bg: [
                el.style.getPropertyValue("background-color"),
                el.style.getPropertyPriority("background-color"),
            ] as const,
            td: [
                el.style.getPropertyValue("text-decoration"),
                el.style.getPropertyPriority("text-decoration"),
            ] as const,
        };
        el.style.setProperty("color", "inherit", "important");
        el.style.setProperty("background-color", "transparent", "important");
        el.style.setProperty("text-decoration", "none", "important");
        reverts.push(() => {
            el.classList.remove("docx-edit-kept");
            const restore = (
                prop: "color" | "background-color" | "text-decoration",
                [v, p]: readonly [string, string],
            ) => {
                if (v) el.style.setProperty(prop, v, p);
                else el.style.removeProperty(prop);
            };
            restore("color", snapshot.color);
            restore("background-color", snapshot.bg);
            restore("text-decoration", snapshot.td);
        });
    };

    const scrolls = document.querySelectorAll(
        `[data-document-id="${CSS.escape(annotation.document_id)}"]`,
    );
    scrolls.forEach((scroll) => {
        const container = scroll.querySelector(".docx-view-container");
        if (!container) return;

        // Every id the edit carries: an added or removed paragraph's first
        // id is on its mark, not its words.
        const marks = docxEditElements(container, annotation);
        const ofKind = (...kinds: string[]) =>
            marks.filter((mark) => kinds.includes(mark.dataset.revisionKind ?? ""));
        const insertions = ofKind("insert", "moveTo");
        const deletions = ofKind("delete", "moveFrom");

        if (verb === "accept") {
            insertions.forEach(keep);
            deletions.forEach(hide);
        } else {
            insertions.forEach(hide);
            deletions.forEach(keep);
        }
    });

    return () => reverts.forEach((fn) => fn());
}
