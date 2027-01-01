"use client";

import { useEffect, useState } from "react";
import { Download, ExternalLink, FolderOpen, SquarePen } from "lucide-react";
import { downloadDocumentFile } from "@/app/lib/downloadDocument";
import { userFacingApiError } from "@/app/lib/userFacingError";
import { showDocumentFileIfCurrent } from "@/app/lib/documentFileActions";
import { useLatestRef } from "@/app/hooks/useLatestRef";
import { showInFileManagerLabel } from "@/app/lib/desktopFiles";
import { DESKTOP } from "@/app/lib/target";
import { TextButtonUI, textButtonUIClassName } from "@mike/ui";
import { WarningPopup } from "../popups/WarningPopup";
import { FileTypeIcon } from "./FileTypeIcon";
import { DocumentVersionPicker } from "./DocumentVersionPicker";
import type { DocumentVersion } from "@/app/lib/mikeApi";
import { VersionChip } from "./VersionChip";
import type { PanelDocument } from "./types";
import { documentCapabilities } from "./documentCapabilities";
import { LegalSourceIcon } from "./LegalSourceIcon";
import type { DocxSaveState } from "./views/DocxRenderer.types";
import { DocxSaveErrorPopup } from "./views/DocxSaveErrorPopup";

function isSafeSourceUrl(value: string): boolean {
    try {
        const url = new URL(value);
        return url.protocol === "https:" && !url.username && !url.password;
    } catch {
        return false;
    }
}

export function DocumentTitleRow({
    document,
    isReloading,
    onDownload,
    saveState,
    onVersionChange,
    toolbarVisible,
    onToggleToolbar,
}: {
    document: PanelDocument;
    isReloading: boolean;
    /** Export live editor bytes when available; undefined falls back to the server version. */
    onDownload?: () => Promise<void> | undefined;
    saveState?: DocxSaveState | null;
    onVersionChange?: (version: DocumentVersion) => void;
    toolbarVisible?: boolean;
    onToggleToolbar?: () => void;
}) {
    const { external, legalIcon } = documentCapabilities(document);
    // Versions and the file download belong to uploads only.
    const isFile =
        !external &&
        (document.type === "docx" ||
            document.type === "pdf" ||
            document.type === "spreadsheet");
    // A provider's links are shown only when credential-free HTTPS.
    const actions = (document.actions ?? []).filter(
        (action) => !external || isSafeSourceUrl(action.url),
    );
    const versionNumber = document.version_number;

    return (
        <div className="shrink-0 px-3 py-2">
            {/* Centred against the actions: they are taller than the title,
                so top-aligning left the title floating above them. */}
            <div className="flex items-center gap-3">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="shrink-0">
                        {legalIcon ? (
                            <LegalSourceIcon kind={legalIcon} />
                        ) : (
                            <FileTypeIcon
                                fileType={document.title}
                                className="h-3.5 w-3.5"
                            />
                        )}
                    </span>
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                        <h2
                            className="min-w-0 break-words text-xs font-normal text-foreground"
                            title={document.title}
                        >
                            {document.title}
                        </h2>
                        {isFile && onVersionChange ? (
                            <DocumentVersionPicker
                                key={document.document_id}
                                documentId={document.document_id}
                                versionId={document.version_id}
                                versionNumber={versionNumber}
                                onSelect={onVersionChange}
                                disabled={
                                    isReloading ||
                                    !!saveState?.dirty ||
                                    saveState?.status === "saving"
                                }
                            />
                        ) : (
                            <VersionChip n={versionNumber} />
                        )}
                    </div>
                </div>
                <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-2">
                    {document.type === "docx" && saveState?.ready && (
                        <DocxSaveStatus state={saveState} />
                    )}
                    {document.type === "docx" && (
                        <DocxSaveErrorPopup error={saveState?.error ?? null} />
                    )}
                    {onToggleToolbar && (
                        <TextButtonUI
                            size="icon-xs"
                            aria-label="Edit"
                            aria-expanded={toolbarVisible}
                            aria-pressed={toolbarVisible}
                            className={toolbarVisible ? "text-foreground" : undefined}
                            title={
                                toolbarVisible
                                    ? "Stop editing"
                                    : "Enable editing"
                            }
                            onClick={onToggleToolbar}
                        >
                            <SquarePen aria-hidden="true" className="h-3.5 w-3.5" />
                        </TextButtonUI>
                    )}
                    {isFile && (
                        <DownloadButton
                            documentId={document.document_id}
                            versionId={document.version_id ?? null}
                            filename={document.title}
                            isReloading={isReloading}
                            onDownload={onDownload}
                            // Edits that are not saved yet, or could not
                            // be, are only in the editor, so those are still
                            // downloaded: the file in the folder does not
                            // hold them.
                            showsFile={
                                DESKTOP &&
                                !saveState?.error &&
                                !saveState?.dirty &&
                                saveState?.status !== "pending" &&
                                saveState?.status !== "saving"
                            }
                        />
                    )}
                    {actions.map((action, index) =>
                        action.type === "download" ? (
                            <UrlDownloadButton
                                key={`${action.type}:${action.url}:${index}`}
                                href={action.url}
                            />
                        ) : (
                            <ExternalSourceLinkButton
                                key={`${action.type}:${action.url}:${index}`}
                                href={action.url}
                            />
                        ),
                    )}
                </div>
            </div>
            {document.metadata.length > 0 && (
                <div className="mt-1 flex w-full flex-wrap items-center gap-x-3 gap-y-1 font-serif text-sm text-gray-600">
                    {document.metadata.map((item, index) => (
                        <span key={`${item.label}:${item.value}:${index}`}>
                            {item.label}: {formatMetadataValue(item)}
                        </span>
                    ))}
                </div>
            )}
        </div>
    );
}

/** How long "Saved" confirms a completed autosave before clearing. */
const SAVED_VISIBLE_MS = 1000;

/**
 * Autosave status: "Saving…" while edits are pending or uploading, then
 * "Saved" briefly, then nothing. Each save produces a new state object, so a
 * later save shows "Saved" again. The live region stays mounted while empty
 * so status changes are still announced.
 */
function DocxSaveStatus({ state }: { state: DocxSaveState }) {
    const [expired, setExpired] = useState<DocxSaveState | null>(null);
    const saved = !state.error && !state.dirty && state.status === "saved";
    useEffect(() => {
        if (!saved) return;
        const timer = setTimeout(() => setExpired(state), SAVED_VISIBLE_MS);
        return () => clearTimeout(timer);
    }, [saved, state]);
    const label = state.error
        ? "Not saved"
        : state.dirty || state.status === "saving"
          ? "Saving…"
          : saved && expired !== state
            ? "Saved"
            : null;
    return (
        <span
            role="status"
            aria-live="polite"
            className={label ? "mr-2 text-xs text-muted-foreground" : "sr-only"}
        >
            {label}
        </span>
    );
}

// ---------------------------------------------------------------------------
// Source actions
// ---------------------------------------------------------------------------

function formatMetadataValue(item: PanelDocument["metadata"][number]): string {
    if (item.format !== "date") return item.value;
    const value = item.value;
    const date = /^\d{4}-\d{2}-\d{2}$/.test(value)
        ? new Date(`${value}T00:00:00Z`)
        : new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return new Intl.DateTimeFormat("en-US", {
        month: "long",
        day: "numeric",
        year: "numeric",
        timeZone: "UTC",
    }).format(date);
}

function UrlDownloadButton({
    href,
}: {
    href: string;
}) {
    return (
        <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            download
            aria-label="Download"
            title="Download"
            className={textButtonUIClassName({
                size: "icon-xs",
            })}
        >
            <Download aria-hidden="true" className="h-3.5 w-3.5" />
        </a>
    );
}

/** Icon-only, like the download action: the name is fixed, not per source. */
function ExternalSourceLinkButton({ href }: { href: string }) {
    return (
        <a
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Open link"
            title="Open link"
            className={textButtonUIClassName({
                size: "icon-xs",
            })}
        >
            <ExternalLink aria-hidden="true" className="h-3.5 w-3.5" />
        </a>
    );
}

function DownloadButton({
    documentId,
    versionId,
    filename,
    isReloading,
    onDownload,
    showsFile,
}: {
    documentId: string;
    versionId: string | null;
    filename: string;
    isReloading?: boolean;
    onDownload?: () => Promise<void> | undefined;
    /** Desktop: show the document's file in the folder instead of downloading it. */
    showsFile: boolean;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const onScreen = useLatestRef({ documentId, versionId });

    const handleClick = async () => {
        if (busy || isReloading) return;
        setBusy(true);
        setError(null);
        try {
            // Desktop: the document is a file in the folder already, so it
            // is shown there. An earlier version is not that file, and is
            // downloaded as before.
            if (showsFile && (await showDocumentFileIfCurrent(documentId, versionId)))
                return;
            // What the editor holds is what is on screen now. If another
            // version was opened while the file was being looked for, that
            // is no longer what was asked for, which is then fetched.
            const stillOnScreen =
                onScreen.current.documentId === documentId &&
                onScreen.current.versionId === versionId;
            const localDownload = stillOnScreen ? onDownload?.() : undefined;
            if (localDownload) {
                await localDownload;
                return;
            }
            await downloadDocumentFile(documentId, versionId, filename);
        } catch (cause) {
            setError(
                userFacingApiError(
                    cause,
                    "This file could not be downloaded. Please try again.",
                ),
            );
        } finally {
            setBusy(false);
        }
    };

    const spinning = busy || isReloading;
    return (
        <>
            <WarningPopup
                open={!!error}
                title="Download failed"
                message={error}
                onClose={() => setError(null)}
            />
            <TextButtonUI
                size="icon-xs"
                aria-label={showsFile ? showInFileManagerLabel() : "Download"}
                title={showsFile ? showInFileManagerLabel() : "Download"}
                onClick={handleClick}
                loading={!!spinning}
            >
                {showsFile ? (
                    <FolderOpen aria-hidden="true" className="h-3.5 w-3.5" />
                ) : (
                    <Download aria-hidden="true" className="h-3.5 w-3.5" />
                )}
            </TextButtonUI>
        </>
    );
}
