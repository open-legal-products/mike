import { cleanup, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { describe, expect, it, vi } from "vitest";
import type {
    ColumnConfig,
    Document,
    TabularCell,
    TabularReviewRow,
} from "../shared/types";
import { TRSidePanel } from "./TRSidePanel";

type Quotes = { quote: string }[] | undefined;
const quoteText = (quotes: Quotes) => quotes?.map((q) => q.quote).join("|");

vi.mock("../shared/views/PdfView", () => ({
    PdfView: ({ doc }: { doc: { document_id: string } }) => (
        <div data-testid="pdf-view">{doc.document_id}</div>
    ),
}));
type ViewerProps = { documentId: string; quotes?: Quotes; refetchKey?: string | number };
const mounts = vi.hoisted(() => [] as string[]);
function MockViewer({ testId, documentId, quotes, refetchKey }: ViewerProps & { testId: string }) {
    useEffect(() => {
        mounts.push(testId);
    }, [testId]);
    return <div data-testid={testId} data-quotes={quoteText(quotes)} data-refetch={refetchKey}>{documentId}</div>;
}
vi.mock("../shared/views/DocxView", () => ({
    DocxView: (props: ViewerProps) => <MockViewer testId="docx-view" {...props} />,
}));
vi.mock("../shared/views/PptxView", () => ({
    PptxView: (props: ViewerProps) => <MockViewer testId="pptx-view" {...props} />,
}));
vi.mock("../shared/views/SpreadsheetView", () => ({
    SpreadsheetView: () => <div data-testid="spreadsheet-view" />,
}));

const column = { index: 0, name: "Clause", prompt: "Extract the clause" } as ColumnConfig;

function renderSource(document: Partial<Document>, citationQuote?: string) {
    return render(sourcePanel(document, citationQuote));
}

function sourcePanel(document: Partial<Document>, citationQuote?: string) {
    const doc = { id: "doc-1", active_version_number: 1, ...document } as Document;
    const row = {
        id: "row-1",
        label: doc.filename,
        row_type: "document",
        document_id: doc.id,
        source_document_ids: [doc.id],
    } as TabularReviewRow;
    const cell = {
        id: "cell-1",
        row_id: row.id,
        column_index: column.index,
        status: "done",
        content: { summary: "Answer", flag: "grey", reasoning: "" },
    } as TabularCell;
    return (
        <TRSidePanel
            cell={cell}
            row={row}
            rows={[row]}
            documentId={doc.id}
            documents={[doc]}
            column={column}
            columns={[column]}
            displayDocument
            citationDocumentId={citationQuote ? doc.id : undefined}
            citationQuote={citationQuote}
            onClose={vi.fn()}
            onNavigate={vi.fn()}
        />
    );
}

describe("TRSidePanel source viewers", () => {
    it.each([
        ["Agreement.docx", "docx", null, "docx-view"],
        // An upload from before EigenPal rendered Word files kept a PDF rendition:
        // the review opens the Word file itself all the same.
        ["Agreement.docx", "docx", "renditions/doc-1.pdf", "docx-view"],
        ["Board deck.pptx", "pptx", null, "pptx-view"],
        ["Board deck.pptx", "pptx", "renditions/doc-1.pdf", "pptx-view"],
        // Legacy binary Office files still open as their LibreOffice PDF.
        ["Agreement.doc", "doc", "renditions/doc-1.pdf", "pdf-view"],
        ["Board deck.ppt", "ppt", "renditions/doc-1.pdf", "pdf-view"],
    ])("opens %s (%s, rendition %s) in %s", (filename, fileType, pdfPath, viewer) => {
        renderSource({ filename, file_type: fileType, pdf_storage_path: pdfPath });

        expect(screen.getByTestId(viewer)).toHaveTextContent("doc-1");
        for (const other of ["docx-view", "pptx-view", "pdf-view"]) {
            if (other !== viewer) expect(screen.queryByTestId(other)).toBeNull();
        }
    });

    it.each([
        ["Agreement.docx", "docx", "docx-view"],
        ["Board deck.pptx", "pptx", "pptx-view"],
    ])("passes a cited quote in %s to its viewer", (filename, fileType, viewer) => {
        renderSource({ filename, file_type: fileType }, "Change of control");

        expect(screen.getByTestId(viewer)).toHaveAttribute(
            "data-quotes",
            "Change of control",
        );
        expect(screen.getByLabelText("Clear highlight")).toBeInTheDocument();
    });

    it.each([
        ["Agreement.docx", "docx", "docx-view"],
        ["Board deck.pptx", "pptx", "pptx-view"],
    ])("fetches %s again for a new version or an in-place edit", (filename, fileType, viewer) => {
        const source = { filename, file_type: fileType, current_version_id: "v1", content_sha256: "a" };
        const { unmount } = renderSource(source);
        const first = screen.getByTestId(viewer).getAttribute("data-refetch");
        unmount();

        renderSource({ ...source, content_sha256: "b" });
        const edited = screen.getByTestId(viewer).getAttribute("data-refetch");
        cleanup();
        renderSource({ ...source, current_version_id: "v2" });
        const versioned = screen.getByTestId(viewer).getAttribute("data-refetch");

        expect(new Set([first, edited, versioned]).size).toBe(3);
    });

    it.each([
        ["Agreement.docx", "docx", "docx-view"],
        ["Board deck.pptx", "pptx", "pptx-view"],
    ])("opens a fresh %s preview rather than the previous file's", (filename, fileType, viewer) => {
        const source = { filename, file_type: fileType, current_version_id: "v1", content_sha256: "a" };
        mounts.length = 0;
        const { rerender } = render(sourcePanel(source));
        rerender(sourcePanel(source));
        expect(mounts).toEqual([viewer]);

        rerender(sourcePanel({ ...source, content_sha256: "b" }));
        rerender(sourcePanel({ ...source, content_sha256: "b", current_version_id: "v2" }));
        expect(mounts).toEqual([viewer, viewer, viewer]);
    });
});
