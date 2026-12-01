import { useEffect, useRef, useState, type ReactNode } from "react";
import { EditCardsSectionUI, PillButtonUI } from "@mike/ui";
import { RESPONSE_GLASS_SURFACE } from "./messageStyles";
import { resolveDocumentEdit } from "@/app/lib/mikeApi";
import { onDocRevisionsResolved } from "@/app/lib/docxLiveEdit";
import type { EditAnnotation } from "../../shared/types";
import {
    applyOptimisticResolution,
    resolveEdit,
    type EditResolutionHandlers,
} from "../editResolution";

/**
 * Card rendered above the per-edit EditCards when a message produced
 * multiple tracked-change proposals. Lets the user resolve every pending
 * edit in one click by firing the per-edit accept/reject endpoint for each
 * pending annotation and forwarding each response to `onResolved` so the
 * parent can bump the viewer version, persist override URLs, etc.
 *
 * This intentionally doesn't apply the optimistic DOM mutation that
 * EditCard does — bulk operations touch many edits at once and the real
 * re-render from the latest version will reconcile within a second or so.
 */
function BulkEditActions({
    pending,
    onResolveStart,
    onResolved,
    onError,
}: {
    pending: {
        annotation: EditAnnotation;
        filename: string;
    }[];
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
    onError?: (args: {
        editId: string;
        documentId: string;
        versionId: string | null;
        message: string;
    }) => void;
}) {
    const [busy, setBusy] = useState<"accept" | "reject" | null>(null);
    const [progress, setProgress] = useState<{
        done: number;
        total: number;
    } | null>(null);

    if (pending.length === 0) return null;

    const handleAll = async (verb: "accept" | "reject") => {
        if (busy) return;
        setBusy(verb);
        setProgress({ done: 0, total: pending.length });
        try {
            // Sequential so the per-document version counter advances in a
            // predictable order and the viewer doesn't race between bumps.
            let done = 0;
            for (const { annotation } of pending) {
                onResolveStart?.({
                    editId: annotation.edit_id,
                    documentId: annotation.document_id,
                    verb,
                });
                // Optimistically mutate the DOM so the viewer reflects the
                // resolution immediately. Revert if the backend call fails.
                let revert: (() => void) | null = null;
                try {
                    revert = applyOptimisticResolution(annotation, verb);
                } catch (e) {
                    console.error(
                        "[BulkEditActions] optimistic update threw",
                        e,
                    );
                }
                try {
                    const data = await resolveDocumentEdit(
                        annotation.document_id,
                        annotation.edit_id,
                        verb,
                    );
                    const nextStatus =
                        data.status ??
                        (verb === "accept" ? "accepted" : "rejected");
                    onResolved?.({
                        editId: annotation.edit_id,
                        documentId: annotation.document_id,
                        status: nextStatus,
                        versionId: data.version_id,
                        downloadUrl: data.download_url,
                    });
                } catch (e) {
                    console.error("[BulkEditActions] resolve failed", e);
                    try {
                        revert?.();
                    } catch (revertErr) {
                        console.error(
                            "[BulkEditActions] revert threw",
                            revertErr,
                        );
                    }
                    onError?.({
                        editId: annotation.edit_id,
                        documentId: annotation.document_id,
                        versionId: annotation.version_id ?? null,
                        message:
                            verb === "accept"
                                ? "Couldn't save one or more accepts."
                                : "Couldn't save one or more rejects.",
                    });
                }
                done++;
                setProgress({ done, total: pending.length });
            }
        } finally {
            setBusy(null);
            setProgress(null);
        }
    };

    return (
        <div className="flex w-full items-center gap-2">
            <PillButtonUI
                tone="blue"
                size="xs"
                onClick={() => handleAll("accept")}
                disabled={!!busy}
                loading={busy === "accept"}
            >
                {busy === "accept" ? "Accepting all..." : "Accept all"}
            </PillButtonUI>
            <PillButtonUI
                tone="white"
                size="xs"
                onClick={() => handleAll("reject")}
                disabled={!!busy}
                loading={busy === "reject"}
            >
                {busy === "reject" ? "Rejecting all..." : "Reject all"}
            </PillButtonUI>
            {progress && (
                <span className="text-xs font-sans text-gray-500">
                    {progress.done}/{progress.total}
                </span>
            )}
        </div>
    );
}

/** Edits whose decision is on its way to the server, wherever it was made. */
const recording = new Set<string>();

/**
 * Keeps this answer's cards in step with the document. A change the reader
 * accepts or rejects in the editor itself (its right-click menu) is gone from
 * the stored file by the time it is announced, so resolving its card records
 * the decision without touching the file again.
 */
function useEditorDecisions(
    pending: { annotation: EditAnnotation }[],
    handlers: EditResolutionHandlers,
) {
    const latest = useRef({ pending, handlers });
    useEffect(() => {
        latest.current = { pending, handlers };
    });
    useEffect(
        () =>
            onDocRevisionsResolved(({ documentId, ids, verb }) => {
                for (const { annotation } of latest.current.pending) {
                    if (annotation.document_id !== documentId) continue;
                    const own = [
                        annotation.del_w_id,
                        annotation.ins_w_id,
                        ...(annotation.w_ids ?? []),
                    ];
                    if (!own.some((id) => id != null && ids.includes(id)))
                        continue;
                    // The same answer can be on screen twice.
                    if (recording.has(annotation.edit_id)) continue;
                    recording.add(annotation.edit_id);
                    void resolveEdit(
                        annotation,
                        verb,
                        latest.current.handlers,
                    ).finally(() => recording.delete(annotation.edit_id));
                }
            }),
        [],
    );
}

/**
 * Wraps the bulk accept/reject card and the per-edit EditCards in a single
 * minimisable container. The bulk actions and summary stay visible in the
 * header; the individual cards collapse via the chevron toggle. Viewing a
 * change is each card's own action.
 */
export function EditCardsSection({
    pending,
    filenameByDocId,
    cards,
    resolvedCount,
    onResolveStart,
    onResolved,
    onError,
}: {
    pending: {
        annotation: EditAnnotation;
        filename: string;
    }[];
    filenameByDocId: Map<string, string>;
    cards: ReactNode[];
    resolvedCount: number;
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
    onError?: (args: {
        editId: string;
        documentId: string;
        versionId: string | null;
        message: string;
    }) => void;
}) {
    // Here rather than with the bulk actions: a single edit has none.
    useEditorDecisions(pending, { onResolveStart, onResolved, onError });
    if (cards.length === 0) return null;

    const docCount = filenameByDocId.size;
    const summary =
        pending.length > 0
            ? docCount > 1
                ? `${pending.length} tracked changes across ${docCount} documents`
                : `${pending.length} tracked ${pending.length === 1 ? "change" : "changes"}`
            : docCount > 1
              ? `${resolvedCount} resolved tracked changes across ${docCount} documents`
              : `${resolvedCount} resolved tracked ${resolvedCount === 1 ? "change" : "changes"}`;

    return (
        <EditCardsSectionUI
            summary={summary}
            className={`${RESPONSE_GLASS_SURFACE} overflow-hidden`}
            actions={
                pending.length > 0 ? (
                    <BulkEditActions
                        pending={pending}
                        onResolveStart={onResolveStart}
                        onResolved={onResolved}
                        onError={onError}
                    />
                ) : undefined
            }
        >
            {cards}
        </EditCardsSectionUI>
    );
}
