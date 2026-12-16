"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PdfView } from "./views/PdfView";
import { DocxView } from "./views/DocxView";
import type { DocxCloseGuard, DocxSaveState } from "./views/DocxRenderer.types";
import { SpreadsheetView } from "./views/SpreadsheetView";
import { PptxView } from "./views/PptxView";
import { expandDocumentQuoteEntry } from "./types";
import { documentCapabilities } from "./documentCapabilities";
import type { Citation, EditAnnotation, PanelDocument } from "./types";
import { quoteVerificationState } from "../assistant/message/citationVerification";
import { CaseView } from "../assistant/CaseView";
import { useResolvedPanelDocument } from "../assistant/useResolvedPanelDocument";
import type { DocumentVersion } from "@/app/lib/mikeApi";
import { DocumentTitleRow } from "./DocumentTitleRow";
import { HighlightBubble } from "./HighlightBubble";
import type { HighlightControls } from "./highlightControls";
import { resolveEdit } from "../assistant/editResolution";
import { resolveDocumentViewType } from "@/app/lib/documentViewType";

/**
 * What the viewer highlights in the document:
 *   - "document":  nothing.
 *   - "citation":  the cited quote.
 *   - "edit":      the tracked change.
 * The chat shows the citation or edit itself; the panel shows its place in the
 * document, with a bubble above it. A new `focusKey` scrolls back to a highlight already shown.
 */
export type DocumentContentMode =
    | { kind: "document" }
    | { kind: "citation"; citation: Citation; focusKey?: number }
    | { kind: "edit"; edit: EditAnnotation; focusKey?: number };

export interface DocumentContentProps {
    document: PanelDocument;
    mode: DocumentContentMode;
    /** What the bubble above the highlight does; without it, none is shown. */
    controls?: HighlightControls | null;
    isReloading?: boolean;
    /** Assistant default: start with editing locked and the DOCX toolbar hidden. */
    showToolbarToggle?: boolean;
    /**
     * Whether the viewer may edit the document. Fails closed: without it a
     * DOCX stays read-only and offers no Edit toggle, so a reader never types
     * into a file whose every autosave the server would refuse.
     */
    canEdit?: boolean;
    active?: boolean;
    warning?: string | null;
    onWarningDismiss?: () => void;
    initialScrollTop?: number | null;
    onScrollChange?: (scrollTop: number) => void;
    /** Host controls file freshness and whether bytes outlive an open tab. */
    refetchKey?: number | string;
    cacheBytes?: boolean;
    onVersionChange?: (version: DocumentVersion) => void;
    onCloseGuardReady?: (guard: DocxCloseGuard | null) => void;
    onDownloadReady?: (download: (() => Promise<void>) | null) => void;
}

/** Shared viewer content; hosts own tab state, sizing and annotation lifecycle. */
export function DocumentContent({
    document,
    mode,
    controls = null,
    isReloading = false,
    showToolbarToggle = false,
    canEdit = false,
    active = true,
    warning,
    onWarningDismiss,
    initialScrollTop,
    onScrollChange,
    onDownloadReady,
    onCloseGuardReady,
    refetchKey,
    cacheBytes = true,
    onVersionChange,
}: DocumentContentProps) {
    const [toolbarVisible, setToolbarVisible] = useState(!showToolbarToggle);
    const [saveState, setSaveState] = useState<DocxSaveState | null>(null);
    const onSaveStateChange = useCallback(
        (_documentId: string, state: DocxSaveState | null) =>
            setSaveState(state),
        [],
    );
    const localDownload = useRef<(() => Promise<void>) | null>(null);
    const handleDownloadReady = useCallback(
        (download: (() => Promise<void>) | null) => {
            localDownload.current = download;
            onDownloadReady?.(download);
        },
        [onDownloadReady],
    );
    const canvasRef = useRef<HTMLDivElement>(null);
    const closeGuard = useRef<DocxCloseGuard | null>(null);
    const handleCloseGuardReady = useCallback(
        (guard: DocxCloseGuard | null) => {
            closeGuard.current = guard;
            onCloseGuardReady?.(guard);
        },
        [onCloseGuardReady],
    );
    const {
        document: resolvedDocument,
        isLoading: isDocumentLoading,
        error: documentError,
        retry: retryDocument,
    } = useResolvedPanelDocument(document);

    const documentId = resolvedDocument.document_id;
    const versionId = resolvedDocument.version_id ?? null;
    // A provider-backed source renders as text in CaseView; the file viewers,
    // their quote and edit highlighting are for uploads.
    const isExternalSource = documentCapabilities(resolvedDocument).external;
    const viewType = resolveDocumentViewType({
        filename: resolvedDocument.title,
        fileType: resolvedDocument.type,
    });
    const citedQuote =
        mode.kind === "citation" ? resolvedDocument.quote : undefined;
    // An unverified quote has nothing to highlight in the document.
    const activeDocumentQuote =
        citedQuote && quoteVerificationState(citedQuote) !== "unverified"
            ? citedQuote
            : undefined;

    const { activeViewerQuotes, activeHighlightCells } = useMemo(() => {
        if (mode.kind !== "citation" || isExternalSource) {
            return {
                activeViewerQuotes: undefined,
                activeHighlightCells: undefined,
            };
        }
        if (!activeDocumentQuote) {
            return {
                activeViewerQuotes: [],
                activeHighlightCells: [],
            };
        }

        return {
            activeViewerQuotes: expandDocumentQuoteEntry({
                page: activeDocumentQuote.target.page,
                quote: activeDocumentQuote.quote,
            }),
            activeHighlightCells:
                activeDocumentQuote.target.cell ||
                activeDocumentQuote.target.sheet
                    ? [
                          {
                              sheet: activeDocumentQuote.target.sheet,
                              cell: activeDocumentQuote.target.cell,
                          },
                      ]
                    : [],
        };
    }, [activeDocumentQuote, isExternalSource, mode.kind]);

    const highlightEdit = useMemo(() => {
        if (mode.kind !== "edit") return null;
        return {
            key: `${mode.edit.edit_id}:${mode.focusKey ?? 0}`,
            inserted_text: mode.edit.inserted_text,
            deleted_text: mode.edit.deleted_text,
            ins_w_id: mode.edit.ins_w_id ?? null,
            del_w_id: mode.edit.del_w_id ?? null,
            w_ids: mode.edit.w_ids ?? null,
        };
    }, [mode]);
    const quoteFocusKey =
        mode.kind === "citation" ? mode.focusKey : undefined;

    const [resolving, setResolving] = useState<"accept" | "reject" | null>(
        null,
    );
    const latest = useRef({ mode, controls, active });
    useEffect(() => {
        latest.current = { mode, controls, active };
    });
    async function handleResolve(verb: "accept" | "reject") {
        if (mode.kind !== "edit" || !controls?.edit || resolving) return;
        const { edit } = mode;
        setResolving(verb);
        try {
            // The server changes the stored file, so what the reader has
            // typed here has to be in it first.
            const guard = closeGuard.current;
            if (
                guard?.hasUnsavedChanges() &&
                !(await guard.prepareClose().catch(() => false))
            ) {
                controls.edit.onError?.({
                    editId: edit.edit_id,
                    documentId: edit.document_id,
                    versionId: edit.version_id ?? null,
                    message:
                        "Your changes could not be saved, so this edit was left as it is.",
                });
                return;
            }
            if (!(await resolveEdit(edit, verb, controls.edit))) return;
            // Unless the reader has opened something else meanwhile.
            const now = latest.current;
            if (
                now.active &&
                now.mode.kind === "edit" &&
                now.mode.edit.edit_id === edit.edit_id
            )
                now.controls?.edit?.onAdvance();
        } finally {
            setResolving(null);
        }
    }

    return (
        <div className="flex h-full min-h-0 flex-col">
            <DocumentTitleRow
                document={resolvedDocument}
                isReloading={isReloading}
                saveState={saveState}
                onVersionChange={onVersionChange}
                onDownload={() => localDownload.current?.()}
                toolbarVisible={toolbarVisible}
                onToggleToolbar={
                    !isExternalSource && viewType === "docx" && canEdit
                        ? () => setToolbarVisible((visible) => !visible)
                        : undefined
                }
            />
            <div
                ref={canvasRef}
                className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
            >
                {isExternalSource ? (
                    <CaseView
                        document={resolvedDocument}
                        activeQuote={active ? activeDocumentQuote : undefined}
                        quoteFocusKey={quoteFocusKey}
                        isLoading={isDocumentLoading}
                        error={documentError}
                        onRetry={retryDocument}
                    />
                ) : viewType === "docx" ? (
                    <DocxView
                        onDownloadReady={handleDownloadReady}
                        onSaveStateChange={onSaveStateChange}
                        cacheBytes={cacheBytes}
                        refetchKey={refetchKey}
                        onCloseGuardReady={handleCloseGuardReady}
                        defaultMode="edit"
                        canEdit={canEdit}
                        // Read-only while hidden; a permission that resolves
                        // after mount can still enable editing.
                        toolbarVisible={canEdit && toolbarVisible}
                        filename={resolvedDocument.title}
                        documentId={documentId}
                        versionId={versionId ?? undefined}
                        rounded={false}
                        quotes={active ? activeViewerQuotes : undefined}
                        quoteFocusKey={quoteFocusKey}
                        highlightEdit={active ? highlightEdit : null}
                        warning={warning ?? null}
                        onWarningDismiss={onWarningDismiss}
                        initialScrollTop={initialScrollTop ?? null}
                        onScrollChange={onScrollChange}
                    />
                ) : viewType === "presentation" ? (
                    <PptxView
                        onDownloadReady={handleDownloadReady}
                        cacheBytes={cacheBytes}
                        refetchKey={refetchKey}
                        filename={resolvedDocument.title}
                        documentId={documentId}
                        versionId={versionId}
                        rounded={false}
                        quotes={active ? activeViewerQuotes : undefined}
                        quoteFocusKey={quoteFocusKey}
                    />
                ) : viewType === "spreadsheet" ? (
                    <SpreadsheetView
                        active={active}
                        documentId={documentId}
                        versionId={versionId}
                        rounded={false}
                        refetchKey={refetchKey}
                        highlightCells={
                            active ? activeHighlightCells : undefined
                        }
                    />
                ) : (
                    <PdfView
                        refetchKey={refetchKey}
                        doc={{
                            document_id: documentId,
                            version_id: versionId,
                        }}
                        rounded={false}
                        quotes={active ? activeViewerQuotes : undefined}
                        quoteFocusKey={quoteFocusKey}
                    />
                )}
                {active && controls && mode.kind === "citation" && (
                    <HighlightBubble
                        hostRef={canvasRef}
                        highlightKey={`citation:${mode.citation.ref}:${mode.focusKey ?? 0}:${documentId}:${versionId}`}
                        // A deck's quote is shown as the editor's own
                        // selection, which carries no mark to sit above.
                        hasMark={!!activeDocumentQuote && viewType !== "presentation"}
                        label={`Citation ${mode.citation.ref}`}
                        onPrevious={controls.onPrevious}
                        onNext={controls.onNext}
                        onClose={controls.onClose}
                    />
                )}
                {active &&
                    controls?.edit &&
                    mode.kind === "edit" &&
                    !isExternalSource && (
                        <HighlightBubble
                            hostRef={canvasRef}
                            highlightKey={`${highlightEdit?.key}:${versionId}`}
                            edit={mode.edit}
                            label="Tracked change"
                            onPrevious={controls.onPrevious}
                            onNext={controls.onNext}
                            onClose={controls.onClose}
                            onResolve={(verb) => void handleResolve(verb)}
                            resolving={resolving}
                            resolveDisabled={
                                !canEdit ||
                                controls.edit.busy ||
                                controls.edit.status !== "pending"
                            }
                        />
                    )}
            </div>
        </div>
    );
}
