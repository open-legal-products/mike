"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { Loader2 } from "lucide-react";
import { useFetchDocxBytes } from "@/app/hooks/useFetchDocxBytes";
import { downloadBlob } from "@/app/lib/downloadDocument";
import { WarningPopup } from "@/app/components/popups/WarningPopup";
import { DocxRenderBoundary } from "./DocxRenderBoundary";
import { viewRoundingClass, type ViewRounding } from "./viewRounding";
import type { CitationQuote } from "../types";
import { documentFileActionLabel, showDocumentFileOr } from "@/app/lib/documentFileActions";
import { DESKTOP } from "@/app/lib/target";

// The editor only ever runs in the browser (it renders bytes fetched there),
// so it stays out of the server bundle and its fonts out of the server output.
const PptxRenderer = dynamic(() => import("./EigenpalPptxRenderer"), { ssr: false });
// Desktop: the presentation is a file in the folder already; it is opened from there.
const RENDER_ERROR = DESKTOP
    ? "This presentation could not be displayed. Open it in PowerPoint to view it."
    : "This presentation could not be displayed. Please download it to view it.";
const OPEN_ERROR = DESKTOP
    ? "This presentation can't be displayed here. Open it in PowerPoint instead."
    : "This presentation can't be displayed here. Download it to open it in PowerPoint.";
const PPTX_TYPE = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

const bufferIds = new WeakMap<ArrayBuffer, number>();
let nextBufferId = 0;

// A refetch that brings new bytes gets a fresh renderer and error boundary.
function bufferId(bytes: ArrayBuffer) {
    let id = bufferIds.get(bytes);
    if (id === undefined) {
        id = ++nextBufferId;
        bufferIds.set(bytes, id);
    }
    return id;
}

function downloadPptx(bytes: ArrayBuffer, filename?: string) {
    const name = filename || "presentation.pptx";
    downloadBlob(new Blob([bytes], { type: PPTX_TYPE }), /\.pptx$/i.test(name) ? name : `${name}.pptx`);
}

interface Props {
    documentId: string;
    versionId?: string | null;
    /** Read the file from this URL instead of the document's stored bytes. */
    displayUrl?: string | null;
    filename?: string;
    refetchKey?: number | string;
    cacheBytes?: boolean;
    /** Cited passages to show; the first one the deck holds is selected. */
    quotes?: CitationQuote[];
    quoteFocusKey?: string | number;
    /** Hands the title row a download of the bytes on screen. */
    onDownloadReady?: (download: (() => Promise<void>) | null) => void;
    rounded?: ViewRounding;
}

/**
 * Read-only PPTX viewer. The deck's own bytes are rendered in the browser by
 * EigenPal's PPTX editor in viewing mode; no PDF rendition is involved.
 */
export function PptxView(props: Props) {
    // A different deck or version must never briefly show the previous one.
    const identity = JSON.stringify([props.documentId, props.versionId, props.displayUrl]);
    return <PptxViewContent key={identity} {...props} />;
}

function PptxViewContent({
    documentId, versionId, displayUrl, filename, refetchKey, cacheBytes = true,
    quotes, quoteFocusKey, onDownloadReady, rounded = true,
}: Props) {
    const quoteTexts = useMemo(() => (quotes ?? []).map((entry) => entry.quote), [quotes]);
    const { bytes, loading, error } = useFetchDocxBytes(documentId, versionId, refetchKey, displayUrl, cacheBytes);
    // Which bytes the renderer has opened, refused or failed on.
    const [readyBytes, setReadyBytes] = useState<ArrayBuffer | null>(null);
    const [failedBytes, setFailedBytes] = useState<ArrayBuffer | null>(null);
    const [refusedBytes, setRefusedBytes] = useState<ArrayBuffer | null>(null);
    const [dismissed, setDismissed] = useState<ArrayBuffer | null>(null);

    const onReady = useCallback(() => setReadyBytes(bytes), [bytes]);
    const onError = useCallback(() => setFailedBytes(bytes), [bytes]);
    const onRefused = useCallback(() => {
        setFailedBytes(bytes);
        setRefusedBytes(bytes);
    }, [bytes]);

    const failed = !!bytes && failedBytes === bytes;
    const download = useCallback(async () => {
        if (bytes) downloadPptx(bytes, filename);
    }, [bytes, filename]);
    // The viewer cannot change the deck, so its bytes are the file. Offered
    // once they arrive, a refused deck included: it never opened, so the
    // stored file is all of it.
    useEffect(() => {
        if (!bytes) return;
        onDownloadReady?.(download);
        return () => onDownloadReady?.(null);
    }, [bytes, download, onDownloadReady]);

    const message = error || (failed ? RENDER_ERROR : null);
    const refused = !error && failed && refusedBytes === bytes;
    const pending = !message && (loading && !bytes || !!bytes && readyBytes !== bytes);
    return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <WarningPopup
                open={refused && dismissed !== bytes}
                title="Couldn't open this presentation"
                message={OPEN_ERROR}
                primaryAction={{
                    // A file shown from a URL has no file in a folder.
                    label: displayUrl ? "Download" : documentFileActionLabel(),
                    onClick: () => {
                        if (!bytes) return;
                        const download = () => downloadPptx(bytes, filename);
                        if (!DESKTOP || displayUrl) download();
                        else void showDocumentFileOr({ documentId, versionId }, download);
                    },
                }}
                onClose={() => setDismissed(bytes)}
            />
            <div
                className={`document-canvas relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${viewRoundingClass(rounded)}`}
                data-document-id={documentId}
                data-version-id={versionId ?? ""}
            >
                {pending && (
                    <div role="status" aria-label="Loading presentation" className="absolute inset-0 z-10 flex items-center justify-center bg-app-surface">
                        <Loader2 aria-hidden="true" className="h-7 w-7 animate-spin text-muted-foreground" />
                    </div>
                )}
                {/* The popup announces a refused deck; this text stays after it is dismissed. */}
                {message && <div role={refused ? undefined : "alert"} className="flex h-full items-center justify-center p-5 text-sm text-destructive">{message}</div>}
                <div className="pptx-view-container min-h-0 flex-1" hidden={!!message}>
                    {bytes && (
                        <DocxRenderBoundary key={bufferId(bytes)} onError={onError}>
                            <PptxRenderer bytes={bytes} quotes={quoteTexts} quoteFocusKey={quoteFocusKey} onReady={onReady} onRefused={onRefused} />
                        </DocxRenderBoundary>
                    )}
                </div>
            </div>
        </div>
    );
}
