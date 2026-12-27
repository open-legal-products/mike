/**
 * The texts to look for, in order, to find a cited passage in a deck. A
 * quote is cut where the citation elides or crosses a page (`…`, `...`,
 * `[[PAGE_BREAK]]`), as in DocxView, because the deck holds each piece apart
 * (a slide's text boxes, its notes). Each piece is also tried with its runs
 * of whitespace made single spaces, since a quote read from a deck joins the
 * lines of a text box with whatever the extractor chose.
 */
export function quoteSearchTexts(quotes: readonly string[]): string[] {
    const texts: string[] = [];
    for (const quote of quotes) {
        for (const segment of quote.split(/\[\[PAGE_BREAK\]\]|\.{3}|…/)) {
            const trimmed = segment.trim();
            if (!trimmed) continue;
            for (const text of [trimmed, trimmed.replace(/\s+/g, " ")]) {
                if (!texts.includes(text)) texts.push(text);
            }
        }
    }
    return texts;
}
