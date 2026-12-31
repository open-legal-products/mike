"use client";

import { useEffect, useState } from "react";
import { EditCardUI } from "@mike/ui";
import type { EditAnnotation } from "../shared/types";
import { RESPONSE_GLASS_SURFACE } from "./message/messageStyles";
import { resolveEdit, type EditResolutionHandlers } from "./editResolution";
import { describeEditFont, editFontPreviewClass } from "./editFormat";

interface Props extends EditResolutionHandlers {
    annotation: EditAnnotation;
    changeNumber?: number;
    /**
     * External override for this edit's status. When set, takes
     * precedence over the annotation's DB status and the card's own
     * internal state — used so bulk-resolved edits flip their per-card
     * UI the moment the bulk handler calls onResolved.
     */
    resolvedStatus?: "accepted" | "rejected";
    /**
     * True while an accept/reject request for any edit on this document
     * is in flight (from here or the bulk bar). When true the
     * Accept/Reject buttons disable so the user can't race resolutions.
     */
    isReloading?: boolean;
    onViewClick?: (ann: EditAnnotation) => void;
}

/**
 * Renders a single tracked-change proposal as a card in the assistant
 * message with Accept / Reject / View controls.
 */
export function EditCard({
    annotation,
    changeNumber,
    resolvedStatus,
    isReloading,
    onViewClick,
    onResolveStart,
    onResolved,
    onError,
}: Props) {
    const [busyAction, setBusyAction] = useState<
        "accept" | "reject" | null
    >(null);
    const busy = busyAction !== null;
    const [localStatus, setLocalStatus] = useState<
        "pending" | "accepted" | "rejected"
    >(annotation.status);
    // External override (from a bulk resolve) takes precedence over the
    // card's own click-driven state.
    const status = resolvedStatus ?? localStatus;

    useEffect(() => {
        if (busy) return;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- follow the stored status once no click of our own is pending
        setLocalStatus(annotation.status);
    }, [annotation.edit_id, annotation.status, busy]);

    const resolved = status !== "pending";

    const handle = async (verb: "accept" | "reject") => {
        if (busy || resolved) return;
        setBusyAction(verb);
        const nextStatus = await resolveEdit(
            annotation,
            verb,
            { onResolveStart, onResolved, onError },
            // Desktop: "Review the changes", when the accept is refused
            // because the document's file changed outside Mike.
            {
                onReview: onViewClick
                    ? () => onViewClick(annotation)
                    : undefined,
            },
        );
        if (nextStatus) setLocalStatus(nextStatus);
        setBusyAction(null);
    };

    return (
        <EditCardUI
            originalText={annotation.deleted_text}
            replacementText={annotation.inserted_text}
            previewContent={
                // A font change keeps the words: show them as they will look,
                // with the change spelled out, instead of a red/green diff.
                annotation.op === "format" ? (
                    <>
                        <span className={`text-gray-800 ${editFontPreviewClass(annotation.font)}`}>
                            {annotation.target_text}
                        </span>
                        <span className="ml-2 text-gray-400">{describeEditFont(annotation.font)}</span>
                    </>
                ) : undefined
            }
            reason={annotation.reason}
            changeNumber={changeNumber}
            status={status}
            ariaBusy={!!isReloading}
            surfaceClassName={`${RESPONSE_GLASS_SURFACE} p-2`}
            actionsDisabled={!!isReloading}
            busyAction={busyAction ?? undefined}
            onAccept={() => handle("accept")}
            onReject={() => handle("reject")}
            onView={
                onViewClick ? () => onViewClick(annotation) : undefined
            }
        />
    );
}
