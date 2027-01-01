"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
    Check,
    Download,
    Eye,
    Loader2,
    Pencil,
    Plus,
    Trash2,
    Upload,
} from "lucide-react";
import { ConfirmPopup } from "@/app/components/popups/ConfirmPopup";
import { FileTypeIcon } from "@/app/components/shared/FileTypeIcon";
import { DocumentPaneTitle } from "@/app/components/shared/DocumentPaneTitle";
import { PdfView } from "@/app/components/shared/views/PdfView";
import { DocxView } from "@/app/components/shared/views/DocxView";
import { PptxView } from "@/app/components/shared/views/PptxView";
import { SpreadsheetView } from "@/app/components/shared/views/SpreadsheetView";
import { CloseButton, NoticeCardUI, PillButtonUI } from "@mike/ui";
import type { Document } from "@/app/components/shared/types";
import type { DocumentVersion } from "@/app/lib/mikeApi";
import { cn } from "@/app/lib/utils";
import { reportFault,
    UserVisibleError,
    notifyError,
} from "@/app/lib/userFacingError";
import { resolveDocumentViewType } from "@/app/lib/documentViewType";
import { DESKTOP } from "@/app/lib/target";
import {
    ADD_WORD,
    ADD_WORD_LOWER,
    ADDED_WORD,
    ADDED_WORD_LOWER,
    OTHER_VERSIONS_DELETED,
    mayHaveEarlierVersions,
    moveDocumentsToTrashQuestion,
    moveToTrashLabels,
} from "@/app/lib/documentWording";
import { textLayerNotice } from "@/app/lib/textLayerWarning";
import {
    LIQUID_FLOAT_PANEL_SURFACE_CLASS,
    LIQUID_GLASS_FLAT_CLASS,
    LIQUID_GLASS_HOVER_CLASS,
    LIQUID_GLASS_SUBTLE_CLASS,
} from "@/app/components/ui/liquid-surface";
import { formatBytes } from "@/app/components/projects/ProjectPageParts";

const MIN_DOC_COLUMN_WIDTH = 420;
const DEFAULT_DOC_COLUMN_WIDTH = 620;
const MIN_DATA_COLUMN_WIDTH = 280;
const DEFAULT_DATA_COLUMN_WIDTH = 340;
const RESIZER_WIDTH = 0;
const MAX_PANEL_WIDTH = 1180;

interface DocumentSidePanelProps {
    doc: Document | null;
    displayUrl?: string | null;
    readOnly?: boolean;
    versionId?: string | null;
    currentVersionId?: string | null;
    versions: DocumentVersion[];
    versionsLoading: boolean;
    onClose: () => void;
    onLoadVersions: (docId: string) => Promise<void> | void;
    onSelectVersion: (versionId: string, label: string) => void;
    onDownloadDocument: (docId: string) => Promise<void> | void;
    onDownloadVersion: (
        docId: string,
        versionId: string,
        filename: string,
    ) => Promise<void> | void;
    onRenameVersion: (
        docId: string,
        versionId: string,
        filename: string,
    ) => Promise<void> | void;
    onDeleteVersion: (docId: string, versionId: string) => Promise<void> | void;
    onUploadNewVersion: (
        doc: Document,
        file: File,
        filename: string,
    ) => Promise<void>;
    onReplaceVersion: (
        docId: string,
        versionId: string,
        file: File,
        filename: string,
    ) => Promise<void> | void;
    canDelete?: boolean;
    onOwnerOnlyAction?: (action: string) => void;
    onDelete: (doc: Document) => Promise<void> | void;
    /** Read-only panels only: copies the document into the caller's collection. */
    onAdd?: (doc: Document) => void;
    addLabel?: string;
    /**
     * Desktop: the document is a file in one of the person's folders, so
     * Delete moves it to the Trash and asks first by name.
     */
    fileOnDisk?: boolean;
}

export function DocumentSidePanel({
    doc,
    displayUrl,
    readOnly = false,
    versionId,
    currentVersionId,
    versions,
    versionsLoading,
    onClose,
    onLoadVersions,
    onSelectVersion,
    onDownloadDocument,
    onDownloadVersion,
    onRenameVersion,
    onDeleteVersion,
    onUploadNewVersion,
    onReplaceVersion,
    canDelete = true,
    onOwnerOnlyAction,
    onDelete,
    onAdd,
    addLabel = "Add",
    fileOnDisk = false,
}: DocumentSidePanelProps) {
    const trashes = DESKTOP && fileOnDisk;
    const [mounted, setMounted] = useState(false);
    const [uploading, setUploading] = useState(false);
    const [uploadError, setUploadError] = useState<string | null>(null);
    const [editingName, setEditingName] = useState(false);
    const [nameDraft, setNameDraft] = useState("");
    const [savingName, setSavingName] = useState(false);
    const [nameError, setNameError] = useState<string | null>(null);
    const [deletingVersionId, setDeletingVersionId] = useState<string | null>(
        null,
    );
    const [replaceTargetVersion, setReplaceTargetVersion] =
        useState<DocumentVersion | null>(null);
    const [replaceFile, setReplaceFile] = useState<File | null>(null);
    const [replaceConfirmOpen, setReplaceConfirmOpen] = useState(false);
    const [replacingVersionId, setReplacingVersionId] = useState<string | null>(
        null,
    );
    const [deletingDocument, setDeletingDocument] = useState(false);
    const [confirmDeleteDocumentOpen, setConfirmDeleteDocumentOpen] =
        useState(false);
    const [deleteDocumentStatus, setDeleteDocumentStatus] = useState<
        "idle" | "deleting" | "deleted"
    >("idle");
    const [dataColumnWidth, setDataColumnWidth] = useState(
        DEFAULT_DATA_COLUMN_WIDTH,
    );
    const [panelWidth, setPanelWidth] = useState(
        DEFAULT_DOC_COLUMN_WIDTH + RESIZER_WIDTH + DEFAULT_DATA_COLUMN_WIDTH,
    );
    const [isMobile, setIsMobile] = useState(false);
    const [mobilePane, setMobilePane] = useState<"document" | "details">(
        "document",
    );
    const panelRef = useRef<HTMLDivElement>(null);
    // Menus and popups opened from the panel portal outside its DOM, but their
    // events still propagate through the panel's React tree.
    const panelEvents = useRef(new WeakSet<Event>());
    const fileInputRef = useRef<HTMLInputElement>(null);
    const replaceFileInputRef = useRef<HTMLInputElement>(null);
    const dragStartX = useRef(0);
    const dragStartDataWidth = useRef(DEFAULT_DATA_COLUMN_WIDTH);
    const dragStartPanelWidth = useRef(
        DEFAULT_DOC_COLUMN_WIDTH + RESIZER_WIDTH + DEFAULT_DATA_COLUMN_WIDTH,
    );

    useEffect(() => setMounted(true), []);

    useEffect(() => {
        if (!mounted) return;
        function handleWindowResize() {
            setIsMobile(window.innerWidth < 768);
            setPanelWidth((width) => clampPanelWidth(width, dataColumnWidth));
        }
        handleWindowResize();
        window.addEventListener("resize", handleWindowResize);
        return () => window.removeEventListener("resize", handleWindowResize);
    }, [dataColumnWidth, mounted]);

    useEffect(() => {
        if (!doc) return;
        setUploadError(null);
        if (!readOnly) void onLoadVersions(doc.id);
        // The selected document is the fetch identity; callers commonly pass
        // an inline adapter for onLoadVersions.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [doc?.id, readOnly]);

    useEffect(() => {
        setEditingName(false);
        setNameDraft("");
        setNameError(null);
        setReplaceTargetVersion(null);
        setReplaceFile(null);
        setReplaceConfirmOpen(false);
        setMobilePane("document");
    }, [doc?.id, versionId, currentVersionId]);

    useEffect(() => {
        if (!mounted || !doc) return;

        const handleOutsidePointerDown = (event: PointerEvent) => {
            const target = event.target;
            if (
                !(target instanceof Node) ||
                panelRef.current?.contains(target) ||
                panelEvents.current.has(event)
            ) {
                return;
            }

            if (
                event
                    .composedPath()
                    .some(
                        (node) =>
                            node instanceof HTMLElement &&
                            node.hasAttribute("data-document-row"),
                    )
            ) {
                return;
            }

            // A failure notice for this panel (Retry, Contact support) renders
            // outside it; clicking one must not close the panel underneath.
            if (
                target instanceof Element &&
                target.closest('[aria-label="Notifications"]')
            ) {
                return;
            }

            if (replaceConfirmOpen || confirmDeleteDocumentOpen) {
                return;
            }

            onClose();
        };

        document.addEventListener("pointerdown", handleOutsidePointerDown);
        return () =>
            document.removeEventListener(
                "pointerdown",
                handleOutsidePointerDown,
            );
    }, [
        confirmDeleteDocumentOpen,
        doc,
        mounted,
        onClose,
        replaceConfirmOpen,
    ]);

    if (!mounted || !doc) return null;

    const activeDoc = doc;
    const documentId = activeDoc.id;
    const newVersionAccept = ".pdf,.docx,.doc,.xlsx,.xlsm,.xls,.pptx,.ppt";
    // Latest first: by version number, then by upload time.
    const orderedVersions = [...versions].sort(
        (a, b) =>
            (b.version_number ?? -Infinity) -
                (a.version_number ?? -Infinity) ||
            b.created_at.localeCompare(a.created_at),
    );
    const activeVersionCount = versions.filter(
        (version) => version.deleted_at == null,
    ).length;
    const selectedVersion =
        versions.find((version) => version.id === versionId) ??
        versions.find((version) => version.id === currentVersionId) ??
        orderedVersions[0] ??
        null;
    const selectedVersionId = selectedVersion?.id ?? versionId ?? null;
    const selectedFilename = selectedVersion?.filename?.trim() || doc.filename;
    const trashLabels = moveToTrashLabels();
    const selectedFileType =
        selectedVersion != null
            ? fileTypeForVersion(selectedVersion, doc.file_type)
            : doc.file_type;
    const selectedViewType = resolveDocumentViewType({
        filename: selectedFilename,
        fileType: selectedFileType,
    });
    const selectedSizeBytes =
        selectedVersion?.size_bytes === undefined
            ? doc.size_bytes
            : selectedVersion.size_bytes;
    const selectedPageCount =
        selectedVersion?.page_count === undefined
            ? doc.page_count
            : selectedVersion.page_count;
    const selectedTextLayerNotice = textLayerNotice(
        selectedPageCount,
        selectedVersion?.textless_page_count === undefined
            ? doc.textless_page_count
            : selectedVersion.textless_page_count,
    );
    const selectedVersionNumber =
        selectedVersion?.version_number ?? doc.active_version_number ?? null;
    const selectedUploadedAt = selectedVersion?.created_at ?? doc.created_at;
    const selectedExtension = filenameExtension(selectedFilename);
    const replaceFileType = replaceTargetVersion
        ? fileTypeForVersion(replaceTargetVersion, selectedFileType)
        : selectedFileType;
    const replaceVersionAccept =
        replaceFileType === "pdf" ? ".pdf" : ".docx,.doc";
    const ownerLabel =
        doc.owner_display_name?.trim() || doc.owner_email?.trim() || "—";

    async function handleSaveName() {
        if (!selectedVersionId) return;
        const trimmed = nameDraft.trim();
        if (!trimmed) {
            setNameError("Name is required.");
            return;
        }
        if (hasExtensionChange(selectedFilename, trimmed)) {
            notifyError(
                new UserVisibleError(
                    selectedExtension
                        ? `File extensions cannot be changed here. Keep ${selectedExtension} at the end of the name.`
                        : "File extensions cannot be changed here.",
                    { kind: "validation" },
                ),
                { action: "rename this version" },
            );
            return;
        }
        if (trimmed === selectedFilename) {
            setEditingName(false);
            setNameError(null);
            return;
        }

        setSavingName(true);
        setNameError(null);
        try {
            await onRenameVersion(documentId, selectedVersionId, trimmed);
            setEditingName(false);
        } catch (err) {
            setNameError(
                reportFault(err, {
                    action: "rename this version",
                    fallback: "Could not save the new name. Try again.",
                    operation: "documents.edit",
                }).message,
            );
        } finally {
            setSavingName(false);
        }
    }

    async function handleUpload(e: React.ChangeEvent<HTMLInputElement>) {
        const file = e.target.files?.[0] ?? null;
        if (fileInputRef.current) fileInputRef.current.value = "";
        if (!file || !doc) return;
        setUploadError(null);
        setUploading(true);
        try {
            await onUploadNewVersion(doc, file, file.name);
        } catch (err) {
            setUploadError(
                reportFault(err, {
                    action: `${ADD_WORD_LOWER} a new version`,
                    fallback: `The new version could not be ${ADDED_WORD_LOWER}. Try again.`,
                    operation: "documents.upload",
                }).message,
            );
        } finally {
            setUploading(false);
        }
    }

    async function handleDeleteVersion(versionIdToDelete: string) {
        if (!canDelete) {
            onOwnerOnlyAction?.("delete this document version");
            return;
        }
        setDeletingVersionId(versionIdToDelete);
        try {
            await onDeleteVersion(documentId, versionIdToDelete);
        } catch (err) {
            notifyError(err, {
                action: "delete this version",
                operation: "documents.edit",
                onRetry: () => void handleDeleteVersion(versionIdToDelete),
                supportNote: `Document: ${selectedFilename}`,
            });
        } finally {
            setDeletingVersionId(null);
        }
    }

    function requestReplaceVersion(version: DocumentVersion) {
        setUploadError(null);
        setReplaceTargetVersion(version);
        setReplaceFile(null);
        window.setTimeout(() => replaceFileInputRef.current?.click(), 0);
    }

    function handleReplaceFileInputChange(
        e: React.ChangeEvent<HTMLInputElement>,
    ) {
        const file = e.target.files?.[0] ?? null;
        e.target.value = "";
        if (!file || !replaceTargetVersion) return;
        setReplaceFile(file);
        setReplaceConfirmOpen(true);
    }

    async function handleConfirmReplaceVersion() {
        if (!replaceTargetVersion || !replaceFile) return;
        const targetId = replaceTargetVersion.id;
        setReplacingVersionId(targetId);
        setUploadError(null);
        try {
            await onReplaceVersion(
                documentId,
                targetId,
                replaceFile,
                replaceFile.name,
            );
            setReplaceConfirmOpen(false);
            setReplaceTargetVersion(null);
            setReplaceFile(null);
        } catch (err) {
            setUploadError(
                reportFault(err, {
                    action: "replace this version",
                    fallback: "This version could not be replaced. Try again.",
                    operation: "documents.upload",
                }).message,
            );
        } finally {
            setReplacingVersionId(null);
        }
    }

    async function handleDeleteDocument() {
        if (deleteDocumentStatus === "deleting") return;
        setDeleteDocumentStatus("deleting");
        setDeletingDocument(true);
        try {
            await onDelete(activeDoc);
            setDeleteDocumentStatus("deleted");
            window.setTimeout(() => {
                setConfirmDeleteDocumentOpen(false);
                setDeleteDocumentStatus("idle");
                onClose();
            }, 650);
        } catch (err) {
            setDeleteDocumentStatus("idle");
            notifyError(err, {
                action: "delete this document",
                operation: "documents.edit",
                onRetry: requestDeleteDocument,
                supportNote: `Document: ${selectedFilename}`,
            });
        } finally {
            setDeletingDocument(false);
        }
    }

    function requestDeleteDocument() {
        if (!canDelete) {
            onOwnerOnlyAction?.("delete this document");
            return;
        }
        // Desktop: Delete moves the file to the Trash, and always asks first.
        if (trashes || versions.length > 1) {
            setDeleteDocumentStatus("idle");
            setConfirmDeleteDocumentOpen(true);
            return;
        }
        void handleDeleteDocument();
    }

    function handleResizeMouseDown(e: React.MouseEvent<HTMLDivElement>) {
        e.preventDefault();
        dragStartX.current = e.clientX;
        dragStartDataWidth.current = dataColumnWidth;

        const handleMouseMove = (event: MouseEvent) => {
            const panelWidth =
                panelRef.current?.clientWidth ?? window.innerWidth;
            const maxDataWidth = Math.max(
                MIN_DATA_COLUMN_WIDTH,
                panelWidth - MIN_DOC_COLUMN_WIDTH - RESIZER_WIDTH,
            );
            const nextWidth =
                dragStartDataWidth.current +
                (dragStartX.current - event.clientX);
            setDataColumnWidth(
                Math.min(
                    maxDataWidth,
                    Math.max(MIN_DATA_COLUMN_WIDTH, nextWidth),
                ),
            );
        };

        const handleMouseUp = () => {
            document.removeEventListener("mousemove", handleMouseMove);
            document.removeEventListener("mouseup", handleMouseUp);
            document.body.style.cursor = "";
            document.body.style.userSelect = "";
        };

        document.addEventListener("mousemove", handleMouseMove);
        document.addEventListener("mouseup", handleMouseUp);
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
    }

    function handlePanelResizeMouseDown(e: React.MouseEvent<HTMLDivElement>) {
        e.preventDefault();
        dragStartX.current = e.clientX;
        dragStartPanelWidth.current = panelWidth;

        const handleMouseMove = (event: MouseEvent) => {
            const nextWidth =
                dragStartPanelWidth.current +
                (dragStartX.current - event.clientX);
            setPanelWidth(clampPanelWidth(nextWidth, dataColumnWidth));
        };

        const handleMouseUp = () => {
            document.removeEventListener("mousemove", handleMouseMove);
            document.removeEventListener("mouseup", handleMouseUp);
            document.body.style.cursor = "";
            document.body.style.userSelect = "";
        };

        document.addEventListener("mousemove", handleMouseMove);
        document.addEventListener("mouseup", handleMouseUp);
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";
    }

    return createPortal(
        <div
            ref={panelRef}
            onPointerDownCapture={(event) =>
                panelEvents.current.add(event.nativeEvent)
            }
            className={cn(
                "fixed z-[190] flex flex-col",
                LIQUID_FLOAT_PANEL_SURFACE_CLASS,
                "inset-3 md:left-auto overflow-hidden",
            )}
            style={isMobile ? undefined : { width: panelWidth }}
        >
            <div
                onMouseDown={handlePanelResizeMouseDown}
                className="absolute inset-y-0 left-0 z-20 hidden w-1 cursor-col-resize bg-transparent transition-colors hover:bg-blue-600/60 active:bg-blue-600 md:block"
                title="Resize document view"
            />
            <div className="flex shrink-0 justify-end px-3 py-2 md:absolute md:right-3 md:top-3 md:z-20 md:p-0">
                <div className="flex shrink-0 items-center gap-1.5">
                    <div className="flex h-7 items-center rounded-full bg-gray-200/70 p-0.5 md:hidden">
                        <button
                            type="button"
                            onClick={() => setMobilePane("document")}
                            className={cn(
                                "h-6 rounded-full px-2 text-[11px] font-medium transition-colors",
                                mobilePane === "document"
                                    ? `${LIQUID_GLASS_SUBTLE_CLASS} text-gray-900`
                                    : "text-gray-500 hover:text-gray-800",
                            )}
                        >
                            Document
                        </button>
                        <button
                            type="button"
                            onClick={() => setMobilePane("details")}
                            className={cn(
                                "h-6 rounded-full px-2 text-[11px] font-medium transition-colors",
                                mobilePane === "details"
                                    ? `${LIQUID_GLASS_SUBTLE_CLASS} text-gray-900`
                                    : "text-gray-500 hover:text-gray-800",
                            )}
                        >
                            Details
                        </button>
                    </div>
                    <CloseButton onClick={onClose} label="Close panel" />
                </div>
            </div>

            <div
                className="grid min-h-0 flex-1"
                style={{
                    gridTemplateColumns: isMobile
                        ? "minmax(0, 1fr)"
                        : `minmax(${MIN_DOC_COLUMN_WIDTH}px, 1fr) ${RESIZER_WIDTH}px ${dataColumnWidth}px`,
                }}
            >
                <section
                    className={cn(
                        "min-h-0 min-w-0 flex-col md:flex",
                        mobilePane === "document" ? "flex" : "hidden",
                    )}
                >
                    <DocumentPaneTitle
                        filename={selectedFilename}
                        fileType={selectedFileType}
                        versionNumber={selectedVersionNumber}
                    />
                    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                        {selectedViewType === "spreadsheet" ? (
                            <SpreadsheetView
                                rounded="top-right"
                                key={`${selectedVersionId ?? "current"}:${selectedUploadedAt ?? ""}:${selectedSizeBytes ?? ""}`}
                                documentId={doc.id}
                                versionId={selectedVersionId}
                                displayUrl={displayUrl}
                            />
                        ) : selectedViewType === "docx" ? (
                            <DocxView
                                rounded="top-right"
                                // A read-only preview: no EigenPal editing toolbar.
                                toolbarVisible={false}
                                filename={doc.filename}
                                key={`${selectedVersionId ?? "current"}:${selectedUploadedAt ?? ""}:${selectedSizeBytes ?? ""}`}
                                documentId={doc.id}
                                versionId={selectedVersionId}
                                displayUrl={displayUrl}
                            />
                        ) : selectedViewType === "presentation" ? (
                            <PptxView
                                rounded="top-right"
                                filename={selectedFilename}
                                key={`${selectedVersionId ?? "current"}:${selectedUploadedAt ?? ""}:${selectedSizeBytes ?? ""}`}
                                documentId={doc.id}
                                versionId={selectedVersionId}
                                displayUrl={displayUrl}
                            />
                        ) : (
                            <PdfView
                                rounded="top-right"
                                key={`${selectedVersionId ?? "current"}:${selectedUploadedAt ?? ""}:${selectedSizeBytes ?? ""}`}
                                doc={{
                                    document_id: doc.id,
                                    version_id: selectedVersionId,
                                }}
                                displayUrl={displayUrl}
                            />
                        )}
                    </div>
                </section>

                <div
                    onMouseDown={handleResizeMouseDown}
                    className={cn(
                        "relative z-10 hidden w-1.5 -translate-x-1/2 cursor-col-resize transition-colors md:block",
                        "bg-transparent hover:bg-blue-600/60 active:bg-blue-600",
                    )}
                    title="Resize document panel"
                />

                <aside
                    className={cn(
                        "mt-2 mr-3 ml-5 min-h-0 flex-col md:mt-11",
                        mobilePane === "details" ? "flex" : "hidden md:flex",
                    )}
                >
                    <div className="mb-4 shrink-0">
                        <div className="mb-3 text-xs font-medium text-gray-900">
                            Name
                        </div>
                        {editingName ? (
                            <div className="space-y-1.5">
                                <div className="flex min-h-6 items-center gap-2">
                                    <input
                                        value={nameDraft}
                                        onChange={(e) => {
                                            setNameDraft(e.target.value);
                                            setNameError(null);
                                        }}
                                        onKeyDown={(e) => {
                                            if (e.key === "Enter") {
                                                e.preventDefault();
                                                void handleSaveName();
                                            }
                                            if (e.key === "Escape") {
                                                setEditingName(false);
                                                setNameError(null);
                                            }
                                        }}
                                        className="h-6 min-w-0 flex-1 border-0 border-b border-gray-300 bg-transparent px-0 text-xs leading-6 text-gray-900 outline-none transition-colors focus:border-gray-500"
                                        autoFocus
                                    />
                                    <button
                                        type="button"
                                        onClick={() => void handleSaveName()}
                                        disabled={savingName}
                                        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-white/65 hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-40"
                                        title="Save name"
                                    >
                                        {savingName ? (
                                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                        ) : (
                                            <Check className="h-3.5 w-3.5" />
                                        )}
                                    </button>
                                </div>
                                {nameError && (
                                    <div className="text-xs text-red-600">
                                        {nameError}
                                    </div>
                                )}
                            </div>
                        ) : (
                            <div className="flex min-h-6 items-center gap-2">
                                <div className="min-w-0 flex-1 truncate text-xs leading-6 text-gray-800">
                                    {selectedFilename}
                                </div>
                                {selectedVersionId && !readOnly && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setNameDraft(selectedFilename);
                                            setEditingName(true);
                                            setNameError(null);
                                        }}
                                        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-gray-500 transition-colors hover:bg-white/65 hover:text-gray-900"
                                        title="Edit name"
                                    >
                                        <Pencil className="h-3.5 w-3.5" />
                                    </button>
                                )}
                            </div>
                        )}
                    </div>

                    <div className="mb-3 shrink-0 text-xs font-medium text-gray-900">
                        Document Data
                    </div>
                    <div className="shrink-0 rounded-xl py-2">
                        <div className="space-y-1.5">
                            <DataRow
                                label="Type"
                                value={selectedFileType ?? "—"}
                            />
                            <DataRow
                                label="Size"
                                value={
                                    selectedSizeBytes != null
                                        ? formatBytes(selectedSizeBytes)
                                        : "—"
                                }
                            />
                            <DataRow
                                label="Version"
                                value={
                                    selectedVersionNumber != null
                                        ? String(selectedVersionNumber)
                                        : "—"
                                }
                            />
                            <DataRow label={`${ADDED_WORD} by`} value={ownerLabel} />
                            <DataRow
                                label={ADDED_WORD}
                                value={
                                    selectedUploadedAt
                                        ? formatDateTime(selectedUploadedAt)
                                        : "—"
                                }
                            />
                            <DataRow
                                label="Pages"
                                value={
                                    selectedPageCount != null
                                        ? String(selectedPageCount)
                                        : "—"
                                }
                            />
                            {selectedTextLayerNotice && (
                                // Describes the file, so it cannot be closed.
                                <NoticeCardUI
                                    tone="info"
                                    role="note"
                                    title={selectedTextLayerNotice.title}
                                    message={selectedTextLayerNotice.message}
                                />
                            )}
                        </div>
                    </div>

                    {!readOnly && (
                        <>
                            <div className="mb-2 mt-4 shrink-0 text-xs font-medium text-gray-900">
                                Versions
                            </div>
                    <div className="-mx-2 min-h-0 flex-1 overflow-y-auto px-2 py-2">
                            {versionsLoading && versions.length === 0 ? (
                                <div className="space-y-1.5">
                                    {Array.from({
                                        length: versionSkeletonCount(
                                            doc.active_version_number,
                                        ),
                                    }).map((_, index) => (
                                        <VersionUploadSkeleton
                                            key={`version-skeleton-${index}`}
                                        />
                                    ))}
                                </div>
                            ) : orderedVersions.length === 0 ? (
                                <div className="py-2 text-xs text-gray-400">
                                    No version history.
                                </div>
                            ) : (
                                    <div className="space-y-1.5">
                                        {uploading && <VersionUploadSkeleton />}
                                        {orderedVersions.map((version) => {
                                            const title =
                                                versionTitleFor(version);
                                            const filename =
                                                versionFilenameFor(version);
                                            const selected =
                                                selectedVersionId ===
                                                version.id;
                                            const deleted =
                                                version.deleted_at != null;
                                            const versionDeleting =
                                                deletingVersionId ===
                                                version.id;
                                            const versionReplacing =
                                                replacingVersionId ===
                                                version.id;
                                            return (
                                                <div
                                                    key={version.id}
                                                role="button"
                                                tabIndex={0}
                                                onClick={() => {
                                                    if (deleted) return;
                                                    onSelectVersion(
                                                        version.id,
                                                        filename,
                                                    );
                                                }}
                                                    onKeyDown={(event) => {
                                                        if (deleted) return;
                                                        if (
                                                            event.key !==
                                                                "Enter" &&
                                                            event.key !== " "
                                                        )
                                                            return;
                                                    event.preventDefault();
                                                    onSelectVersion(
                                                        version.id,
                                                        filename,
                                                    );
                                                }}
                                                aria-disabled={deleted}
                                                aria-current={
                                                    selected ? "true" : undefined
                                                }
                                                className={cn(
                                                    `group relative flex w-full flex-col overflow-hidden rounded-lg px-3 py-2 ${LIQUID_GLASS_FLAT_CLASS} ${LIQUID_GLASS_HOVER_CLASS} transition-all`,
                                                    deleted
                                                        ? "cursor-not-allowed opacity-55"
                                                        : "cursor-pointer",
                                                )}
                                            >
                                                <div className="flex min-w-0 items-center gap-1.5">
                                                    <FileTypeIcon
                                                        fileType={filename}
                                                        className="h-3 w-3 shrink-0"
                                                    />
                                                    <div
                                                        className={cn(
                                                            "min-w-0 flex-1 truncate text-xs font-medium text-gray-950",
                                                        )}
                                                    >
                                                        {filename}
                                                    </div>
                                                    <span
                                                        className={cn(
                                                            "inline-flex shrink-0 items-center gap-1 text-[11px] font-normal",
                                                            deleted
                                                                ? "text-gray-300"
                                                                : selected
                                                                  ? "text-blue-500"
                                                                  : "text-gray-400",
                                                        )}
                                                    >
                                                        {selected &&
                                                            !deleted && (
                                                                <Eye className="h-3 w-3" />
                                                            )}
                                                        {title}
                                                    </span>
                                                </div>
                                                <div className="flex min-w-0 items-center gap-2">
                                                    <div className="min-w-0 flex-1 truncate text-[11px] text-gray-400">
                                                        {version.created_at
                                                            ? new Date(
                                                                  version.created_at,
                                                              ).toLocaleString()
                                                            : "—"}
                                                    </div>
                                                        <div
                                                            className={cn(
                                                                "flex h-5 shrink-0 items-center gap-0.5 transition-opacity",
                                                                deleted ||
                                                                    selected
                                                                    ? "opacity-100"
                                                                    : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
                                                            )}
                                                    >
                                                        {deleted ? (
                                                            <span className="text-[11px] font-medium text-gray-800">
                                                                Deleted
                                                            </span>
                                                        ) : (
                                                            <>
                                                                <button
                                                                    type="button"
                                                                    onClick={(
                                                                        event,
                                                                    ) => {
                                                                        event.stopPropagation();
                                                                        requestReplaceVersion(
                                                                            version,
                                                                        );
                                                                    }}
                                                                    disabled={
                                                                        replacingVersionId !=
                                                                            null ||
                                                                        deletingVersionId !=
                                                                            null
                                                                    }
                                                                    className="inline-flex h-5 w-5 items-center justify-center rounded-full text-blue-500 transition-colors hover:bg-blue-50 hover:text-blue-600 disabled:cursor-not-allowed disabled:opacity-40"
                                                                    aria-label={`Replace ${title}`}
                                                                    title="Replace version file"
                                                                >
                                                                    {versionReplacing ? (
                                                                        <Loader2 className="h-3 w-3 animate-spin" />
                                                                    ) : (
                                                                        <Upload className="h-3 w-3" />
                                                                    )}
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    onClick={(
                                                                        event,
                                                                    ) => {
                                                                        event.stopPropagation();
                                                                        void onDownloadVersion(
                                                                            doc.id,
                                                                            version.id,
                                                                            filename,
                                                                        );
                                                                    }}
                                                                    className="inline-flex h-5 w-5 items-center justify-center rounded-full text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900"
                                                                    aria-label={`Download ${title}`}
                                                                    title="Download version"
                                                                >
                                                                    <Download className="h-3 w-3" />
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    onClick={(
                                                                        event,
                                                                    ) => {
                                                                        event.stopPropagation();
                                                                        void handleDeleteVersion(
                                                                            version.id,
                                                                        );
                                                                    }}
                                                                    disabled={
                                                                        (canDelete &&
                                                                            activeVersionCount <=
                                                                                1) ||
                                                                        deletingVersionId !=
                                                                            null
                                                                    }
                                                                    className={cn(
                                                                        "inline-flex h-5 w-5 items-center justify-center rounded-full text-red-500 transition-colors hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-40",
                                                                        !canDelete &&
                                                                            "cursor-not-allowed opacity-40 hover:bg-transparent hover:text-red-500",
                                                                    )}
                                                                    aria-label={`Delete ${title}`}
                                                                    title={
                                                                        canDelete
                                                                            ? "Delete version"
                                                                            : `Only the person who ${ADDED_WORD_LOWER} this document can delete its versions`
                                                                    }
                                                                >
                                                                    {versionDeleting ? (
                                                                        <Loader2 className="h-3 w-3 animate-spin" />
                                                                    ) : (
                                                                        <Trash2 className="h-3 w-3" />
                                                                    )}
                                                                </button>
                                                            </>
                                                        )}
                                                    </div>
                                                </div>
                                            </div>
                                        );
                                    })}
                                    </div>
                                )}
                            </div>
                        </>
                    )}

                    {uploadError && (
                        <NoticeCardUI
                            role="alert"
                            className="mx-4 mb-2"
                            title={`New version not ${ADDED_WORD_LOWER}`}
                            message={uploadError}
                            onDismiss={() => setUploadError(null)}
                            dismissLabel="Dismiss warning"
                        />
                    )}

                    <div
                        className={cn(
                            "flex shrink-0 items-center justify-between py-3",
                            "bg-white/25",
                            // No versions list fills the column, so the
                            // actions are pinned to the bottom themselves.
                            readOnly && "mt-auto",
                        )}
                    >
                        {readOnly ? (
                            <>
                                <PillButtonUI
                                    tone="white"
                                    size="normal"
                                    onClick={() =>
                                        void onDownloadDocument(doc.id)
                                    }
                                    className={onAdd ? undefined : "ml-auto"}
                                >
                                    <Download className="h-3.5 w-3.5 shrink-0" />
                                    Download
                                </PillButtonUI>
                                {onAdd && (
                                    <PillButtonUI
                                        tone="blue"
                                        size="normal"
                                        onClick={() => onAdd(doc)}
                                    >
                                        <Plus className="h-3.5 w-3.5 shrink-0" />
                                        {addLabel}
                                    </PillButtonUI>
                                )}
                            </>
                        ) : (
                            <>
                                <input
                                    ref={fileInputRef}
                                    type="file"
                            accept={newVersionAccept}
                            className="hidden"
                            onChange={handleUpload}
                        />
                        <input
                            ref={replaceFileInputRef}
                            type="file"
                            accept={replaceVersionAccept}
                            className="hidden"
                            onChange={handleReplaceFileInputChange}
                        />
                        <PillButtonUI
                            tone="danger"
                            size="normal"
                            onClick={requestDeleteDocument}
                            disabled={deletingDocument}
                            loading={deletingDocument}
                            className={cn(
                                !canDelete &&
                                    "cursor-not-allowed opacity-45 active:scale-100",
                            )}
                            title={
                                canDelete
                                    ? "Delete document"
                                    : `Only the person who ${ADDED_WORD_LOWER} this document can delete it`
                            }
                        >
                            <Trash2 className="h-3.5 w-3.5 shrink-0" />
                            Delete
                        </PillButtonUI>
                                <PillButtonUI
                                    tone="blue"
                                    size="normal"
                                    onClick={() =>
                                        fileInputRef.current?.click()
                                    }
                                    disabled={uploading}
                                    loading={uploading}
                                >
                                    <Upload className="h-3.5 w-3.5 shrink-0" />
                                    {ADD_WORD} new version
                                </PillButtonUI>
                            </>
                        )}
                    </div>
                </aside>
            </div>
            <ConfirmPopup
                open={replaceConfirmOpen}
                title="Replace version?"
                message={`This will wipe ${versionTitleFor(replaceTargetVersion)} and replace it with ${replaceFile?.name ?? "the selected file"}. Save as a new version instead if you want to keep both copies.`}
                confirmLabel="Replace"
                confirmStatus={replacingVersionId != null ? "loading" : "idle"}
                cancelLabel="Cancel"
                onCancel={() => {
                    if (replacingVersionId != null) return;
                    setReplaceConfirmOpen(false);
                    setReplaceTargetVersion(null);
                    setReplaceFile(null);
                }}
                onConfirm={() => void handleConfirmReplaceVersion()}
            />
            <ConfirmPopup
                open={confirmDeleteDocumentOpen}
                title={
                    trashes
                        ? moveDocumentsToTrashQuestion([doc.filename])
                        : "Delete document?"
                }
                message={
                    trashes
                        ? // The history says how many versions there are once
                          // it has loaded. Until then the document's own row
                          // does, and a row that does not say is taken to
                          // have some: the Trash holds only the file.
                          (
                              versions.length > 0
                                  ? versions.length > 1
                                  : mayHaveEarlierVersions(
                                        doc.active_version_number == null &&
                                            doc.latest_version_number == null
                                            ? null
                                            : doc,
                                    )
                          )
                            ? OTHER_VERSIONS_DELETED.document
                            : undefined
                        : `${selectedFilename} has ${versions.length} versions. Deleting this document will delete all of its versions.`
                }
                confirmLabel={trashes ? trashLabels.confirm : "Delete"}
                confirmLoadingLabel={trashes ? trashLabels.loading : undefined}
                confirmCompleteLabel={trashes ? trashLabels.complete : undefined}
                confirmVariant="danger"
                confirmStatus={
                    deleteDocumentStatus === "deleting"
                        ? "loading"
                        : deleteDocumentStatus === "deleted"
                          ? "complete"
                          : "idle"
                }
                cancelLabel="Cancel"
                onCancel={() => {
                    if (deleteDocumentStatus === "deleting") return;
                    setConfirmDeleteDocumentOpen(false);
                    setDeleteDocumentStatus("idle");
                }}
                onConfirm={() => void handleDeleteDocument()}
            />
        </div>,
        document.body,
    );
}

function DataRow({ label, value }: { label: string; value: string }) {
    return (
        <div className="grid grid-cols-[112px_minmax(0,1fr)] gap-2 text-xs">
            <span className="text-gray-600">{label}</span>
            <span className="truncate text-gray-800">{value}</span>
        </div>
    );
}

function VersionUploadSkeleton() {
    return (
        <div className={`rounded-lg px-3 py-2 ${LIQUID_GLASS_FLAT_CLASS}`}>
            <div className="animate-pulse space-y-2">
                <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                        <div className="h-3 w-3 shrink-0 rounded bg-gray-200" />
                        <div className="h-3 w-3/5 rounded-full bg-gray-200" />
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                        <div className="h-3 w-3 rounded bg-gray-200" />
                        <div className="h-[11px] w-12 rounded-full bg-gray-200" />
                    </div>
                </div>
                <div className="h-2.5 w-2/5 rounded-full bg-gray-200" />
            </div>
        </div>
    );
}

function versionSkeletonCount(activeVersionNumber: number | null | undefined) {
    if (
        typeof activeVersionNumber === "number" &&
        Number.isFinite(activeVersionNumber) &&
        activeVersionNumber > 0
    ) {
        return Math.min(activeVersionNumber, 8);
    }
    return 2;
}

function clampPanelWidth(width: number, dataColumnWidth: number) {
    const minWidth = MIN_DOC_COLUMN_WIDTH + RESIZER_WIDTH + dataColumnWidth;
    const maxWidth =
        typeof window === "undefined"
            ? MAX_PANEL_WIDTH
            : Math.min(MAX_PANEL_WIDTH, window.innerWidth - 16);
    return Math.min(maxWidth, Math.max(minWidth, width));
}

function versionTitleFor(version: DocumentVersion | null) {
    if (!version) return "this version";
    if (
        typeof version.version_number === "number" &&
        version.version_number >= 1
    ) {
        return `Version ${version.version_number}`;
    }
    return "Version";
}

function versionFilenameFor(version: DocumentVersion) {
    if (version.filename?.trim()) return version.filename.trim();
    return version.source === "upload" ? "Original" : "—";
}

function fileTypeForVersion(version: DocumentVersion, fallback: string | null) {
    const name = version.filename?.trim().toLowerCase() ?? "";
    if (name.endsWith(".pdf")) return "pdf";
    if (name.endsWith(".docx")) return "docx";
    // Not "docx": a legacy .doc is shown as its PDF rendition.
    if (name.endsWith(".doc")) return "doc";
    return fallback;
}

function filenameExtension(filename: string) {
    const trimmed = filename.trim();
    const dotIndex = trimmed.lastIndexOf(".");
    if (dotIndex <= 0 || dotIndex === trimmed.length - 1) return null;
    return trimmed.slice(dotIndex);
}

function hasExtensionChange(previous: string, next: string) {
    const previousExtension = filenameExtension(previous);
    if (previousExtension == null) return false;
    return (
        filenameExtension(next)?.toLowerCase() !==
        previousExtension.toLowerCase()
    );
}

function formatDateTime(iso: string) {
    return new Date(iso).toLocaleString(undefined, {
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
    });
}
