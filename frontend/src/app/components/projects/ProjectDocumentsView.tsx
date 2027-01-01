"use client";

import { SelectionActionsMenu } from "@/app/components/shared/SelectionActionsMenu";
import {
    type Dispatch,
    type SetStateAction,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";
import {
    createProjectFolder,
    deleteProjectFolder,
    getProject,
    moveDocumentToFolder,
    moveSubfolderToFolder,
    renameProjectDocument,
    renameProjectFolder,
    resolveProjectFolderPath,
    uploadProjectDocument,
    uploadProjectDocuments,
} from "@/app/lib/mikeApi";
import type { Document } from "@/app/components/shared/types";
import { AddDocumentsModal } from "@/app/components/modals/AddDocumentsModal";
import {
    DocTable,
    type DocTableFolderBreadcrumb,
    type DocTableSelectionActions,
    type DocTableFolder,
} from "@/app/components/documents/DocTable";
import { TabPillButtonUI } from "@mike/ui";
import { useLocalFileChanges } from "@/app/hooks/useLocalFileChanges";
import { ProjectSectionToolbar, useProjectWorkspace } from "./ProjectWorkspace";

interface Props {
    projectId: string;
    folderId?: string | null;
}

const PROJECT_DIRECTORY_PAGE_SIZE = 40;
/** How long after each failed reload of a change on disk the next is tried. */
const CHANGE_RELOAD_AGAIN_AFTER_MS = [1_000, 3_000, 9_000];

export function ProjectDocumentsView({ projectId, folderId = null }: Props) {
    const router = useRouter();
    const workspace = useProjectWorkspace();
    const {
        project,
        setProject,
        folders,
        setFolders,
        projectLoading,
        prefetchProjectSections,
        search,
        setOwnerOnlyAction,
        setDocumentFolderBreadcrumbs,
        setDocumentUploadHeaderAction,
        accessRole,
        canDo,
    } = workspace;
    // Null while the project row is in flight. The folder controls keep their
    // place in the toolbar during that window — removing them would reflow the
    // header on every navigation — but they are disabled, because until the
    // role arrives nobody knows whether this caller may organize anything.
    const roleKnown = accessRole !== null;
    const [createFolderAction, setCreateFolderAction] = useState<
        (() => void) | null
    >(null);
    const [folderBackAction, setFolderBackAction] = useState<
        (() => void) | null
    >(null);
    const [selectionActions, setSelectionActions] =
        useState<DocTableSelectionActions | null>(null);
    const [actionsOpen, setActionsOpen] = useState(false);
    const [directoryPagination, setDirectoryPagination] = useState<{
        projectId: string;
        limits: Record<string, number>;
    }>(() => ({
        projectId,
        limits: { root: PROJECT_DIRECTORY_PAGE_SIZE },
    }));

    useEffect(() => {
        if (!projectLoading) prefetchProjectSections();
    }, [projectLoading, prefetchProjectSections]);


    const documentLimitByLevel = useMemo(() => {
        const current =
            directoryPagination.projectId === projectId
                ? directoryPagination.limits
                : { root: PROJECT_DIRECTORY_PAGE_SIZE };
        return folderId && current[folderId] == null
            ? { ...current, [folderId]: PROJECT_DIRECTORY_PAGE_SIZE }
            : current;
    }, [directoryPagination, folderId, projectId]);
    const documents = useMemo(
        () => project?.documents ?? [],
        [project?.documents],
    );
    const documentsHasMoreByLevel = useMemo(() => {
        const counts: Record<string, number> = {};
        documents.forEach((document) => {
            const key = document.folder_id ?? "root";
            counts[key] = (counts[key] ?? 0) + 1;
        });
        return Object.fromEntries(
            Object.entries(documentLimitByLevel).map(([key, limit]) => [
                key,
                (counts[key] ?? 0) > limit,
            ]),
        );
    }, [documentLimitByLevel, documents]);

    const handleExpandFolder = useCallback(
        (nextFolderId: string) => {
            setDirectoryPagination((current) => {
                const limits =
                    current.projectId === projectId
                        ? current.limits
                        : { root: PROJECT_DIRECTORY_PAGE_SIZE };
                if (limits[nextFolderId] != null) {
                    return current.projectId === projectId
                        ? current
                        : { projectId, limits };
                }
                return {
                    projectId,
                    limits: {
                        ...limits,
                        [nextFolderId]: PROJECT_DIRECTORY_PAGE_SIZE,
                    },
                };
            });
        },
        [projectId],
    );

    const handleLoadMoreDocuments = useCallback(
        (parentId: string | null) => {
            const key = parentId ?? "root";
            setDirectoryPagination((current) => {
                const limits =
                    current.projectId === projectId
                        ? current.limits
                        : { root: PROJECT_DIRECTORY_PAGE_SIZE };
                return {
                    projectId,
                    limits: {
                        ...limits,
                        [key]:
                            (limits[key] ?? PROJECT_DIRECTORY_PAGE_SIZE) +
                            PROJECT_DIRECTORY_PAGE_SIZE,
                    },
                };
            });
        },
        [projectId],
    );
    const setDocuments = useCallback(
        (update: SetStateAction<Document[]>) => {
            setProject((prev) => {
                if (!prev) return prev;
                const nextDocuments =
                    typeof update === "function"
                        ? update(prev.documents ?? [])
                        : update;
                return { ...prev, documents: nextDocuments };
            });
        },
        [setProject],
    );

    // The provider these setters write to outlives this project's page, and
    // two reloads can be under way at once. Only the latest answer for the
    // project on screen is written: an older one, or one for a project that
    // has been left, is dropped.
    const refreshAsked = useRef(0);
    const refreshWaiting = useRef(false);
    const changeReload = useRef(0);
    const changeReloadTimer = useRef<ReturnType<typeof setTimeout> | null>(
        null,
    );
    useEffect(
        () => () => {
            refreshAsked.current += 1;
            refreshWaiting.current = false;
            changeReload.current += 1;
            if (changeReloadTimer.current !== null)
                clearTimeout(changeReloadTimer.current);
            changeReloadTimer.current = null;
        },
        [projectId],
    );
    const refreshCollection = useCallback(async () => {
        const asked = ++refreshAsked.current;
        const updated = await getProject(projectId);
        if (asked !== refreshAsked.current) return;
        setProject(updated);
        setFolders(updated.folders ?? []);
    }, [projectId, setFolders, setProject]);
    // Desktop: a file added, renamed, moved or removed in the project's
    // folder shows here. The table stays on screen while it asks again, and
    // a reload that fails says nothing. The change was told once and there
    // may be no other to ask again for, so a failed reload is tried a few
    // more times, further apart, unless a later change has asked meanwhile.
    const reloadAfterChange = useCallback(() => {
        const mine = ++changeReload.current;
        if (changeReloadTimer.current !== null)
            clearTimeout(changeReloadTimer.current);
        changeReloadTimer.current = null;
        const ask = (tried: number) => {
            void refreshCollection().catch(() => {
                const wait = CHANGE_RELOAD_AGAIN_AFTER_MS[tried];
                if (mine !== changeReload.current || wait === undefined) return;
                changeReloadTimer.current = setTimeout(() => {
                    changeReloadTimer.current = null;
                    ask(tried + 1);
                }, wait);
            });
        };
        ask(0);
    }, [refreshCollection]);
    // The provider's own load of the project is not one of these reloads,
    // and writes whatever it is answered. Its answer may have been read
    // before a change that comes while it is under way, so that change is
    // kept and asked about once the load has ended, never alongside it.
    useLocalFileChanges({ project: projectId }, () => {
        if (projectLoading) {
            refreshWaiting.current = true;
            return;
        }
        reloadAfterChange();
    });
    useEffect(() => {
        if (projectLoading || !refreshWaiting.current) return;
        refreshWaiting.current = false;
        reloadAfterChange();
    }, [projectLoading, reloadAfterChange]);
    const operations = useMemo(
        () => ({
            uploadDocument: (file: File, targetFolderId?: string | null) =>
                uploadProjectDocument(projectId, file, targetFolderId),
            uploadDocuments: (
                files: Array<{
                    file: File;
                    folderId: string | null;
                    clientId: string;
                }>,
                options?: Parameters<typeof uploadProjectDocuments>[2],
            ) =>
                uploadProjectDocuments(
                    projectId,
                    files.map(({ file, folderId, clientId }) => ({
                        file,
                        folderId,
                        clientId,
                    })),
                    options,
                ),
            refreshCollection,
            createFolder: (name: string, parentFolderId?: string | null) =>
                createProjectFolder(projectId, name, parentFolderId),
            resolveFolderPath: (
                segments: string[],
                baseFolderId: string | null,
                conflictResolution?: "error" | "reuse" | "rename",
            ) =>
                resolveProjectFolderPath(
                    projectId,
                    segments,
                    baseFolderId,
                    conflictResolution,
                ),
            renameFolder: (folderId: string, name: string) =>
                renameProjectFolder(projectId, folderId, name),
            deleteFolder: (folderId: string) =>
                deleteProjectFolder(projectId, folderId),
            moveFolder: (folderId: string, parentFolderId: string | null) =>
                moveSubfolderToFolder(projectId, folderId, parentFolderId),
            moveDocument: (documentId: string, folderId: string | null) =>
                moveDocumentToFolder(projectId, documentId, folderId),
            renameDocument: (documentId: string, filename: string) =>
                renameProjectDocument(projectId, documentId, filename),
        }),
        [projectId, refreshCollection],
    );

    const handleCreateFolderActionChange = useCallback(
        (action: (() => void) | null) => {
            setCreateFolderAction(() => action);
        },
        [],
    );
    const handleSavedFilesActionChange = useCallback(
        (action: (() => void) | null) => {
            setDocumentUploadHeaderAction("savedFiles", action);
        },
        [setDocumentUploadHeaderAction],
    );
    const handleUploadFilesActionChange = useCallback(
        (action: (() => void) | null) => {
            setDocumentUploadHeaderAction("uploadFiles", action);
        },
        [setDocumentUploadHeaderAction],
    );
    const handleUploadFolderActionChange = useCallback(
        (action: (() => void) | null) => {
            setDocumentUploadHeaderAction("uploadFolder", action);
        },
        [setDocumentUploadHeaderAction],
    );
    const handleFolderBackActionChange = useCallback(
        (action: (() => void) | null) => {
            setFolderBackAction(() => action);
        },
        [],
    );
    const handleFolderViewChange = useCallback(
        (path: DocTableFolderBreadcrumb[]) => {
            setDocumentFolderBreadcrumbs(
                path.map((folder) => ({
                    label: folder.name,
                    onClick: folder.onClick,
                })),
            );
        },
        [setDocumentFolderBreadcrumbs],
    );
    const handleFolderViewIdChange = useCallback(
        (nextFolderId: string | null) => {
            const nextPath = nextFolderId
                ? `/projects/${encodeURIComponent(projectId)}/folders/${encodeURIComponent(nextFolderId)}`
                : `/projects/${encodeURIComponent(projectId)}`;
            router.push(nextPath, {
                scroll: false,
            });
        },
        [projectId, router],
    );
    const handleSelectionActionsChange = useCallback(
        (actions: DocTableSelectionActions | null) => {
            setSelectionActions(actions);
        },
        [],
    );

    const toolbarActions = (
        <div className="flex items-center gap-1.5">
            {selectionActions && (
                <SelectionActionsMenu
                    open={actionsOpen}
                    onOpenChange={setActionsOpen}
                    renderItems={selectionActions.renderMenuItems}
                />
            )}
            {(!roleKnown || canDo("docs.organize")) && (
                <TabPillButtonUI
                    onClick={createFolderAction ?? undefined}
                    disabled={
                        !roleKnown || !createFolderAction || projectLoading
                    }
                >
                    <Plus className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">Folder</span>
                </TabPillButtonUI>
            )}
        </div>
    );

    if (!projectLoading && !project) {
        return (
            <div className="flex h-full items-center justify-center">
                <p className="text-gray-400">Project not found</p>
            </div>
        );
    }

    return (
        <>
            <ProjectSectionToolbar
                backAction={folderBackAction}
                actions={toolbarActions}
            />
            <DocTable
                showCreator
                scopeKey={projectId}
                documents={documents}
                setDocuments={setDocuments}
                folders={folders}
                setFolders={
                    setFolders as Dispatch<SetStateAction<DocTableFolder[]>>
                }
                loading={projectLoading}
                search={search}
                operations={operations}
                emptyStateTitle="Documents"
                onAddDocumentsActionChange={
                    canDo("content.edit")
                        ? handleSavedFilesActionChange
                        : undefined
                }
                onUploadFilesActionChange={
                    canDo("content.edit")
                        ? handleUploadFilesActionChange
                        : undefined
                }
                // Uploading a folder is the same content.edit write as
                // uploading files — one native picker further in. Left
                // ungated, a viewer chose a folder from disk and only then
                // met the failure, halfway through an upload session they
                // were never allowed to open.
                onUploadFolderActionChange={
                    canDo("content.edit")
                        ? handleUploadFolderActionChange
                        : undefined
                }
                onCreateFolderActionChange={handleCreateFolderActionChange}
                onFolderViewBackActionChange={handleFolderBackActionChange}
                onFolderViewChange={handleFolderViewChange}
                folderViewId={folderId}
                onFolderViewIdChange={handleFolderViewIdChange}
                onSelectionActionsChange={handleSelectionActionsChange}
                onExpandFolder={handleExpandFolder}
                documentLimitByLevel={documentLimitByLevel}
                documentsHasMoreByLevel={documentsHasMoreByLevel}
                loadingMoreDocumentsByLevel={{}}
                onLoadMoreDocuments={handleLoadMoreDocuments}
                autoLoadOnScroll
                enableHeaderFilters
                defaultSort={
                    folderId
                        ? { key: "updated", direction: "desc" }
                        : { key: "name", direction: "asc" }
                }
                renderAddDocumentsModal={(open, onClose, onSelect) =>
                    project ? (
                        <AddDocumentsModal
                            open={open}
                            onClose={onClose}
                            onSelect={onSelect}
                            breadcrumb={[
                                "Projects",
                                project.name +
                                    (project.cm_number
                                        ? ` (${project.cm_number})`
                                        : ""),
                                "Add Documents",
                            ]}
                            projectId={projectId}
                        />
                    ) : null
                }
                onOwnerOnlyAction={setOwnerOnlyAction}
                canDo={canDo}
            />
        </>
    );
}
