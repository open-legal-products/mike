import { ADD_WORD_LOWER } from "@/app/lib/documentWording";

/**
 * Warning for a PDF whose pages carry no text layer (scanned without OCR). The
 * assistant reads PDFs through their text layer only, so those pages are
 * invisible to it even though the viewer shows them. Null when there is
 * nothing to warn about, including versions that were never measured.
 */
export function textLayerWarning(
    pageCount: number | null | undefined,
    textlessPageCount: number | null | undefined,
): string | null {
    if (!textlessPageCount || textlessPageCount < 1) return null;
    if (pageCount != null && textlessPageCount >= pageCount) {
        return `No text layer: this PDF looks scanned, so the assistant cannot read it. Run OCR on it and ${ADD_WORD_LOWER} it again.`;
    }
    const pages =
        pageCount != null
            ? `${textlessPageCount} of ${pageCount} pages`
            : `${textlessPageCount} ${textlessPageCount === 1 ? "page" : "pages"}`;
    const verb = textlessPageCount === 1 ? "has" : "have";
    const pronoun = textlessPageCount === 1 ? "it" : "them";
    return `${pages} ${verb} no text layer (likely scanned), so the assistant cannot read ${pronoun}.`;
}

/**
 * The same warning as a notice: a short title and the sentence under it, for
 * a panel that shows it as a card rather than as a tooltip.
 */
export function textLayerNotice(
    pageCount: number | null | undefined,
    textlessPageCount: number | null | undefined,
): { title: string; message: string } | null {
    if (!textlessPageCount || textlessPageCount < 1) return null;
    if (pageCount != null && textlessPageCount >= pageCount) {
        return {
            title: "No text layer",
            message:
                `This PDF looks scanned, so the assistant cannot read it. Run OCR on it and ${ADD_WORD_LOWER} it again.`,
        };
    }
    const pages =
        pageCount != null
            ? `${textlessPageCount} of ${pageCount} pages`
            : `${textlessPageCount} ${textlessPageCount === 1 ? "page" : "pages"}`;
    const verb = textlessPageCount === 1 ? "looks" : "look";
    const pronoun = textlessPageCount === 1 ? "it" : "them";
    return {
        title:
            textlessPageCount === 1
                ? "A page has no text layer"
                : "Some pages have no text layer",
        message: `${pages} ${verb} scanned, so the assistant cannot read ${pronoun}.`,
    };
}
