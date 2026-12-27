"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type RefObject } from "react";
import {
    PptxEditor,
    useDocumentSearch,
    useEditorState,
    useOpenFailure,
    usePptxEditor,
} from "@pptx-editor.dev/react";
import "@pptx-editor.dev/core/styles/editor.css";
import { quoteSearchTexts } from "./pptxQuoteSearch";

export interface PptxRendererProps {
    bytes: ArrayBuffer;
    /** Cited passages; the first one found is selected and its slide shown. */
    quotes?: readonly string[];
    /** A new value shows the cited passage again. */
    quoteFocusKey?: string | number;
    onReady: () => void;
    onRefused: () => void;
}

/** Whether the deck itself has loaded, not merely the editor around it. */
function useDeckLoaded(): boolean {
    return useEditorState((snapshot) => snapshot.status === "ready");
}

/**
 * Reports the deck once it has loaded, and a deck the editor refused to open
 * whenever it decides: as with DOCX, the refusal of a large file can come
 * after the deck reported ready. `PptxEditor`'s own `onReady` fires when the
 * editor instance exists, before the file has opened.
 */
function DeckStatusReporter({ onReady, onRefused }: {
    onReady: () => void;
    onRefused: () => void;
}) {
    const loaded = useDeckLoaded();
    const failed = useEditorState((snapshot) => snapshot.status === "error");
    const { failure } = useOpenFailure();
    useEffect(() => { if (loaded) onReady(); }, [loaded, onReady]);
    useEffect(() => { if (failure || failed) onRefused(); }, [failure, failed, onRefused]);
    return null;
}

/**
 * Shows a cited passage with the editor's own find, once the deck has
 * loaded: the first match is selected and its slide shown. A quote the deck
 * does not hold (or no quote) leaves the reader on their slide with nothing
 * selected, so an earlier citation's passage does not stay marked.
 */
function QuoteFinder({ quotes, quoteFocusKey }: {
    quotes?: readonly string[];
    quoteFocusKey?: string | number;
}) {
    const loaded = useDeckLoaded();
    const editor = usePptxEditor();
    const { find, clear } = useDocumentSearch();
    const quoteKey = JSON.stringify(quotes ?? []);
    useEffect(() => {
        if (!loaded) return;
        const texts = quoteSearchTexts(JSON.parse(quoteKey) as string[]);
        for (const text of texts) {
            if (find(text, { selectFirst: true }).length) return;
        }
        // The search's clear() resets its query, not the editor's selection.
        clear();
        editor?.setSelection({ kind: "none" });
    }, [loaded, quoteKey, quoteFocusKey, find, clear, editor]);
    return null;
}

/**
 * Below this width the thumbnail rail starts folded to a strip, so a narrow
 * side panel keeps its width for the slide. The reader can still open it.
 */
const FOLD_RAIL_BELOW_PX = 640;

/** The viewer's words where the editor's own assume someone may edit. */
const VIEW_LOCALE: ComponentProps<typeof PptxEditor>["locale"] = {
    notes: { placeholder: "No speaker notes" },
};

/**
 * The rail keeps only Hide and Show thumbnails: its add, layout, duplicate,
 * move and delete buttons edit the deck, which a viewer never does.
 */
const VIEW_RAIL_ACTIONS = (
    <>
        <PptxEditor.SlideRail.Collapse />
        <PptxEditor.SlideRail.Expand />
    </>
);

function useIsNarrow(ref: RefObject<HTMLElement | null>): boolean {
    const [narrow, setNarrow] = useState(false);
    useLayoutEffect(() => {
        const el = ref.current;
        if (!el || typeof ResizeObserver === "undefined") return;
        const measure = () => setNarrow(el.clientWidth > 0 && el.clientWidth < FOLD_RAIL_BELOW_PX);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        return () => observer.disconnect();
    }, [ref]);
    return narrow;
}

/**
 * EigenPal's PPTX editor in viewing mode, with no formatting toolbar, canvas
 * menu or slide actions. The slide rail and speaker notes stay: they are how
 * a reader moves through a deck and reads what the presenter would say, and
 * in viewing mode the notes cannot be typed into. Without host fonts the
 * editor uses the deck's embedded fonts and its packaged, metric-compatible
 * substitutes, and makes no network request.
 */
export default function PptxRenderer({ bytes, quotes, quoteFocusKey, onReady, onRefused }: PptxRendererProps) {
    const document = useMemo(() => new Uint8Array(bytes), [bytes]);
    const containerRef = useRef<HTMLDivElement>(null);
    const narrow = useIsNarrow(containerRef);
    // Until the reader opens or folds the rail, the panel's width decides.
    const [railChoice, setRailChoice] = useState<boolean | null>(null);
    return (
        <div ref={containerRef} className="flex h-full min-h-0 flex-col" data-pptx-renderer="eigenpal">
            <PptxEditor
                document={document}
                mode="view"
                locale={VIEW_LOCALE}
                toolbar={false}
                contextMenu={false}
                openFailure={false}
                slideRail={{
                    open: railChoice ?? !narrow,
                    onOpenChange: setRailChoice,
                    preset: false,
                    children: VIEW_RAIL_ACTIONS,
                }}
                className="h-full min-h-0"
            >
                <DeckStatusReporter onReady={onReady} onRefused={onRefused} />
                <QuoteFinder quotes={quotes} quoteFocusKey={quoteFocusKey} />
            </PptxEditor>
        </div>
    );
}
