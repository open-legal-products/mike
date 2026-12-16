import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DocResult } from "@/app/hooks/useFetchSingleDoc";
import { PdfView } from "./PdfView";

const mocks = vi.hoisted(() => ({
    result: null as DocResult,
    pptxProps: vi.fn(),
}));
vi.mock("@/app/hooks/useFetchSingleDoc", () => ({
    useFetchSingleDoc: () => ({ result: mocks.result, loading: false, error: null }),
}));
vi.mock("./PptxView", () => ({
    PptxView: (props: unknown) => {
        mocks.pptxProps(props);
        return <div data-testid="pptx-view" />;
    },
}));

const observed: Element[] = [];

beforeEach(() => {
    vi.clearAllMocks();
    observed.length = 0;
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe(element: Element) {
                observed.push(element);
            }
            disconnect() {}
        },
    );
});

describe("PdfView with a deck in place of a PDF", () => {
    it("hands a presentation response to the PPTX viewer with its citation", () => {
        mocks.result = { type: "presentation" };
        render(
            <PdfView
                doc={{ document_id: "deck", version_id: "v2" }}
                displayUrl="/display/deck"
                refetchKey="r1"
                quotes={[{ page: 2, quote: "Change of control" }]}
                quoteFocusKey={3}
                rounded={false}
            />,
        );

        expect(screen.getByTestId("pptx-view")).toBeInTheDocument();
        expect(mocks.pptxProps).toHaveBeenLastCalledWith(
            expect.objectContaining({
                documentId: "deck",
                versionId: "v2",
                displayUrl: "/display/deck",
                refetchKey: "r1",
                quotes: [{ page: 2, quote: "Change of control" }],
                quoteFocusKey: 3,
                rounded: false,
            }),
        );
    });

    it("keeps its own canvas for a PDF", () => {
        mocks.result = null;
        render(<PdfView doc={{ document_id: "doc" }} />);

        expect(screen.queryByTestId("pptx-view")).toBeNull();
    });

    it("watches the new viewport when a PDF follows a deck in the same view", () => {
        mocks.result = { type: "presentation" };
        const { container, rerender } = render(
            <PdfView doc={{ document_id: "doc", version_id: "deck" }} />,
        );
        expect(screen.getByTestId("pptx-view")).toBeInTheDocument();

        // The next version is fetched: the PDF viewport returns.
        mocks.result = null;
        rerender(<PdfView doc={{ document_id: "doc", version_id: "pdf" }} />);

        const viewport = container.querySelector("[data-document-scroll-viewport]");
        expect(viewport).not.toBeNull();
        expect(observed.at(-1)).toBe(viewport);
    });
});
