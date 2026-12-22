// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownContent } from "./MarkdownContent";

function renderWithoutDom(text: string) {
    return renderToStaticMarkup(
        <MarkdownContent
            text={text}
            inlineCitationTargets={[]}
            caseCitations={new Map()}
            caseDocuments={new Map()}
        />,
    );
}

describe("MarkdownContent maths without a DOM", () => {
    it("renders inline and display maths", () => {
        const html = renderWithoutDom(
            "Interest is $$P \\times r$$ a year.\n\n$$\n\\frac{a}{b}\n$$",
        );

        expect(html.match(/class="katex"/g)).toHaveLength(2);
        expect(html.match(/class="katex-display"/g)).toHaveLength(1);
        expect(html).toContain("<mfrac><mi>a</mi><mi>b</mi></mfrac>");
    });

    it("shows the source of maths containing consecutive low surrogates", () => {
        const html = renderWithoutDom("Before $$x\uDC00\uDC00y$$ after");

        expect(html).toContain('class="katex-error"');
        expect(html).toContain("Before ");
        expect(html).toContain(" after");
    });
});
