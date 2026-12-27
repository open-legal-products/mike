import { describe, expect, it } from "vitest";

import { quoteSearchTexts } from "./pptxQuoteSearch";

describe("quoteSearchTexts", () => {
    it("tries each elided or page-broken piece of every quote, in order", () => {
        expect(
            quoteSearchTexts([
                "Revenue grew 12% … driven by renewals",
                "Slide two[[PAGE_BREAK]]Slide three...",
            ]),
        ).toEqual([
            "Revenue grew 12%",
            "driven by renewals",
            "Slide two",
            "Slide three",
        ]);
    });

    it("adds a single-spaced form of a piece whose lines were joined", () => {
        expect(quoteSearchTexts(["Term  of\nthe agreement"])).toEqual([
            "Term  of\nthe agreement",
            "Term of the agreement",
        ]);
    });

    it("has nothing to look for without a quote", () => {
        expect(quoteSearchTexts([])).toEqual([]);
        expect(quoteSearchTexts(["  …  "])).toEqual([]);
    });
});
