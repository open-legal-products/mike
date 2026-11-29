import type { EditAnnotation } from "./types";
import { docxRevisionElements } from "./views/docxRevisionElements";

type Box = Pick<DOMRect, "left" | "top" | "right" | "bottom">;

/** Space between the bubble and the highlight, and the edges of the canvas. */
const GAP = 6;
const MARGIN = 8;

// What each viewer paints: PDF text, a legal source's text, a DOCX citation,
// and the spreadsheet's marker over its canvas.
const QUOTE_MARKS = [
    ".pdf-text-highlight",
    ".case-quote-highlight",
    '[data-highlight-set="citation"] .docx-text-highlight',
    "[data-highlight-anchor]",
].join(",");
const SCROLL_VIEWPORT =
    ".docx-editor__scroll-container, [data-document-scroll-viewport]";

/** The painted lines of the highlighted quote or tracked change, in order. */
export function highlightRects(
    host: HTMLElement,
    edit: EditAnnotation | null,
): DOMRect[] {
    const revisions = edit
        ? [
              ...docxRevisionElements(host, "del", edit.del_w_id, edit.deleted_text),
              ...docxRevisionElements(host, "ins", edit.ins_w_id, edit.inserted_text),
          ]
        : [];
    // An edit the review model does not know is found by its text and painted
    // like a quote.
    const marks = revisions.length
        ? revisions
        : [...host.querySelectorAll<HTMLElement>(QUOTE_MARKS)];
    return marks
        .flatMap((mark) => [...mark.getClientRects()])
        .filter((rect) => rect.width > 0 && rect.height > 0)
        .sort((a, b) => a.bottom - b.bottom || a.left - b.left);
}

/** The part of the canvas the document scrolls in, without its toolbars. */
export function highlightViewport(host: HTMLElement): DOMRect {
    return (
        host.querySelector(SCROLL_VIEWPORT) ?? host
    ).getBoundingClientRect();
}

/**
 * Where the bubble goes for a highlight, in the same coordinates: over its
 * first visible line, starting where that line starts; under its last visible
 * line where there is no room above. Null while the highlight is scrolled away.
 */
export function placeHighlightBubble(
    rects: readonly Box[],
    viewport: Box,
    size: { width: number; height: number },
): { left: number; top: number } | null {
    const visible = rects.filter(
        (rect) =>
            rect.bottom > viewport.top &&
            rect.top < viewport.bottom &&
            rect.right > viewport.left &&
            rect.left < viewport.right,
    );
    const first = visible[0];
    const last = visible[visible.length - 1];
    if (!first || !last) return null;
    const above = first.top - GAP - size.height;
    const below = last.bottom + GAP;
    const highest = viewport.top + MARGIN;
    const lowest = viewport.bottom - MARGIN - size.height;
    return {
        left: clamp(
            first.left,
            viewport.left + MARGIN,
            viewport.right - MARGIN - size.width,
        ),
        top: above >= highest ? above : below <= lowest ? below : highest,
    };
}

/** Over the bottom of the canvas, for a highlight that has no place in it. */
export function dockHighlightBubble(
    viewport: Box,
    size: { width: number; height: number },
): { left: number; top: number } {
    return {
        left: (viewport.left + viewport.right - size.width) / 2,
        top: viewport.bottom - 2 * MARGIN - size.height,
    };
}

function clamp(value: number, min: number, max: number) {
    return Math.max(min, Math.min(value, max));
}
