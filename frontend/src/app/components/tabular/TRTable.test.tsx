import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { TRTable } from "./TRTable";
import type { Document, TabularReviewRow } from "../shared/types";

const row = {
    id: "row-1",
    label: "Contracts",
    row_type: "folder",
    document_id: null,
    source_document_ids: ["doc-1", "doc-2"],
} as TabularReviewRow;
const documents = [
    {
        id: "doc-1",
        filename: "Agreement.pdf",
        file_type: "pdf",
    },
    {
        id: "doc-2",
        filename: "Schedule.docx",
        file_type: "docx",
    },
] as Document[];

function renderTable(
    documentGrouping: "document" | "folder" = "folder",
    tableRows: TabularReviewRow[] = [row],
    onDocumentOpen = vi.fn(),
    hiddenDocumentCount = 0,
) {
    const renderResult = render(
        <TRTable
            loading={false}
            documentGrouping={documentGrouping}
            columns={[]}
            rows={tableRows}
            documents={documents}
            cells={[]}
            savingColumn={false}
            savingColumnsConfig={false}
            selectedRowIds={[]}
            hiddenDocumentCount={hiddenDocumentCount}
            onSelectionChange={vi.fn()}
            onDocumentOpen={onDocumentOpen}
            onExpand={vi.fn()}
            onCitationClick={vi.fn()}
            onUpdateColumn={vi.fn()}
            onDeleteColumn={vi.fn()}
            onAddColumn={vi.fn()}
            onAddDocuments={vi.fn()}
        />,
    );
    return { ...renderResult, onDocumentOpen };
}

describe("TRTable", () => {
    it("says a review's documents are not shared instead of offering to start one", () => {
        renderTable("document", [], vi.fn(), 1);
        expect(
            screen.getByText("1 document in this review is not shared with you."),
        ).toBeInTheDocument();
        expect(screen.queryByText("Add columns and documents to get started.")).toBeNull();
    });

    it("counts several withheld documents beside the rows the reader can see", () => {
        renderTable("folder", [row], vi.fn(), 2);
        expect(screen.getByText("Contracts")).toBeInTheDocument();
        expect(
            screen.getByText("2 documents in this review are not shared with you."),
        ).toBeInTheDocument();
    });

    it("offers to start an empty review when nothing is withheld", () => {
        renderTable("document", []);
        expect(screen.getByText("Add columns and documents to get started.")).toBeInTheDocument();
        expect(screen.queryByText(/not shared with you/)).toBeNull();
    });

    // The grid here is div-based (no table/columnheader/rowheader roles), so
    // this asserts on rendered content rather than ARIA table semantics.
    it("renders one table row for a grouped folder", () => {
        const { container } = renderTable();
        expect(screen.getByText("Folder / Document")).toBeInTheDocument();
        expect(screen.getByText("Folder / Document").parentElement).toHaveClass(
            "text-gray-700",
        );
        expect(screen.getByText("Contracts")).toBeInTheDocument();
        expect(container.querySelector(".table-surface")).toHaveClass(
            "tabular-review-table-surface",
        );
        expect(
            screen.getByText("Folder / Document").parentElement,
        ).toHaveClass("table-sticky-cell");
        expect(
            screen.getByText("Contracts").closest(".table-sticky-cell"),
        ).not.toBeNull();
        // One select-all checkbox in the header plus one per logical review row.
        expect(screen.getAllByRole("checkbox")).toHaveLength(2);
    });

    it("gives its rows the header row's 40px, loading or not", () => {
        const { rerender } = renderTable();
        expect(
            screen.getByText("Contracts").closest('[data-slot="table-row"]'),
        ).toHaveClass("h-10", "items-stretch");
        expect(
            screen.getByText("Contracts").closest('[data-slot="table-row"]'),
        ).not.toHaveClass("h-auto");

        rerender(
            <TRTable
                loading
                documentGrouping="folder"
                columns={[]}
                rows={[]}
                documents={[]}
                cells={[]}
                savingColumn={false}
                savingColumnsConfig={false}
                selectedRowIds={[]}
                onSelectionChange={vi.fn()}
                onDocumentOpen={vi.fn()}
                onExpand={vi.fn()}
                onCitationClick={vi.fn()}
                onUpdateColumn={vi.fn()}
                onDeleteColumn={vi.fn()}
                onAddColumn={vi.fn()}
                onAddDocuments={vi.fn()}
            />,
        );
        const skeletonRows = document.querySelectorAll(
            ".table-sticky-header ~ .flex",
        );
        expect(skeletonRows.length).toBeGreaterThan(0);
        for (const skeletonRow of skeletonRows) {
            expect(skeletonRow).toHaveClass("h-10");
        }
    });

    it("uses Document as the header for document grouping", () => {
        renderTable("document");
        expect(screen.getByText("Document")).toBeInTheDocument();
        expect(
            screen.queryByText("Folder / Document"),
        ).not.toBeInTheDocument();
    });

    it("expands a folder row to list its source documents", () => {
        const { onDocumentOpen } = renderTable();
        fireEvent.click(screen.getByText("Contracts"));
        expect(screen.getByText("Agreement.pdf")).toBeInTheDocument();
        expect(screen.getByText("Schedule.docx")).toBeInTheDocument();

        fireEvent.click(
            screen.getByRole("button", { name: "Open Agreement.pdf" }),
        );
        expect(onDocumentOpen).toHaveBeenCalledWith(row, documents[0]);
    });

    it("opens a standalone document row from its document name", () => {
        const documentRow = {
            ...row,
            label: "Agreement.pdf",
            row_type: "document",
            document_id: "doc-1",
            source_document_ids: ["doc-1"],
        } as TabularReviewRow;
        const { onDocumentOpen } = renderTable(
            "document",
            [documentRow],
        );

        fireEvent.click(
            screen.getByRole("button", { name: "Open Agreement.pdf" }),
        );

        expect(onDocumentOpen).toHaveBeenCalledWith(
            documentRow,
            documents[0],
        );
    });
});
