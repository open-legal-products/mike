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

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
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
});
