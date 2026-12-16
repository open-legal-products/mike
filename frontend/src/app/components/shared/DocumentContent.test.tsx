import { useState } from "react";
import userEvent from "@testing-library/user-event";
import { AssistantSidePanel } from "../assistant/AssistantSidePanel";
import { ProjectDocumentTabs } from "../projects/ProjectDocumentTabs";
import { panelDocumentAtVersion } from "@/app/lib/panelDocumentAtVersion";
import type { DocumentVersion } from "@/app/lib/mikeApi";
import {
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectDocumentPanels } from "../projects/ProjectDocumentPanels";
import {
    panelDocumentFromCitation,
    type DocumentCitation,
    type EditAnnotation,
} from "./types";
import { DocumentContent, type DocumentContentMode } from "./DocumentContent";
import type { HighlightControls } from "./highlightControls";

const { viewer, loadVersions, resolveEdit } = vi.hoisted(() => ({
    resolveEdit: vi.fn(),
    viewer: vi.fn(),
    loadVersions: vi.fn(),
}));
vi.mock("./views/DocxView", () => ({
    DocxView: (props: unknown) => {
        viewer(props);
        return <div>DOCX canvas</div>;
    },
}));
vi.mock("./views/PdfView", () => ({
    PdfView: (props: unknown) => {
        viewer(props);
        return <div>PDF canvas</div>;
    },
}));
vi.mock("./views/PptxView", () => ({
    PptxView: (props: unknown) => {
        viewer(props);
        return <div>PPTX canvas</div>;
    },
}));
vi.mock("./views/SpreadsheetView", () => ({
    SpreadsheetView: (props: unknown) => {
        viewer(props);
        return <div>Sheet canvas</div>;
    },
}));
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    getDocument: vi.fn().mockResolvedValue({ can_edit: true, can_delete: true }),
    listDocumentVersions: loadVersions,
    resolveDocumentEdit: resolveEdit,
}));

const citation: DocumentCitation = {
    type: "citation_data",
    ref: 1,
    doc_id: "doc-0",
    document_id: "doc",
    filename: "Agreement.docx",
    page: 1,
    quote: "First clause",
};
const secondCitation: DocumentCitation = {
    ...citation,
    ref: 2,
    page: 2,
    quote: "Second clause",
};
const edit: EditAnnotation = {
    edit_id: "edit",
    document_id: "doc",
    version_id: "v1",
    change_id: "change",
    inserted_text: "New wording",
    deleted_text: "Old wording",
    status: "pending",
};
function content(
    surface: "assistant" | "project",
    mode: DocumentContentMode,
    active = true,
    canEdit = true,
) {
    if (surface === "assistant")
        return (
            <DocumentContent
                showToolbarToggle
                canEdit={canEdit}
                document={panelDocumentFromCitation(
                    mode.kind === "citation" ? mode.citation : citation,
                )}
                mode={mode}
                active={active}
            />
        );
    return (
        <ProjectDocumentPanels
            tabs={[
                {
                    documentId: "doc",
                    filename: "Agreement.docx",
                    versionId: "v1",
                    annotation: mode.kind === "document" ? undefined : mode,
                    focusKey: mode.kind === "document" ? undefined : mode.focusKey,
                },
            ]}
            documents={[]}
            canEdit={canEdit}
            documentPermissions={() => ({ canEdit, canDelete: canEdit })}
            activeTabId={active ? "doc" : null}
            onWarningDismiss={vi.fn()}
        />
    );
}
function viewerProps() {
    return viewer.mock.calls.at(-1)![0];
}
beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => vi.unstubAllGlobals());

describe.each(["assistant", "project"] as const)(
    "%s shared content",
    (surface) => {
        it("offers Edit in both surfaces with their defaults and retains its state per panel", async () => {
            const { rerender } = render(content(surface, { kind: "document" }));
            const button = await screen.findByRole("button", { name: "Edit" });
            if (surface === "project") {
                expect(viewerProps().toolbarVisible).toBe(true);
                expect(button).toHaveAttribute("aria-pressed", "true");
                fireEvent.click(button);
            }
            expect(viewerProps().toolbarVisible).toBe(false);
            expect(button).toHaveClass("bg-transparent", "shadow-none", "text-muted-foreground");
            expect(button).toHaveAttribute("aria-expanded", "false");
            expect(button).toHaveAttribute("aria-pressed", "false");
            fireEvent.click(button);
            expect(viewerProps().toolbarVisible).toBe(true);
            expect(button).toHaveAttribute("aria-expanded", "true");
            expect(button).toHaveAttribute("aria-pressed", "true");
            expect(button).toHaveClass("text-foreground");
            expect(button).not.toHaveClass("text-muted-foreground");
            expect(viewerProps().defaultMode).toBe("edit");
            rerender(content(surface, { kind: "document" }, false));
            rerender(content(surface, { kind: "citation", citation }));
            expect(viewerProps().toolbarVisible).toBe(true);
            fireEvent.click(button);
            expect(viewerProps().toolbarVisible).toBe(false);
            expect(button).toHaveAttribute("aria-expanded", "false");
            expect(button).toHaveAttribute("aria-pressed", "false");
            expect(button).toHaveClass("text-muted-foreground");
            expect(button).not.toHaveClass("text-foreground");
        });

        it("keeps a DOCX read-only, with no Edit toggle, for a reader", () => {
            render(content(surface, { kind: "document" }, true, false));
            expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
            expect(viewerProps().toolbarVisible).toBe(false);
        });

        it("highlights the cited quote without a card for it", () => {
            const mode: DocumentContentMode = { kind: "citation", citation };
            const { rerender } = render(content(surface, mode));
            expect(viewerProps().quotes).toEqual([
                { page: 1, quote: "First clause" },
            ]);
            expect(screen.queryByText(/First clause/)).toBeNull();
            expect(screen.queryByLabelText("Citation 1")).toBeNull();
            for (const name of ["View", "Cite", "Close"])
                expect(screen.queryByRole("button", { name })).toBeNull();
            rerender(content(surface, { kind: "document" }));
            expect(viewerProps().quotes).toBeUndefined();
            rerender(
                content(surface, { kind: "citation", citation: secondCitation }),
            );
            expect(viewerProps().quotes).toEqual([
                { page: 2, quote: "Second clause" },
            ]);
        });

        it("drops the highlight while inactive and scrolls to it again when reopened", () => {
            const mode: DocumentContentMode = { kind: "citation", citation, focusKey: 1 };
            const { rerender } = render(content(surface, mode));
            expect(viewerProps().quoteFocusKey).toBe(1);
            rerender(content(surface, mode, false));
            expect(viewerProps().quotes).toBeUndefined();
            rerender(content(surface, { ...mode, focusKey: 2 }));
            expect(viewerProps().quotes).toEqual([
                { page: 1, quote: "First clause" },
            ]);
            expect(viewerProps().quoteFocusKey).toBe(2);
        });

        it("does not highlight an unverified quote", () => {
            render(
                content(surface, {
                    kind: "citation",
                    citation: {
                        ...citation,
                        quote: "Unmatched",
                        verification: { verified: false },
                    },
                }),
            );
            expect(viewerProps().quotes).toEqual([]);
        });

        it("keeps Download icon-only on both surfaces", () => {
            render(content(surface, { kind: "document" }));
            const download = screen.getByRole("button", { name: "Download" });
            expect(download).toHaveClass("w-6");
            expect(download).not.toHaveTextContent("Download");
        });

        it("highlights an edit without a card for it, and again when reopened", () => {
            const mode: DocumentContentMode = { kind: "edit", edit, focusKey: 1 };
            const { rerender } = render(content(surface, mode));
            const highlighted = viewerProps().highlightEdit;
            expect(highlighted).toMatchObject({
                inserted_text: "New wording",
                deleted_text: "Old wording",
            });
            expect(screen.queryByText("New wording")).toBeNull();
            for (const name of ["View", "Accept", "Reject", "Close tracked change"])
                expect(screen.queryByRole("button", { name })).toBeNull();
            rerender(content(surface, mode));
            expect(viewerProps().highlightEdit.key).toBe(highlighted.key);
            rerender(content(surface, { ...mode, focusKey: 2 }));
            expect(viewerProps().highlightEdit.key).not.toBe(highlighted.key);
        });
    },
);

it("opens a case citation in the IDE at the cited opinion", () => {
    const document = {
        document_id: "case:1",
        title: "Example v Example",
        type: "case" as const,
        quote: { quote: "The holding", target: { subdocument_id: "opinion" } },
        metadata: [],
        subdocuments: [
            {
                document_id: "opinion",
                title: "Opinion",
                type: "html" as const,
                html: "<p>The holding of this case.</p>",
            },
        ],
    };
    render(
        <ProjectDocumentPanels
            documents={[]}
            activeTabId="case:1"
            onWarningDismiss={vi.fn()}
            tabs={[
                {
                    documentId: "case:1",
                    filename: document.title,
                    sourceDocument: document,
                    annotation: {
                        kind: "citation",
                        citation: {
                            type: "citation_data",
                            kind: "case",
                            ref: 4,
                            cluster_id: 1,
                            document,
                            quote: "The holding",
                        },
                    },
                },
            ]}
        />,
    );
    expect(screen.getByRole("heading", { name: document.title })).toBeVisible();
    expect(screen.queryByLabelText("Citation 4")).toBeNull();
    expect(screen.getByText(/of this case/)).toBeVisible();
    expect(viewer).not.toHaveBeenCalled();
});

describe("presentations", () => {
    it.each(["assistant", "project"] as const)(
        "opens a cited presentation in the PPTX viewer in the %s panel",
        (surface) => {
            const deckCitation = { ...citation, filename: "Board deck.pptx", quote: "Change of control" };
            if (surface === "assistant") {
                render(
                    <DocumentContent
                        document={panelDocumentFromCitation(deckCitation)}
                        mode={{ kind: "citation", citation: deckCitation }}
                    />,
                );
            } else {
                render(
                    <ProjectDocumentPanels
                        documents={[]}
                        activeTabId="doc"
                        onWarningDismiss={vi.fn()}
                        tabs={[
                            {
                                documentId: "doc",
                                filename: "Board deck.pptx",
                                annotation: { kind: "citation", citation: deckCitation },
                            },
                        ]}
                    />,
                );
            }
            expect(screen.getByText("PPTX canvas")).toBeInTheDocument();
            expect(screen.queryByText("PDF canvas")).toBeNull();
            expect(viewerProps()).toMatchObject({
                documentId: "doc",
                quotes: [expect.objectContaining({ quote: "Change of control" })],
            });
        },
    );
});

it("maps spreadsheet citation cells into the IDE viewer", () => {
    const sheetCitation = {
        ...citation,
        filename: "Budget.xlsx",
        quote: "1250",
        sheet: "Summary",
        cell: "B7",
    };
    render(
        <ProjectDocumentPanels
            documents={[]}
            activeTabId="doc"
            onWarningDismiss={vi.fn()}
            tabs={[
                {
                    documentId: "doc",
                    filename: "Budget.xlsx",
                    annotation: { kind: "citation", citation: sheetCitation },
                },
            ]}
        />,
    );
    expect(viewerProps().highlightCells).toEqual([
        { sheet: "Summary", cell: "B7" },
    ]);
});

it.each(["pdf", "spreadsheet", "case"] as const)(
    "does not offer the DOCX toolbar toggle for %s documents",
    (type) => {
        render(
            <DocumentContent
                showToolbarToggle
                document={{
                    document_id: "other",
                    title: "Other document",
                    type,
                    metadata: [],
                }}
                mode={{ kind: "document" }}
            />,
        );
        expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    },
);

function VersionHarness({ surface }: { surface: "assistant" | "project" }) {
    const [document, setDocument] = useState({
        ...panelDocumentFromCitation(citation),
        version_id: "v1",
        version_number: 1,
    });
    const [mode, setMode] = useState<DocumentContentMode>({
        kind: "citation",
        citation,
    });
    const onVersionChange = (version: DocumentVersion) => {
        setDocument((current) => ({
            ...panelDocumentAtVersion(current, version),
            version_id: version.id,
            version_number: version.version_number!,
        }));
        setMode({ kind: "document" });
    };
    if (surface === "assistant")
        return (
            <AssistantSidePanel
                tabs={[{ id: "doc", document, ...mode }]}
                activeTabId="doc"
                onActivateTab={vi.fn()}
                onCloseTab={vi.fn()}
                onCloseAll={vi.fn()}
                onVersionChange={(_id, version) => onVersionChange(version)}
            />
        );
    const tabs = [
        {
            documentId: "doc",
            filename: document.title,
            versionId: document.version_id,
            sourceDocument: document,
            annotation: mode.kind === "document" ? undefined : mode,
        },
    ];
    return (
        <>
            <ProjectDocumentTabs
                tabs={tabs}
                documents={[]}
                activeTabId="doc"
                onActivate={vi.fn()}
                onClose={vi.fn()}
                onReorder={vi.fn()}
            />
            <ProjectDocumentPanels
                tabs={tabs}
                documents={[]}
                activeTabId="doc"
                onWarningDismiss={vi.fn()}
                onVersionChange={(_id, version) => onVersionChange(version)}
            />
        </>
    );
}

it.each(["assistant", "project"] as const)(
    "switches the %s viewer version inside one tab and clears the old annotation",
    async (surface) => {
        loadVersions.mockResolvedValue({
            current_version_id: "v2",
            versions: [
                {
                    id: "v1",
                    version_number: 1,
                    filename: "Agreement.docx",
                    source: "upload",
                    created_at: "2026-09-26",
                },
                {
                    id: "v2",
                    version_number: 2,
                    filename: "Agreement.docx",
                    source: "upload",
                    created_at: "2026-09-26",
                },
            ],
        });
        const user = userEvent.setup();
        render(<VersionHarness surface={surface} />);
        expect(viewerProps().versionId).toBe("v1");
        expect(viewerProps().quotes).toEqual([
            { page: 1, quote: "First clause" },
        ]);
        await user.click(
            await screen.findByRole("button", {
                name: "Choose document version, currently V1",
            }),
        );
        await user.click(
            await screen.findByRole("menuitemradio", { name: /V2/ }),
        );
        expect(viewerProps().versionId).toBe("v2");
        expect(screen.getAllByRole("tab")).toHaveLength(1);
        expect(viewerProps().quotes).toBeUndefined();
    },
);

describe("highlight bubble", () => {
    const document = panelDocumentFromCitation(citation);
    const controls = (overrides: Partial<NonNullable<HighlightControls["edit"]>> = {}) => ({
        onPrevious: vi.fn(),
        onNext: vi.fn(),
        onClose: vi.fn(),
        edit: {
            status: "pending" as const,
            busy: false,
            onAdvance: vi.fn(),
            onResolveStart: vi.fn(),
            onResolved: vi.fn(),
            onError: vi.fn(),
            ...overrides,
        },
    });
    const show = (
        mode: DocumentContentMode,
        actions: HighlightControls | null,
        props: { active?: boolean; canEdit?: boolean } = {},
    ) => <DocumentContent document={document} mode={mode} controls={actions} canEdit {...props} />;
    const bubble = () => screen.queryByLabelText(/^(Citation \d|Tracked change)/);
    const button = (name: string) => (screen.queryByLabelText(name) ?? screen.getByText(name)).closest("button")!;
    const editMode: DocumentContentMode = { kind: "edit", edit };

    it("offers previous, next and close beside a quote, and nothing to accept", () => {
        const { onPrevious, onNext, onClose } = controls();
        render(show({ kind: "citation", citation }, { onPrevious, onNext, onClose }));
        expect(bubble()).toHaveAttribute("aria-label", "Citation 1");
        fireEvent.click(button("Previous citation"));
        fireEvent.click(button("Next citation"));
        fireEvent.click(button("Clear highlight"));
        for (const handler of [onPrevious, onNext, onClose]) expect(handler).toHaveBeenCalledOnce();
        expect(screen.queryByText("Accept")).toBeNull();
    });

    it("is shown only for a highlight, in the open tab, where the host controls it", () => {
        const { rerender } = render(show({ kind: "document" }, controls()));
        expect(bubble()).toBeNull();
        rerender(show(editMode, controls(), { active: false }));
        expect(bubble()).toBeNull();
        rerender(show(editMode, null));
        expect(bubble()).toBeNull();
        rerender(show(editMode, controls()));
        expect(bubble()).toHaveAttribute("aria-label", "Tracked change");
    });

    it.each(["accept", "reject"] as const)("can %s a change, then moves on", async (verb) => {
        resolveEdit.mockResolvedValue({ status: `${verb}ed`, version_id: "v1", download_url: null });
        const actions = controls();
        render(show(editMode, actions));
        fireEvent.click(button(verb === "accept" ? "Accept" : "Reject"));
        await waitFor(() => expect(actions.edit.onAdvance).toHaveBeenCalledOnce());
        expect(resolveEdit).toHaveBeenCalledExactlyOnceWith("doc", "edit", verb);
        expect(actions.edit.onResolveStart).toHaveBeenCalledWith({ editId: "edit", documentId: "doc", verb });
        expect(actions.edit.onResolved).toHaveBeenCalledWith(
            expect.objectContaining({ editId: "edit", status: `${verb}ed` }),
        );
    });

    it("stays on a change that could not be saved", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        resolveEdit.mockRejectedValue(new Error("offline"));
        const actions = controls();
        render(show(editMode, actions));
        fireEvent.click(button("Accept"));
        await waitFor(() => expect(actions.edit.onError).toHaveBeenCalledOnce());
        expect(actions.edit.onAdvance).not.toHaveBeenCalled();
        await waitFor(() => expect(button("Accept")).toBeEnabled());
    });

    it("does not pull the reader back from something they opened meanwhile", async () => {
        let finish = (_: unknown) => {};
        resolveEdit.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
        const actions = controls();
        const { rerender } = render(show(editMode, actions));
        fireEvent.click(button("Accept"));
        const other = controls();
        rerender(show({ kind: "edit", edit: { ...edit, edit_id: "other" } }, other));
        finish({ status: "accepted", version_id: "v1", download_url: null });
        await waitFor(() => expect(actions.edit.onResolved).toHaveBeenCalledOnce());
        expect(actions.edit.onAdvance).not.toHaveBeenCalled();
        expect(other.edit.onAdvance).not.toHaveBeenCalled();
    });

    it("saves what the reader has typed before the server changes the file", async () => {
        resolveEdit.mockResolvedValue({ status: "accepted", version_id: "v1", download_url: null });
        const actions = controls();
        render(show(editMode, actions));
        const order: string[] = [];
        const guard = (saved: boolean) => ({
            hasUnsavedChanges: () => true,
            prepareClose: async () => { order.push("save"); return saved; },
            discard: vi.fn(),
        });
        viewerProps().onCloseGuardReady(guard(false));
        fireEvent.click(button("Accept"));
        await waitFor(() => expect(actions.edit.onError).toHaveBeenCalledOnce());
        expect(resolveEdit).not.toHaveBeenCalled();

        await waitFor(() => expect(button("Accept")).toBeEnabled());
        viewerProps().onCloseGuardReady(guard(true));
        resolveEdit.mockImplementation(async () => {
            order.push("resolve");
            return { status: "accepted", version_id: "v1", download_url: null };
        });
        fireEvent.click(button("Accept"));
        await waitFor(() => expect(actions.edit.onAdvance).toHaveBeenCalledOnce());
        expect(order).toEqual(["save", "save", "resolve"]);
    });

    it.each([
        ["the reader cannot edit", {}, false],
        ["it is being resolved elsewhere", { busy: true }, true],
        ["it is already resolved", { status: "accepted" as const }, true],
    ])("cannot accept or reject when %s", (_, overrides, canEdit) => {
        render(show(editMode, controls(overrides), { canEdit }));
        expect(button("Accept")).toBeDisabled();
        expect(button("Reject")).toBeDisabled();
        expect(button("Next change")).toBeEnabled();
        expect(button("Clear highlight")).toBeEnabled();
    });
});
