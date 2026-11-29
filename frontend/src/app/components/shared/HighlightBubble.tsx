"use client";

import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { LIQUID_GLASS_TRANSLUCENT_EVEN_CLASS, TextButtonUI } from "@mike/ui";
import type { EditAnnotation } from "./types";
import {
    dockHighlightBubble,
    highlightRects,
    highlightViewport,
    placeHighlightBubble,
} from "./highlightBubblePlacement";

/** How long a highlight may take to be painted before the bubble docks. */
const DOCK_DELAY_MS = 2500;

interface Props {
    /** The positioned element the document is drawn in. */
    hostRef: RefObject<HTMLElement | null>;
    /** Names what is highlighted, and changes when something else is. */
    highlightKey: string;
    /** The highlighted tracked change; without it, a quote is highlighted. */
    edit?: EditAnnotation | null;
    /** False when nothing will be painted, as for an unverified quote. */
    hasMark?: boolean;
    /** "Citation 3". */
    label: string;
    onPrevious?: () => void;
    onNext?: () => void;
    onClose: () => void;
    /** Shown for a tracked change. */
    onResolve?: (verb: "accept" | "reject") => void;
    resolving?: "accept" | "reject" | null;
    resolveDisabled?: boolean;
}

/**
 * The bubble above a highlighted quote or tracked change: accept or reject
 * the change, step to the previous or next one, or clear the highlight.
 *
 * It is drawn over the document rather than in it, and follows the highlight
 * as the document scrolls, zooms and lays out again.
 */
export function HighlightBubble({
    hostRef,
    highlightKey,
    edit = null,
    hasMark = true,
    label,
    onPrevious,
    onNext,
    onClose,
    onResolve,
    resolving = null,
    resolveDisabled = false,
}: Props) {
    const bubbleRef = useRef<HTMLDivElement>(null);
    const editRef = useRef(edit);
    useEffect(() => {
        editRef.current = edit;
    }, [edit]);

    useEffect(() => {
        const started = performance.now();
        let seen = false;
        let frame = 0;
        // Pages paint late, and zoom and virtualization move or replace the
        // marks without any event to listen for, so follow them by frame.
        const follow = () => {
            frame = requestAnimationFrame(follow);
            const host = hostRef.current;
            const bubble = bubbleRef.current;
            if (!host || !bubble) return;
            const size = bubble.getBoundingClientRect();
            const viewport = highlightViewport(host);
            const rects = hasMark ? highlightRects(host, editRef.current) : [];
            seen ||= rects.length > 0;
            const dock =
                !seen &&
                (!hasMark || performance.now() - started > DOCK_DELAY_MS);
            const place = dock
                ? dockHighlightBubble(viewport, size)
                : placeHighlightBubble(rects, viewport, size);
            setStyle(bubble, "visibility", place ? "visible" : "hidden");
            if (!place) return;
            const origin = host.getBoundingClientRect();
            const x = Math.round(place.left - origin.left);
            const y = Math.round(place.top - origin.top);
            setStyle(bubble, "transform", `translate(${x}px, ${y}px)`);
        };
        follow();
        return () => cancelAnimationFrame(frame);
    }, [hostRef, highlightKey, hasMark]);

    const noun = onResolve ? "change" : "citation";
    return (
        <div
            ref={bubbleRef}
            role="group"
            aria-label={label}
            style={{ visibility: "hidden" }}
            className={`absolute left-0 top-0 z-20 flex h-9 items-center gap-0.5 rounded-full px-1 ${LIQUID_GLASS_TRANSLUCENT_EVEN_CLASS}`}
            // Keep the caret and selection in the document.
            onMouseDown={(event) => event.preventDefault()}
        >
            {onResolve && (
                <>
                    <BubbleButton
                        onClick={() => onResolve("accept")}
                        loading={resolving === "accept"}
                        disabled={resolveDisabled || resolving !== null}
                    >
                        Accept
                    </BubbleButton>
                    <BubbleButton
                        onClick={() => onResolve("reject")}
                        loading={resolving === "reject"}
                        disabled={resolveDisabled || resolving !== null}
                    >
                        Reject
                    </BubbleButton>
                </>
            )}
            <BubbleButton
                iconName={`Previous ${noun}`}
                onClick={onPrevious}
                disabled={!onPrevious}
            >
                <ChevronLeft aria-hidden="true" className="h-4 w-4" />
            </BubbleButton>
            <BubbleButton
                iconName={`Next ${noun}`}
                onClick={onNext}
                disabled={!onNext}
            >
                <ChevronRight aria-hidden="true" className="h-4 w-4" />
            </BubbleButton>
            <BubbleButton iconName="Clear highlight" onClick={onClose}>
                <X aria-hidden="true" className="h-4 w-4" />
            </BubbleButton>
        </div>
    );
}

function BubbleButton({
    iconName,
    children,
    ...props
}: {
    /** Names a button that shows only an icon. */
    iconName?: string;
    onClick?: () => void;
    loading?: boolean;
    disabled?: boolean;
    children: ReactNode;
}) {
    return (
        <TextButtonUI
            size={iconName ? "icon-xs" : "xs"}
            aria-label={iconName}
            title={iconName}
            className={`h-7 rounded-full text-gray-700 hover:bg-gray-500/10 hover:text-gray-950 disabled:hover:bg-transparent ${iconName ? "w-7" : "px-2.5 text-sm font-medium"}`}
            {...props}
        >
            {children}
        </TextButtonUI>
    );
}

function setStyle(
    element: HTMLElement,
    property: "visibility" | "transform",
    value: string,
) {
    if (element.style[property] !== value) element.style[property] = value;
}
