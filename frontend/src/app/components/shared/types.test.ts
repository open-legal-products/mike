import { describe, expect, it } from "vitest";
import { isPanelDocument, panelDocumentFromCitation, type DocumentCitation } from "./types";

it("recognizes embedded legal research documents from the citation stream", () => {
    expect(isPanelDocument({ document_id: "mcp:source", title: "Doctrine", type: "legal_research", metadata: [] })).toBe(true);
});

describe("panelDocumentFromCitation", () => {
    const citation: DocumentCitation = {
        type: "citation_data",
        kind: "document",
        ref: 1,
        doc_id: "document-1",
        document_id: "document-1",
        filename: "agreement.docx",
        page: 3,
        quote: "Cited words",
        verification: { verified: false },
    };
    const document = {
        document_id: "document-1",
        title: "agreement.docx",
        type: "docx" as const,
        metadata: [],
        quote: {
            quote: "Source words",
            verification: { verified: true },
            target: { page: 3 },
        },
    };

    it("builds the quote from the citation when it carries no document", () => {
        expect(panelDocumentFromCitation(citation).quote).toEqual({
            quote: "Cited words",
            verification: { verified: false },
            target: { page: 3 },
        });
    });

    it("locates a spreadsheet quote by cell and a case quote by opinion", () => {
        expect(
            panelDocumentFromCitation({ ...citation, sheet: "Fees", cell: "B7" }).quote?.target,
        ).toEqual({ page: 3, sheet: "Fees", cell: "B7" });
        expect(
            panelDocumentFromCitation({
                type: "citation_data",
                kind: "case",
                ref: 2,
                cluster_id: 55,
                opinion_id: 7,
                quote: "Held",
            }).quote,
        ).toEqual({ quote: "Held", target: { subdocument_id: "case:55:opinion:7" } });
    });

    it("uses the quote of the document it carries", () => {
        expect(panelDocumentFromCitation({ ...citation, document }).quote).toEqual(
            document.quote,
        );
    });

    it("leaves the quote out when only the source is opened", () => {
        expect(panelDocumentFromCitation({ ...citation, document }, false).quote).toBeUndefined();
        expect(panelDocumentFromCitation(citation, false).quote).toBeUndefined();
    });
});
