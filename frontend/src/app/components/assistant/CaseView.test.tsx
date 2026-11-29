import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CaseView } from "./CaseView";

const document = {
    document_id: "case:test",
    title: "Example v Example, 123 U.S. 456",
    type: "case" as const,
    metadata: [],
    subdocuments: [
        {
            document_id: "case:test:opinion:1",
            title: "Lead Opinion by Judge One",
            type: "html" as const,
            html: '<p>Lead content</p><script>alert("unsafe")</script>',
        },
        {
            document_id: "case:test:opinion:2",
            title: "Dissent by Judge Two",
            type: "html" as const,
            html: "<p>Dissent content</p>",
        },
    ],
};

describe("CaseView", () => {
    beforeEach(() => {
        Element.prototype.scrollIntoView = vi.fn();
    });

    it.each([
        ["This is a fixture provision, not an actual legal authority.", "This is a fixture provision, not an actual legal authority.\n\n<script>literal</script>"],
        ["Le créancier peut exiger l’exécution…", "Le créancier peut exiger l’exécution…\nAutre texte."],
        ["The court considers this long common prefix and grants relief.", "The court considers this long common prefix and denies relief. The court considers this long common prefix and grants relief."],
    ])("highlights only the exact embedded source quote: %s", (text, body) => {
        const quote = { quote: text, verification: { verified: true }, target: { subdocument_id: "mcp:test:text" } };
        const { container } = render(<CaseView document={{ ...document,
            document_id: "mcp:test", type: "legislation", quote_verification: "exact", quote,
            subdocuments: [{ document_id: "mcp:test:text", title: "Synthetic source", type: "html", text: body }],
        }} activeQuote={quote} />);
        expect(container.querySelector(".case-quote-highlight")?.textContent).toBe(text);
    });

    it("keeps the tolerant match for a text-only opinion whose quote was verified tolerantly", () => {
        const quote = { quote: "Is relief denied?", target: { subdocument_id: "case:9:opinion:1" } };
        const { container } = render(<CaseView document={{ ...document,
            document_id: "case:9", quote,
            subdocuments: [{ document_id: "case:9:opinion:1", title: "Lead Opinion", type: "html", text: "Held: is relief denied! Yes." }],
        }} activeQuote={quote} />);
        expect(container.querySelector(".case-quote-highlight")?.textContent?.trim()).toBe("is relief denied!");
    });

    it("highlights source body rather than identical provider title metadata", () => {
        const quote = { quote: "Synthetic source", target: { subdocument_id: "mcp:test:text" } };
        const { container } = render(<CaseView document={{ ...document,
            document_id: "mcp:test", quote_verification: "exact", quote, subdocuments: [{
                document_id: "mcp:test:text", title: quote.quote, type: "html", text: `${quote.quote}. The actual body.`,
            }],
        }} activeQuote={quote} />);
        expect(container.querySelector(".case-quote-highlight")?.textContent).toBe(quote.quote);
        expect(container.querySelector(".case-quote-highlight")?.closest("h3")).toBeNull();
    });

    it("does not highlight a punctuation-mismatched embedded source quote", () => {
        const quote = { quote: "Is relief denied?", target: { subdocument_id: "mcp:test:text" } };
        const { container } = render(<CaseView document={{ ...document,
            document_id: "mcp:test", quote_verification: "exact", quote, subdocuments: [{
                document_id: "mcp:test:text", title: "Synthetic source", type: "html", text: "Is relief denied!",
            }],
        }} activeQuote={quote} />);
        expect(container.querySelector(".case-quote-highlight")).toBeNull();
    });

    it("renders already-hydrated subdocuments and sanitizes their HTML", () => {
        const { container } = render(<CaseView document={document} />);

        expect(screen.getByText("Lead content")).toBeInTheDocument();
        expect(container.querySelector("script")).not.toBeInTheDocument();
    });

    it("switches between normalized case subdocuments", () => {
        render(<CaseView document={document} />);

        fireEvent.click(
            screen.getByRole("button", { name: "Dissent by Judge Two" }),
        );
        expect(screen.getAllByText("Dissent content")).not.toHaveLength(0);
        expect(screen.queryByText("Lead content")).not.toBeInTheDocument();
    });

    it("offers a retry when hydration fails", () => {
        const onRetry = vi.fn();
        render(
            <CaseView
                document={{
                    document_id: "case:failed",
                    title: "Failed case",
                    type: "case",
                    metadata: [],
                }}
                error="Could not load this document."
                onRetry={onRetry}
            />,
        );

        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(onRetry).toHaveBeenCalledOnce();
    });

    it("moves to and highlights the active quote's subdocument", () => {
        const quote = {
            quote: "Dissent content",
            verification: { verified: true },
            target: {
                subdocument_id: "case:test:opinion:2",
            },
        };
        const { container, rerender } = render(
            <CaseView
                document={{ ...document, quote }}
                activeQuote={quote}
            />,
        );

        expect(screen.getAllByText("Dissent content")).not.toHaveLength(0);
        expect(screen.queryByText("Lead content")).not.toBeInTheDocument();
        expect(
            container.querySelector(".case-quote-highlight"),
        ).toHaveTextContent("Dissent content");
        rerender(<CaseView document={{ ...document, quote }} />);
        expect(container.querySelector(".case-quote-highlight")).toBeNull();
        expect(screen.getByText("Dissent content")).toBeVisible();
    });

    it("does not use the class EigenPal takes out of the text flow", () => {
        const quote = { quote: "Lead content", target: { subdocument_id: "case:test:opinion:1" } };
        const { container } = render(<CaseView document={{ ...document, quote }} activeQuote={quote} />);
        expect(container.querySelector(".case-quote-highlight")).not.toHaveClass("docx-text-highlight");
    });

    it("marks the full case quote across nested HTML nodes", () => {
        const quote = {
            quote: "The Court therefore concludes that relief is denied",
            verification: { verified: true },
            target: { subdocument_id: "case:test:opinion:1" },
        };
        const { container } = render(
            <CaseView
                document={{
                    ...document,
                    quote,
                    subdocuments: [
                        {
                            ...document.subdocuments[0],
                            html: "<p>The Court <strong>therefore concludes</strong> that relief is denied.</p>",
                        },
                    ],
                }}
                activeQuote={quote}
            />,
        );

        const highlights = Array.from(
            container.querySelectorAll(".case-quote-highlight"),
        );
        expect(highlights.length).toBeGreaterThan(1);
        const highlightedText = highlights
            .map((element) => element.textContent)
            .join("")
            .replace(/[^a-zA-Z0-9]/g, "")
            .toLowerCase();
        expect(highlightedText).toBe(
            "thecourtthereforeconcludesthatreliefisdenied",
        );
    });

    describe("a saved Legal Data Hunter source without its text", () => {
        const saved = {
            ...document,
            document_id: "mcp:test",
            type: "case" as const,
            subdocuments: [
                { document_id: "mcp:test:text", title: "R v X", type: "html" as const },
            ],
        };

        it("shows a spinner, not an empty body, while the text loads", () => {
            render(<CaseView document={saved} isLoading />);
            expect(
                screen.getByRole("status", { name: "Loading document" }),
            ).toBeInTheDocument();
            expect(
                screen.queryByText("No document text returned."),
            ).not.toBeInTheDocument();
        });

        it("shows the load error with a retry instead of an empty body", () => {
            const onRetry = vi.fn();
            render(
                <CaseView
                    document={saved}
                    error="Connect Legal Data Hunter in Settings → Connectors to view this source."
                    onRetry={onRetry}
                />,
            );
            expect(
                screen.getByText(
                    "Connect Legal Data Hunter in Settings → Connectors to view this source.",
                ),
            ).toBeInTheDocument();
            expect(
                screen.queryByText("No document text returned."),
            ).not.toBeInTheDocument();
            fireEvent.click(screen.getByRole("button", { name: "Try again" }));
            expect(onRetry).toHaveBeenCalledOnce();
        });

        it("shows the text once it has loaded", () => {
            render(
                <CaseView
                    document={{
                        ...saved,
                        subdocuments: [{ ...saved.subdocuments[0], text: "Held, the appeal is allowed." }],
                    }}
                />,
            );
            expect(screen.getByText("Held, the appeal is allowed.")).toBeInTheDocument();
            expect(screen.queryByRole("status", { name: "Loading document" })).not.toBeInTheDocument();
        });
    });
});
