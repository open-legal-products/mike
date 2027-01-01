"use client";

import { useEffect, useRef, useState } from "react";
import { AddDocumentsModal } from "@/app/components/modals/AddDocumentsModal";
import { ConfirmPopup } from "@/app/components/popups/ConfirmPopup";
import { WarningPopup } from "@/app/components/popups/WarningPopup";
import {
    deleteDocument,
    getDocument,
    listDocumentVersions,
    renameLibraryDocument,
    renameProjectDocument,
} from "@/app/lib/mikeApi";
import {
    OTHER_VERSIONS_DELETED,
    mayHaveEarlierVersions,
    moveDocumentsToTrashQuestion,
    moveToTrashLabels,
} from "@/app/lib/documentWording";
import { panelDocumentAtVersion } from "@/app/lib/panelDocumentAtVersion";
import { DESKTOP } from "@/app/lib/target";
import { userFacingApiError } from "@/app/lib/userFacingError";
import { cn } from "@/app/lib/utils";
import type { PanelDocument } from "../shared/types";
import { citationControls, editControls } from "../shared/highlightControls";
import { AssistantSidePanel } from "./AssistantSidePanel";
import type { AssistantDocumentPanel } from "./useAssistantDocumentPanel";

/**
 * The document side panel beside the assistant's chats, with the dialogs its
 * tab actions open. Render it once per page, after the chat columns.
 */
export function AssistantDocumentPanelHost({
    panel,
}: {
    panel: AssistantDocumentPanel;
}) {
    const [deleteTarget, setDeleteTarget] = useState<PanelDocument | null>(
        null,
    );
    const [deletingDocument, setDeletingDocument] = useState(false);
    const [openDocumentsModalOpen, setOpenDocumentsModalOpen] = useState(false);
    const [actionError, setActionError] = useState<{
        title: string;
        message: string;
    } | null>(null);
    // Desktop: deleting a document that is a file in the person's folder
    // moves the file to the Trash. Set when Delete is asked for.
    const [deleteTrashes, setDeleteTrashes] = useState(false);
    // And whether Mike keeps other versions of it, which the Trash does not.
    const [deleteLosesVersions, setDeleteLosesVersions] = useState(false);
    const { tabs, setTabs, setActiveTabId, getTargetPane, canWrite } = panel;
    const trashLabels = moveToTrashLabels();
    // Desktop looks the document up before it asks, so the answers can come
    // back out of order. Only the latest request opens the question.
    const deleteRequest = useRef(0);
    useEffect(
        () => () => {
            deleteRequest.current += 1;
        },
        [],
    );

    const requestDelete = (document: PanelDocument) => {
        const asked = ++deleteRequest.current;
        if (!DESKTOP) {
            setDeleteTarget(document);
            return;
        }
        // A tab knows the document's id only, and a template is not a file
        // in the folder, so which question to ask has to be looked up.
        // Every version Mike holds counts, whichever one is in use: an edit
        // that was not finished leaves a later one behind the one in use.
        // Not knowing is taken as having some.
        const heldVersions = listDocumentVersions(document.document_id).then(
            (held) => held.versions.length,
            () => null,
        );
        return Promise.all([getDocument(document.document_id), heldVersions]).then(
            ([file, held]) => {
                if (asked !== deleteRequest.current) return;
                setDeleteTrashes(
                    !!file.project_id ||
                        !file.library_kind ||
                        file.library_kind === "file",
                );
                setDeleteLosesVersions(
                    held === null || held > 1 || mayHaveEarlierVersions(file),
                );
                setDeleteTarget(document);
            },
            (cause) => {
                if (asked !== deleteRequest.current) return;
                setActionError({
                    title: "Delete failed",
                    message: userFacingApiError(
                        cause,
                        "This file could not be deleted. Please try again.",
                    ),
                });
            },
        );
    };

    return (
        <>
            <ConfirmPopup
                open={!!deleteTarget}
                title={
                    deleteTrashes && deleteTarget
                        ? moveDocumentsToTrashQuestion([deleteTarget.title])
                        : "Delete file?"
                }
                message={
                    deleteTrashes
                        ? deleteLosesVersions
                            ? OTHER_VERSIONS_DELETED.document
                            : undefined
                        : `Delete “${deleteTarget?.title ?? "this file"}” and its versions? This cannot be undone.`
                }
                confirmLabel={deleteTrashes ? trashLabels.confirm : "Delete file"}
                confirmLoadingLabel={deleteTrashes ? trashLabels.loading : undefined}
                confirmCompleteLabel={deleteTrashes ? trashLabels.complete : undefined}
                confirmVariant="danger"
                confirmStatus={deletingDocument ? "loading" : "idle"}
                onCancel={() => { if (!deletingDocument) setDeleteTarget(null); }}
                onConfirm={() => {
                    if (!deleteTarget || deletingDocument || !canWrite) return;
                    const target = deleteTarget;
                    setDeletingDocument(true);
                    void (async () => {
                        try {
                            const file = await getDocument(target.document_id);
                            if (file.can_delete !== true) {
                                setActionError({ title: "Delete failed", message: "You do not have permission to delete this file." });
                                return;
                            }
                            await deleteDocument(target.document_id);
                            setTabs((current) => {
                                const remaining = current.filter((tab) => tab.document.document_id !== target.document_id);
                                setActiveTabId((id) => remaining.some((tab) => tab.id === id) ? id : remaining[0]?.id ?? null);
                                return remaining;
                            });
                            setDeleteTarget(null);
                        } catch (cause) {
                            setActionError({ title: "Delete failed", message: userFacingApiError(cause, "This file could not be deleted. Please try again.") });
                        } finally { setDeletingDocument(false); }
                    })();
                }}
            />
            <WarningPopup
                open={!!actionError}
                title={actionError?.title ?? "Chat action failed"}
                message={actionError?.message ?? null}
                onClose={() => setActionError(null)}
            />

            {panel.panelMounted && (
                <div
                    className={cn(
                        // Small screens: an overlay that slides across.
                        // Both slides are `motion-safe`: a `motion-reduce`
                        // override loses to the `md:` transition below.
                        "fixed inset-0 z-40 p-3 motion-safe:transition-transform motion-safe:duration-300",
                        panel.panelVisible
                            ? "translate-x-0"
                            : "translate-x-full",
                        // From md the panel sits in the row beside the chats,
                        // and what slides is the room it takes there: the
                        // column grows from nothing to the panel's width
                        // (0fr to 1fr), carrying the panel in from the edge
                        // while the chats give way at the same pace. Moving
                        // the panel alone left its full width reserved from
                        // the first frame, so the chats jumped.
                        "md:relative md:inset-auto md:z-auto md:grid md:h-full md:shrink-0 md:translate-x-0 md:p-0 md:motion-safe:transition-[grid-template-columns]",
                        panel.panelVisible
                            ? "md:grid-cols-[1fr]"
                            : "md:grid-cols-[0fr]",
                    )}
                >
                    {/* The column: narrower than the panel while it slides,
                        with the panel running past it and off the page. */}
                    <div className="flex h-full w-full justify-center md:block md:w-auto md:min-w-0">
                    <AssistantSidePanel
                        tabs={tabs}
                        canEdit={canWrite}
                        chatCount={Math.max(1, panel.paneCount)}
                        documentActions={(document) => ({
                            addToChatDisabled: !panel.canAddToChat,
                            onAddToChat: async () => {
                                const file = await getDocument(
                                    document.document_id,
                                );
                                getTargetPane(true)?.addDocument(file);
                            },
                            onRename: async (filename) => {
                                const file = await getDocument(
                                    document.document_id,
                                );
                                const updated = file.project_id
                                    ? await renameProjectDocument(
                                          file.project_id,
                                          file.id,
                                          filename,
                                      )
                                    : await renameLibraryDocument(
                                          file.library_kind === "template"
                                              ? "templates"
                                              : "files",
                                          file.id,
                                          filename,
                                      );
                                setTabs((current) =>
                                    current.map((tab) =>
                                        tab.document.document_id === file.id
                                            ? {
                                                  ...tab,
                                                  document: {
                                                      ...tab.document,
                                                      title: updated.filename,
                                                  },
                                              }
                                            : tab,
                                    ),
                                );
                            },
                            onDelete: canWrite ? () => requestDelete(document) : undefined,
                        })}
                        activeTabId={panel.activeTabId}
                        onActivateTab={setActiveTabId}
                        onCloseTab={panel.closeTab}
                        onCloseAll={panel.closeAllTabs}
                        onVersionChange={(tabId, version) => setTabs((current) => current.map((tab) =>
                            tab.id === tabId ? { id: tab.id, kind: "document", document: panelDocumentAtVersion(tab.document, version) } : tab))}
                        onReorderTabs={panel.reorderTabs}
                        isEditorReloading={(documentId) =>
                            panel.reloadingDocIds.has(documentId)
                        }
                        highlightControls={(tab) => {
                            if (tab.kind === "document") return null;
                            // Other citations and edits open through the chat
                            // they belong to, which may have closed since.
                            const pane = tab.paneId
                                ? panel.panes[tab.paneId]
                                : undefined;
                            const close = () =>
                                panel.handleCloseAnnotation(tab.id);
                            if (tab.kind === "citation") {
                                const siblings = (pane && tab.siblings) ?? [];
                                return citationControls({
                                    citation: tab.citation,
                                    siblings,
                                    open: (citation) =>
                                        pane?.openCitation(citation, siblings),
                                    close,
                                });
                            }
                            const siblings = (pane && tab.siblings) ?? [];
                            return editControls({
                                edit: tab.edit,
                                siblings,
                                statuses: panel.resolvedEditStatuses,
                                busy: panel.reloadingEditIds.has(
                                    tab.edit.edit_id,
                                ),
                                open: (target) =>
                                    pane?.openEdit(target, siblings),
                                close,
                                onResolveStart: panel.handleEditResolveStart,
                                onResolved: panel.handleEditResolved,
                                onError: panel.handleEditError,
                            });
                        }}
                        onWarningDismiss={panel.handleWarningDismiss}
                        onScrollChange={panel.handleScrollChange}
                        onOpenDocuments={() => setOpenDocumentsModalOpen(true)}
                    />
                    </div>
                </div>
            )}

            <AddDocumentsModal
                open={openDocumentsModalOpen}
                onClose={() => setOpenDocumentsModalOpen(false)}
                onSelect={(documents) => {
                    setOpenDocumentsModalOpen(false);
                    documents.forEach((document) =>
                        getTargetPane()?.openDocument(document),
                    );
                }}
                breadcrumb={["Assistant", "Open Documents"]}
                uploadStateId="assistant-side-panel"
            />
        </>
    );
}
