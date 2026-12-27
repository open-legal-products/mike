import { fireEvent, render, screen } from "@testing-library/react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vitest";
import type { Document } from "@/app/components/shared/types";
import type { DocumentVersion } from "@/app/lib/mikeApi";
import { DocumentSidePanel } from "./DocumentSidePanel";

// Stand in for a viewer whose context menu portals to document.body.
vi.mock("@/app/components/shared/views/DocxView", () => ({
    DocxView: () =>
        createPortal(<button type="button">Viewer menu item</button>, document.body),
}));

vi.mock("@/app/components/shared/views/PdfView", () => ({
    PdfView: () => <div data-testid="pdf-view" />,
}));

const doc: Document = {
    id: "doc-1",
    project_id: "project-1",
    filename: "agreement.docx",
    file_type: "docx",
    storage_path: "documents/agreement.docx",
    pdf_storage_path: null,
    size_bytes: 1024,
    page_count: null,
    structure_tree: null,
    status: "ready",
    created_at: "2026-09-27T00:00:00Z",
};

function renderPanel(
    onClose = vi.fn(),
    options: {
        readOnly?: boolean;
        versions?: DocumentVersion[];
        doc?: Document;
    } = {},
) {
    render(
        <DocumentSidePanel
            doc={options.doc ?? doc}
            readOnly={options.readOnly ?? true}
            versions={options.versions ?? []}
            versionsLoading={false}
            onClose={onClose}
            onLoadVersions={vi.fn()}
            onSelectVersion={vi.fn()}
            onDownloadDocument={vi.fn()}
            onDownloadVersion={vi.fn()}
            onRenameVersion={vi.fn()}
            onDeleteVersion={vi.fn()}
            onUploadNewVersion={vi.fn()}
            onReplaceVersion={vi.fn()}
            onDelete={vi.fn()}
        />,
    );
    return onClose;
}

it("stays open for portaled menus opened from the viewer, but closes on a real outside press", async () => {
    const onClose = renderPanel();
    fireEvent.pointerDown(await screen.findByRole("button", { name: "Viewer menu item" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(document.body);
    expect(onClose).toHaveBeenCalledOnce();
});

it("titles the document view and lists the latest version first", () => {
    const version = (n: number, createdAt: string): DocumentVersion => ({
        id: `v${n}`,
        version_number: n,
        source: "upload",
        created_at: createdAt,
        filename: `agreement-v${n}.docx`,
    });
    renderPanel(vi.fn(), {
        readOnly: false,
        // Out of order on purpose: the list must not rely on the API's order.
        versions: [
            version(1, "2026-09-01T00:00:00Z"),
            version(3, "2026-09-02T00:00:00Z"),
            version(2, "2026-09-03T00:00:00Z"),
        ],
    });

    expect(
        screen.getByRole("heading", { name: "agreement-v3.docx" }),
    ).toBeInTheDocument();
    expect(
        screen
            .getAllByRole("button", { name: /^Download Version/ })
            .map((button) => button.getAttribute("aria-label")),
    ).toEqual([
        "Download Version 3",
        "Download Version 2",
        "Download Version 1",
    ]);

    // Each is a glass row; the version on screen is marked as current.
    const rowOf = (n: number) =>
        screen
            .getByRole("button", { name: `Download Version ${n}` })
            .closest('[role="button"]');
    expect(rowOf(2)).toHaveClass("liquid-glass-flat");
    expect(rowOf(2)).not.toHaveAttribute("aria-current");
    expect(rowOf(3)).toHaveAttribute("aria-current", "true");
});

it("shows a legacy .doc as its PDF rendition once its versions have loaded", () => {
    // The DOCX viewer cannot parse the binary Word format.
    renderPanel(vi.fn(), {
        doc: { ...doc, filename: "lease.doc", file_type: "doc" },
        versions: [
            {
                id: "v1",
                version_number: 1,
                source: "upload",
                created_at: "2026-09-01T00:00:00Z",
                filename: "lease.doc",
                file_type: "doc",
            },
        ],
    });

    expect(screen.getByTestId("pdf-view")).toBeInTheDocument();
    expect(
        screen.queryByRole("button", { name: "Viewer menu item" }),
    ).not.toBeInTheDocument();
});
