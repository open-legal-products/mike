"use client";

import {
    createContext,
    type Dispatch,
    type ReactNode,
    type SetStateAction,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { useWorkspaceIdentity } from "@/app/hooks/useWorkspaceIdentity";
import { useRouter } from "next/navigation";
import { BookOpen, ChevronLeft, Plus } from "lucide-react";
import { DocTable } from "@/app/components/documents/DocTable";
import { NO_ROLE_MODEL } from "@/app/lib/permissions";
import type {
  DocTableFolderBreadcrumb,
  DocTableFolder,
  DocTableQuery,
  DocTableSelectionActions,
} from "@/app/components/documents/DocTable";
import { HeaderActionsMenu } from "@/app/components/shared/HeaderActionsMenu";
import { PageHeader } from "@/app/components/shared/PageHeader";
import { OpenPage } from "@/app/components/shared/PageSheet";
import { SelectionActionsMenu } from "@/app/components/shared/SelectionActionsMenu";
import { TableToolbar } from "@/app/components/shared/TableToolbar";
import { DocumentUploadMenu } from "@/app/components/shared/DocumentUploadMenu";
import { TabPillButtonUI } from "@mike/ui";
import {
  bulkDeleteLibraryDocuments,
    createLibraryFolder,
    deleteLibraryFolder,
    getLibrary,
    getLibraryFilterOptions,
    getLibraryFolderChildren,
    getLibraryFolderPath,
  getLibraryLevels,
    MikeApiError,
  listLibraryDocumentIds,
    moveLibraryDocument,
    moveLibraryFolder,
    renameLibraryDocument,
    renameLibraryFolder,
  resolveLibraryFolderPath,
  searchLibraryDocuments,
    uploadLibraryDocument,
    uploadLibraryDocuments,
    type LibraryKind,
    type LibraryScope,
} from "@/app/lib/mikeApi";
import { useWorkspaceParam } from "@/app/contexts/WorkspaceContext";
import type { Document } from "@/app/components/shared/types";
import { useDebouncedValue } from "@/app/hooks/useDebouncedValue";
import { notifyError } from "@/app/lib/userFacingError";
import { useAssignLatest, useLatestRef } from "@/app/hooks/useLatestRef";
import { documentCountsByFolder } from "./documentCountsByFolder";
import { useLocalFileChanges } from "@/app/hooks/useLocalFileChanges";
import { DESKTOP } from "@/app/lib/target";

type LibraryViewCollection = {
    documents: Document[];
    folders: DocTableFolder[];
};

type LibraryWorkspaceContextValue = {
    collections: Record<LibraryKind, LibraryViewCollection | null>;
    loadingByKind: Record<LibraryKind, boolean>;
    searchByKind: Record<LibraryKind, string>;
    loadedFolderIdsByKind: Record<LibraryKind, Set<string>>;
    documentsHasMoreByKind: Record<LibraryKind, Record<string, boolean>>;
    loadingMoreDocumentsByKind: Record<LibraryKind, Record<string, boolean>>;
    loadLibrary: (
        kind: LibraryKind,
        options?: {
            showLoading?: boolean;
            quiet?: boolean;
            onOvertaken?: () => void;
        },
    ) => Promise<void>;
    loadFolderChildren: (kind: LibraryKind, folderId: string) => Promise<void>;
    loadMoreDocuments: (
        kind: LibraryKind,
        parentId: string | null,
    ) => Promise<void>;
    setSearchForKind: (kind: LibraryKind, value: string) => void;
    setDocumentsForKind: (
        kind: LibraryKind,
        update: SetStateAction<Document[]>,
    ) => void;
    setFoldersForKind: (
        kind: LibraryKind,
        update: SetStateAction<DocTableFolder[]>,
    ) => void;
};

const LIBRARY_TABS: { id: LibraryKind; label: string }[] = [
    { id: "files", label: "Documents" },
    { id: "templates", label: "Templates" },
];

const EMPTY_COLLECTION: LibraryViewCollection = {
    documents: [],
    folders: [],
};

// Sentinel key identifying the root level in the per-level pagination maps
// below (folder levels are keyed by their real folder id, which is always a
// uuid and so can never collide with this).
const ROOT_LEVEL_KEY = "root";
const DOCUMENT_PAGE_SIZE = 40;
// The most rows the API returns at once, whatever is asked for: of one level
// when levels are read together (the `/levels` route), and of a page
// (`MAX_LIMIT` in backend/src/lib/pagination.ts). A reload of more rows than
// that reads on in pages.
const LEVEL_ROWS_PER_REQUEST = 500;
const ROWS_PER_REQUEST = 100;

function libraryLevelKey(parentId: string | null): string {
    return parentId ?? ROOT_LEVEL_KEY;
}

const LibraryWorkspaceContext =
    createContext<LibraryWorkspaceContextValue | null>(null);

/**
 * The library of one kind in the active workspace, which is what every call
 * on this page is about: the library is per workspace, and shows a person
 * their own documents and folders there.
 */
function useScopedLibrary(): (kind: LibraryKind) => LibraryScope {
    const workspace = useWorkspaceParam();
    return useCallback((kind) => ({ kind, workspace }), [workspace]);
}

export function useLibraryWorkspace() {
    const context = useContext(LibraryWorkspaceContext);
    if (!context) {
        throw new Error(
            "useLibraryWorkspace must be used inside LibraryWorkspaceProvider",
        );
    }
    return context;
}

export function LibraryWorkspaceProvider({
    children,
}: {
    children: ReactNode;
}) {
    const scoped = useScopedLibrary();
    const [collections, setCollections] = useState<
        Record<LibraryKind, LibraryViewCollection | null>
    >({
        files: null,
        templates: null,
    });
    const [loadingByKind, setLoadingByKind] = useState<
        Record<LibraryKind, boolean>
    >({
        files: false,
        templates: false,
    });
  const [searchByKind, setSearchByKind] = useState<Record<LibraryKind, string>>(
    {
        files: "",
        templates: "",
    },
  );
    const [loadedFolderIdsByKind, setLoadedFolderIdsByKind] = useState<
        Record<LibraryKind, Set<string>>
    >({
        files: new Set(),
        templates: new Set(),
    });
    // Per-level (root or folder id) document paging state: how many
    // documents are currently requested for that level, whether the server
    // has more beyond that, and whether a "load more" fetch is in flight.
    const [documentLimitByKind, setDocumentLimitByKind] = useState<
        Record<LibraryKind, Record<string, number>>
  >({
    files: {},
    templates: {},
  });
    const [documentsHasMoreByKind, setDocumentsHasMoreByKind] = useState<
        Record<LibraryKind, Record<string, boolean>>
  >({
    files: {},
    templates: {},
  });
  const [loadingMoreDocumentsByKind, setLoadingMoreDocumentsByKind] = useState<
    Record<LibraryKind, Record<string, boolean>>
  >({
            files: {},
            templates: {},
        });
    const folderChildrenRequestsRef = useRef<Map<string, Promise<void>>>(
        new Map(),
    );
    const loadMoreDocumentsRequestsRef = useRef<Map<string, Promise<void>>>(
        new Map(),
    );
    // Counts the next pages and folder contents that have been put on
    // screen. A quiet reload asks with the rows on screen when it starts, so
    // one that is overtaken by any of these would take those rows off again.
    const pagesLandedRef = useRef(0);

    const retryRef = useRef<{
        loadLibrary: (kind: LibraryKind) => void;
        loadFolderChildren: (kind: LibraryKind, folderId: string) => void;
        loadMoreDocuments: (kind: LibraryKind, parentId: string | null) => void;
    } | null>(null);
    // Refetches root-level content plus every folder level already lazy-loaded
    // for this kind (each level re-requested at its current page size), so a
    // refresh (e.g. after uploading a new document version) doesn't drop the
    // contents of folders the user has expanded, or documents loaded beyond
    // the first page.
    const loadLibrary = useCallback(
        // `quiet` is the reload nobody asked for (desktop: a file changed on
        // disk): it asks for at least a full page per level, so a file
        // added in Finder has room to appear, and a failure leaves what is
        // on screen and says nothing; the next change asks again.
        async (
            kind: LibraryKind,
            options: {
                showLoading?: boolean;
                quiet?: boolean;
                onOvertaken?: () => void;
            } = {},
        ) => {
            if (options.showLoading) {
                setLoadingByKind((prev) => ({ ...prev, [kind]: true }));
            }
            try {
                const pagesLanded = pagesLandedRef.current;
                const loadedFolderIds = [...loadedFolderIdsByKind[kind]];
                const limits = documentLimitByKind[kind];
                const levelLimit = (limit: number | undefined) =>
                    options.quiet
                        ? Math.max(limit ?? 0, DOCUMENT_PAGE_SIZE)
                        : (limit ?? DOCUMENT_PAGE_SIZE);
        const response = await getLibraryLevels(scoped(kind), [
          {
            parentId: null,
                        limit: levelLimit(limits[ROOT_LEVEL_KEY]),
          },
          ...loadedFolderIds.map((folderId) => ({
            parentId: folderId,
                                limit: levelLimit(limits[folderId]),
          })),
                ]);
                // The API returns only so many rows of a level at once. A
                // level with more than that on screen is read on in pages,
                // so that a reload does not take its last rows off.
                const levels = await Promise.all(
                    response.levels.map(async (level) => {
                        const wanted = levelLimit(limits[libraryLevelKey(level.parentId)]);
                        const documents = [...level.documents];
                        const seen = new Set(documents.map((document) => document.id));
                        let documentsHasMore = level.documentsHasMore;
                        let offset = documents.length;
                        while (
                            wanted > LEVEL_ROWS_PER_REQUEST &&
                            documentsHasMore &&
                            documents.length < wanted
                        ) {
                            const pagination = {
                                limit: Math.min(ROWS_PER_REQUEST, wanted - documents.length),
                                offset,
                            };
                            const page =
                                level.parentId === null
                                    ? await getLibrary(scoped(kind), pagination)
                                    : await getLibraryFolderChildren(
                                          scoped(kind),
                                          level.parentId,
                                          pagination,
                                      );
                            if (page.documents.length === 0) break;
                            offset += page.documents.length;
                            documentsHasMore = page.documentsHasMore;
                            for (const document of page.documents) {
                                if (seen.has(document.id)) continue;
                                seen.add(document.id);
                                documents.push(document);
                            }
                        }
                        return { ...level, documents, documentsHasMore };
                    }),
                );
                // Rows that arrived while this was being answered are not in
                // the answer. It is dropped, and whoever asked asks again.
                if (options.quiet && pagesLandedRef.current !== pagesLanded) {
                    options.onOvertaken?.();
                    return;
                }
        const root = levels.find((level) => level.parentId === null);
        if (!root) throw new Error("Library root was not returned");

                const documents = [...root.documents];
                const folders = [...root.folders];
                const seenDocIds = new Set(documents.map((d) => d.id));
                const seenFolderIds = new Set(folders.map((f) => f.id));
                const stillLoaded = new Set<string>();
                const nextHasMore: Record<string, boolean> = {
                    [ROOT_LEVEL_KEY]: root.documentsHasMore,
                };

        levels.forEach((level) => {
          const folderId = level.parentId;
          if (!folderId) return;
                    stillLoaded.add(folderId);
          nextHasMore[folderId] = level.documentsHasMore;
          for (const doc of level.documents) {
                        if (seenDocIds.has(doc.id)) continue;
                        seenDocIds.add(doc.id);
                        documents.push(doc);
                    }
          for (const folder of level.folders) {
                        if (seenFolderIds.has(folder.id)) continue;
                        seenFolderIds.add(folder.id);
                        folders.push(folder);
                    }
                });

                setCollections((prev) => ({
                    ...prev,
                    [kind]: { documents, folders },
                }));
                setLoadedFolderIdsByKind((prev) => ({
                    ...prev,
                    [kind]: stillLoaded,
                }));
                setDocumentsHasMoreByKind((prev) => ({
                    ...prev,
                    [kind]: nextHasMore,
                }));
        setDocumentLimitByKind((prev) => ({
          ...prev,
          [kind]: {
            [ROOT_LEVEL_KEY]: root.documents.length,
            ...documentCountsByFolder(documents, loadedFolderIds),
          },
        }));
            } catch (error) {
                if (options.quiet) return;
                // Everything below resets this kind to an empty shelf. That
                // is indistinguishable from "you have no files", so the user
                // has to be told which one it is.
                notifyError(error, {
                    action: `load your ${kind}`,
                    dedupeKey: `library:${kind}`,
                    onRetry: () => retryRef.current?.loadLibrary(kind),
                });
                setCollections((prev) => ({
                    ...prev,
                    [kind]: EMPTY_COLLECTION,
                }));
                setLoadedFolderIdsByKind((prev) => ({
                    ...prev,
                    [kind]: new Set(),
                }));
                setDocumentLimitByKind((prev) => ({ ...prev, [kind]: {} }));
                setDocumentsHasMoreByKind((prev) => ({ ...prev, [kind]: {} }));
            } finally {
                if (options.showLoading) {
                    setLoadingByKind((prev) => ({ ...prev, [kind]: false }));
                }
            }
        },
        [loadedFolderIdsByKind, documentLimitByKind, scoped],
    );

    const loadFolderChildren = useCallback(
        async (kind: LibraryKind, folderId: string) => {
            if (loadedFolderIdsByKind[kind].has(folderId)) return;
            const key = `${kind}:${folderId}`;
            const inFlight = folderChildrenRequestsRef.current.get(key);
            if (inFlight) return inFlight;

            const request = (async () => {
                try {
          const children = await getLibraryFolderChildren(scoped(kind), folderId, {
            limit: DOCUMENT_PAGE_SIZE,
          });
                    pagesLandedRef.current += 1;
                    setCollections((prev) => {
                        const current = prev[kind] ?? EMPTY_COLLECTION;
            const existingDocIds = new Set(current.documents.map((d) => d.id));
            const existingFolderIds = new Set(current.folders.map((f) => f.id));
                        return {
                            ...prev,
                            [kind]: {
                                documents: [
                                    ...current.documents,
                  ...children.documents.filter((d) => !existingDocIds.has(d.id)),
                                ],
                                folders: [
                                    ...current.folders,
                                    ...children.folders.filter(
                                        (f) => !existingFolderIds.has(f.id),
                                    ),
                                ],
                            },
                        };
                    });
                    setLoadedFolderIdsByKind((prev) => {
                        const next = new Set(prev[kind]);
                        next.add(folderId);
                        return { ...prev, [kind]: next };
                    });
                    setDocumentLimitByKind((prev) => ({
                        ...prev,
            [kind]: {
              ...prev[kind],
              [folderId]: DOCUMENT_PAGE_SIZE,
            },
                    }));
                    setDocumentsHasMoreByKind((prev) => ({
                        ...prev,
                        [kind]: {
                            ...prev[kind],
                            [folderId]: children.documentsHasMore,
                        },
                    }));
                } catch (error) {
                    notifyError(error, {
                        action: "open the folder",
                        dedupeKey: `library-folder:${kind}:${folderId}`,
                        onRetry: () =>
                            retryRef.current?.loadFolderChildren(
                                kind,
                                folderId,
                            ),
                    });
                } finally {
                    folderChildrenRequestsRef.current.delete(key);
                }
            })();
            folderChildrenRequestsRef.current.set(key, request);
            return request;
        },
        [loadedFolderIdsByKind, scoped],
    );

  // Fetches a fixed-size next page for one level. The old implementation
  // repeatedly fetched 100, then 150, then 200 rows from offset zero, which
  // made scrolling transfer the same rows over and over.
    const loadMoreDocuments = useCallback(
        async (kind: LibraryKind, parentId: string | null) => {
            const levelKey = libraryLevelKey(parentId);
            const requestKey = `${kind}:${levelKey}`;
            const inFlight = loadMoreDocumentsRequestsRef.current.get(requestKey);
            if (inFlight) return inFlight;

      const offset = documentLimitByKind[kind][levelKey] ?? 0;
            setLoadingMoreDocumentsByKind((prev) => ({
                ...prev,
                [kind]: { ...prev[kind], [levelKey]: true },
            }));

            const request = (async () => {
                try {
                    const page =
                        parentId === null
              ? await getLibrary(scoped(kind), {
                  limit: DOCUMENT_PAGE_SIZE,
                  offset,
                })
                            : await getLibraryFolderChildren(scoped(kind), parentId, {
                  limit: DOCUMENT_PAGE_SIZE,
                  offset,
                              });

                    pagesLandedRef.current += 1;
                    setCollections((prev) => {
                        const current = prev[kind] ?? EMPTY_COLLECTION;
            const existingDocumentIds = new Set(
              current.documents.map((document) => document.id),
            );
            const existingFolderIds = new Set(
              current.folders.map((folder) => folder.id),
            );
                        const documents = [
              ...current.documents,
              ...page.documents.filter(
                (document) => !existingDocumentIds.has(document.id),
                            ),
                        ];
                        const folders = [
              ...current.folders,
              ...page.folders.filter(
                (folder) => !existingFolderIds.has(folder.id),
                            ),
                        ];
                        return { ...prev, [kind]: { documents, folders } };
                    });
                    setDocumentLimitByKind((prev) => ({
                        ...prev,
            [kind]: {
              ...prev[kind],
              [levelKey]: offset + page.documents.length,
            },
                    }));
                    setDocumentsHasMoreByKind((prev) => ({
                        ...prev,
                        [kind]: {
                            ...prev[kind],
                            [levelKey]: page.documentsHasMore,
                        },
                    }));
                } catch (error) {
                    notifyError(error, {
                        action: `load more ${kind}`,
                        dedupeKey: `library-more:${kind}:${levelKey}`,
                        onRetry: () =>
                            retryRef.current?.loadMoreDocuments(kind, parentId),
                    });
                } finally {
                    setLoadingMoreDocumentsByKind((prev) => ({
                        ...prev,
                        [kind]: { ...prev[kind], [levelKey]: false },
                    }));
                    loadMoreDocumentsRequestsRef.current.delete(requestKey);
                }
            })();
            loadMoreDocumentsRequestsRef.current.set(requestKey, request);
            return request;
        },
        [documentLimitByKind, scoped],
    );

    // "Retry" on a failed load re-enters the latest loader (see useLatestRef).
    useAssignLatest(retryRef, {
        loadLibrary: (kind: LibraryKind) => void loadLibrary(kind),
        loadFolderChildren: (kind: LibraryKind, folderId: string) =>
            void loadFolderChildren(kind, folderId),
        loadMoreDocuments: (kind: LibraryKind, parentId: string | null) =>
            void loadMoreDocuments(kind, parentId),
    });

    const setSearchForKind = useCallback((kind: LibraryKind, value: string) => {
        setSearchByKind((prev) => ({ ...prev, [kind]: value }));
    }, []);

    const setDocumentsForKind = useCallback(
        (kind: LibraryKind, update: SetStateAction<Document[]>) => {
            setCollections((prev) => {
                const current = prev[kind] ?? EMPTY_COLLECTION;
                const nextDocuments =
          typeof update === "function" ? update(current.documents) : update;
                return {
                    ...prev,
                    [kind]: {
                        ...current,
                        documents: nextDocuments,
                    },
                };
            });
        },
        [],
    );

    const setFoldersForKind = useCallback(
        (kind: LibraryKind, update: SetStateAction<DocTableFolder[]>) => {
            setCollections((prev) => {
                const current = prev[kind] ?? EMPTY_COLLECTION;
                const nextFolders =
          typeof update === "function" ? update(current.folders) : update;
                return {
                    ...prev,
                    [kind]: {
                        ...current,
                        folders: nextFolders,
                    },
                };
            });
        },
        [],
    );

    const value = useMemo(
        () => ({
            collections,
            loadingByKind,
            searchByKind,
            loadedFolderIdsByKind,
            documentsHasMoreByKind,
            loadingMoreDocumentsByKind,
            loadLibrary,
            loadFolderChildren,
            loadMoreDocuments,
            setSearchForKind,
            setDocumentsForKind,
            setFoldersForKind,
        }),
        [
            collections,
            loadingByKind,
            loadedFolderIdsByKind,
            documentsHasMoreByKind,
            loadingMoreDocumentsByKind,
            loadLibrary,
            loadFolderChildren,
            loadMoreDocuments,
            searchByKind,
            setDocumentsForKind,
            setFoldersForKind,
            setSearchForKind,
        ],
    );

    return (
        <LibraryWorkspaceContext.Provider value={value}>
            {children}
        </LibraryWorkspaceContext.Provider>
    );
}

export function LibraryWorkspaceLayout({ children }: { children: ReactNode }) {
    // Keyed by workspace: switching starts the library again from nothing,
    // so one workspace's folders and documents are never shown, or filed
    // into, under another's name.
    const identity = useWorkspaceIdentity();
    return (
        <LibraryWorkspaceProvider key={identity}>
            {children}
        </LibraryWorkspaceProvider>
    );
}

/** The folders of a list, with the folders of a path put in or brought up to date. */
function withFolderPath(
    current: DocTableFolder[],
    path: DocTableFolder[],
): DocTableFolder[] {
    const pathById = new Map(path.map((folder) => [folder.id, folder]));
    const currentIds = new Set(current.map((folder) => folder.id));
    return [
        ...current.map((folder) => pathById.get(folder.id) ?? folder),
        ...path.filter((folder) => !currentIds.has(folder.id)),
    ];
}

export function LibraryCollectionPage({
    kind,
    folderId = null,
}: {
    kind: LibraryKind;
    folderId?: string | null;
}) {
    const router = useRouter();
    const identity = useWorkspaceIdentity();
    const scoped = useScopedLibrary();
    const {
        collections,
        loadingByKind,
        searchByKind,
        documentsHasMoreByKind,
        loadingMoreDocumentsByKind,
        loadLibrary,
        loadFolderChildren,
        loadMoreDocuments,
        setSearchForKind,
        setDocumentsForKind,
        setFoldersForKind,
    } = useLibraryWorkspace();
    const collection = collections[kind];
    const collectionLoaded = collection !== null;
    const search = searchByKind[kind];
    const collectionRootPath = kind === "files" ? "/library" : "/library/templates";
  const debouncedSearch = useDebouncedValue(search, 250);
    const title = kind === "files" ? "Documents" : "Templates";
    const [selectionActions, setSelectionActions] = useState<DocTableSelectionActions | null>(null);
  const [documentTypeOptions, setDocumentTypeOptions] = useState<string[]>([]);
  const [tableQuery, setTableQuery] = useState<DocTableQuery>({
    search: "",
    fileType: null,
    sort: null,
  });
  const [serverDocuments, setServerDocuments] = useState<Document[] | null>(
    null,
  );
  const [serverQueryLoading, setServerQueryLoading] = useState(false);
  const [serverQueryLoadingMore, setServerQueryLoadingMore] = useState(false);
  const [serverQueryHasMore, setServerQueryHasMore] = useState(false);
  const [serverQueryRefreshVersion, setServerQueryRefreshVersion] = useState(0);
  const [filterOptionsAttempt, setFilterOptionsAttempt] = useState(0);
  const serverQueryRequestRef = useRef(0);
    // Counts the next pages of a search that have been put on screen: a
    // quiet refresh of the search that one of them overtook is asked again.
    const searchPagesLandedRef = useRef(0);
    const loadedFolderRouteRef = useRef<string | null>(null);
    const loadFolderChildrenRef = useRef(loadFolderChildren);
    loadFolderChildrenRef.current = loadFolderChildren;
    const folderAvailable =
        !folderId ||
        !!collection?.folders.some((folder) => folder.id === folderId);
    const folderAvailableRef = useRef(folderAvailable);
    folderAvailableRef.current = folderAvailable;

    useEffect(() => {
        if (collection) return;
        void loadLibrary(kind, { showLoading: true });
    }, [collection, kind, loadLibrary]);

    useEffect(() => {
        if (!folderId) {
            loadedFolderRouteRef.current = null;
            return;
        }
        if (!collectionLoaded) return;

        const routeKey = `${kind}:${folderId}`;
        if (loadedFolderRouteRef.current === routeKey) return;
        loadedFolderRouteRef.current = routeKey;
        let cancelled = false;

        const loadRoute = folderAvailableRef.current
            ? Promise.resolve()
            : getLibraryFolderPath(scoped(kind), folderId).then(
                  ({ folders: path }) => {
                      if (cancelled) return;
                      setFoldersForKind(kind, (current) =>
                          withFolderPath(current, path),
                      );
                  },
              );

        void loadRoute
            .then(() => {
                if (cancelled) return;
                return loadFolderChildrenRef.current(kind, folderId);
            })
            .catch((error) => {
                loadedFolderRouteRef.current = null;
                if (!cancelled) {
                    router.replace(collectionRootPath, { scroll: false });
                }
                // The user asked for a folder and landed at the root
                // instead; say why, and let Retry navigate back into it.
                notifyError(error, {
                    action: "open the folder",
                    dedupeKey: `library-route:${kind}:${folderId}`,
                    onRetry: () =>
                        router.push(
                            `${collectionRootPath}/folders/${encodeURIComponent(folderId)}`,
                            { scroll: false },
                        ),
                });
            });

        return () => {
            cancelled = true;
        };
    }, [
        scoped,
        collectionLoaded,
        collectionRootPath,
        folderId,
        kind,
        router,
        setFoldersForKind,
    ]);

    const handleFolderViewIdChange = useCallback(
        (nextFolderId: string | null) => {
            const nextPath = nextFolderId
                ? `${collectionRootPath}/folders/${encodeURIComponent(nextFolderId)}`
                : collectionRootPath;
            router.push(nextPath, { scroll: false });
        },
        [collectionRootPath, router],
    );

    const openPresets = useCallback(() => {
        router.push(
            `${
                folderId
                    ? `${collectionRootPath}/folders/${encodeURIComponent(folderId)}`
                    : collectionRootPath
            }/presets`,
        );
    }, [collectionRootPath, folderId, router]);
    const presetsEmptyStateAction = useMemo(
        () => ({ label: "Presets", onClick: openPresets }),
        [openPresets],
    );

    const setDocuments: Dispatch<SetStateAction<Document[]>> = useCallback(
    (update) => {
      setDocumentsForKind(kind, update);
      setServerDocuments((current) => {
        if (current === null) return null;
        return typeof update === "function" ? update(current) : update;
      });
    },
        [kind, setDocumentsForKind],
    );
    const setFolders: Dispatch<SetStateAction<DocTableFolder[]>> = useCallback(
        (update) => setFoldersForKind(kind, update),
        [kind, setFoldersForKind],
    );
    const [addDocumentsAction, setAddDocumentsAction] = useState<
        (() => void) | null
    >(null);
    const [createFolderAction, setCreateFolderAction] = useState<
        (() => void) | null
    >(null);
    const [uploadFolderAction, setUploadFolderAction] = useState<
        (() => void) | null
    >(null);
    // Desktop: the folder on screen can stop being listed while it is open.
    // It was removed on disk, or it was opened by its address and no level
    // that is open lists it, so a reload after a change on disk left it out.
    // Asking for its path tells the two apart: a folder that is still there
    // is put back, and one that is gone gives way to the folder it was in,
    // or to the Library. Without this the table would show loading rows for
    // as long as the page stayed open.
    const openFolder = folderId
        ? collection?.folders.find((folder) => folder.id === folderId)
        : undefined;
    const openFolderParentId = openFolder?.parent_folder_id ?? null;
    const seenOpenFolderRef = useRef<{ id: string; parentId: string | null } | null>(null);
    const askingForOpenFolderRef = useRef<string | null>(null);
    const foldersRef = useLatestRef(collection?.folders);
    const folderIdRef = useLatestRef(folderId);
    const filesOnDiskHere = DESKTOP && kind === "files";
    // Each read of the list is a new list: a lookup that failed is made
    // again when the next one leaves the folder out.
    const listedFolders = collection?.folders;
    useEffect(() => {
        if (!filesOnDiskHere || !folderId) {
            seenOpenFolderRef.current = null;
            return;
        }
        if (openFolder) {
            seenOpenFolderRef.current = { id: folderId, parentId: openFolderParentId };
            return;
        }
        const seen = seenOpenFolderRef.current;
        // Never yet on screen: the route's own lookup is finding it.
        if (!collectionLoaded || seen?.id !== folderId) return;
        if (askingForOpenFolderRef.current === folderId) return;
        askingForOpenFolderRef.current = folderId;
        // "unknown": the lookup failed, which says nothing of the folder. The
        // page stays, and the next time the list is read it asks again.
        const ask = (): Promise<"there" | "gone" | "unknown"> => {
            const listedWhenAsked = foldersRef.current;
            return getLibraryFolderPath(scoped(kind), folderId).then(
                ({ folders: path }) => {
                    if (folderIdRef.current !== folderId) return "unknown";
                    // The list was read again meanwhile. This answer may be
                    // from before what that read found, so it is not put
                    // into the list: the folder is asked for once more.
                    if (foldersRef.current !== listedWhenAsked) {
                        return foldersRef.current?.some((folder) => folder.id === folderId)
                            ? "there"
                            : ask();
                    }
                    if (!path.some((folder) => folder.id === folderId)) return "gone";
                    setFoldersForKind(kind, (current) => withFolderPath(current, path));
                    return "there";
                },
                (cause) =>
                    cause instanceof MikeApiError && cause.status === 404 ? "gone" : "unknown",
            );
        };
        void ask().then((found) => {
            askingForOpenFolderRef.current = null;
            if (found !== "gone" || folderIdRef.current !== folderId) return;
            seenOpenFolderRef.current = null;
            const parentListed =
                !!seen.parentId &&
                !!foldersRef.current?.some((folder) => folder.id === seen.parentId);
            router.replace(
                parentListed
                    ? `${collectionRootPath}/folders/${encodeURIComponent(seen.parentId!)}`
                    : collectionRootPath,
                { scroll: false },
            );
        });
    }, [
        collectionLoaded,
        collectionRootPath,
        filesOnDiskHere,
        folderId,
        folderIdRef,
        foldersRef,
        kind,
        listedFolders,
        openFolder,
        openFolderParentId,
        router,
        scoped,
        setFoldersForKind,
    ]);

    const [folderBackAction, setFolderBackAction] = useState<
        (() => void) | null
    >(null);
    const [folderBreadcrumbs, setFolderBreadcrumbs] = useState<
        Array<{ label: string; onClick: () => void }>
    >([]);
    const loading =
        !collection || loadingByKind[kind] || !folderAvailable;
    const handleAddDocumentsActionChange = useCallback(
        (action: (() => void) | null) => {
            setAddDocumentsAction(() => action);
        },
        [],
    );

    const handleCreateFolderActionChange = useCallback(
        (action: (() => void) | null) => {
            setCreateFolderAction(() => action);
        },
        [],
    );
    const handleUploadFolderActionChange = useCallback(
        (action: (() => void) | null) => {
            setUploadFolderAction(() => action);
        },
        [],
    );

    const handleFolderBackActionChange = useCallback(
        (action: (() => void) | null) => {
            setFolderBackAction(() => action);
        },
        [],
    );

    const handleFolderViewChange = useCallback(
        (path: DocTableFolderBreadcrumb[]) => {
            setFolderBreadcrumbs(
                path.map((folder) => ({
                    label: folder.name,
                    onClick: folder.onClick,
                })),
            );
        },
        [],
    );

    const handleExpandFolder = useCallback(
        (folderId: string) => loadFolderChildren(kind, folderId),
        [kind, loadFolderChildren],
    );

    const handleLoadMoreDocuments = useCallback(
        (parentId: string | null) => loadMoreDocuments(kind, parentId),
        [kind, loadMoreDocuments],
    );

  const handleServerQueryChange = useCallback((query: DocTableQuery) => {
    setTableQuery(query);
  }, []);

  const handleSelectAllMatching = useCallback(
    (query: DocTableQuery) =>
      listLibraryDocumentIds(scoped(kind), {
        search: query.search.trim() || undefined,
        fileType: query.fileType ?? undefined,
      }),
    [kind, scoped],
  );

  useEffect(() => {
    let cancelled = false;
    void getLibraryFilterOptions(scoped(kind))
      .then((options) => {
        if (!cancelled) setDocumentTypeOptions(options.fileTypes);
      })
      .catch((error) => {
        if (cancelled) return;
        // An empty type filter reads as "this library has one file type",
        // so the user is told the list is missing rather than wrong.
        setDocumentTypeOptions([]);
        notifyError(error, {
          action: "load the file type filter",
          dedupeKey: `library-filter-options:${kind}`,
          onRetry: () => setFilterOptionsAttempt((attempt) => attempt + 1),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [filterOptionsAttempt, kind, scoped]);

  const serverQueryActive =
    debouncedSearch.trim().length > 0 ||
    !!tableQuery.fileType ||
    !!tableQuery.sort;

  useEffect(() => {
    const requestVersion = ++serverQueryRequestRef.current;
    if (!serverQueryActive) {
      setServerDocuments(null);
      setServerQueryLoading(false);
      setServerQueryLoadingMore(false);
      setServerQueryHasMore(false);
      return;
    }

    const controller = new AbortController();
    setServerDocuments([]);
    setServerQueryLoading(true);
    setServerQueryLoadingMore(false);
    void searchLibraryDocuments(scoped(kind), {
      limit: DOCUMENT_PAGE_SIZE,
      search: debouncedSearch.trim() || undefined,
      fileType: tableQuery.fileType ?? undefined,
      sortKey: tableQuery.sort?.key,
      sortDirection: tableQuery.sort?.direction,
      signal: controller.signal,
    })
      .then((result) => {
        if (requestVersion !== serverQueryRequestRef.current) return;
        setServerDocuments(result.documents);
        setServerQueryHasMore(result.documentsHasMore);
      })
      .catch((error) => {
        if (
          !controller.signal.aborted &&
          requestVersion === serverQueryRequestRef.current
        ) {
          setServerDocuments([]);
          setServerQueryHasMore(false);
          // No results and a failed search look identical in the table.
          notifyError(error, {
            action: "search this library",
            dedupeKey: `library-search:${kind}`,
            onRetry: () =>
              setServerQueryRefreshVersion((version) => version + 1),
          });
        }
      })
      .finally(() => {
        if (
          !controller.signal.aborted &&
          requestVersion === serverQueryRequestRef.current
        ) {
          setServerQueryLoading(false);
        }
      });
    return () => controller.abort();
  }, [
    scoped,
    debouncedSearch,
    kind,
    serverQueryActive,
    serverQueryRefreshVersion,
    tableQuery.fileType,
    tableQuery.sort,
  ]);

  // "Retry" re-enters the latest loader; a callback cannot reference itself.
  const loadMoreServerDocumentsRef = useRef<(() => void) | null>(null);
  const handleLoadMoreServerDocuments = useCallback(async () => {
    if (
      !serverQueryActive ||
      !serverQueryHasMore ||
      serverQueryLoading ||
      serverQueryLoadingMore
    ) {
      return;
    }
    const requestVersion = serverQueryRequestRef.current;
    const offset = serverDocuments?.length ?? 0;
    setServerQueryLoadingMore(true);
    try {
      const result = await searchLibraryDocuments(scoped(kind), {
        limit: DOCUMENT_PAGE_SIZE,
        offset,
        search: debouncedSearch.trim() || undefined,
        fileType: tableQuery.fileType ?? undefined,
        sortKey: tableQuery.sort?.key,
        sortDirection: tableQuery.sort?.direction,
      });
      if (requestVersion !== serverQueryRequestRef.current) return;
            searchPagesLandedRef.current += 1;
      setServerDocuments((current) => {
        if (current === null) return result.documents;
        const existing = new Set(current.map((document) => document.id));
        return [
          ...current,
          ...result.documents.filter((document) => !existing.has(document.id)),
        ];
      });
      setServerQueryHasMore(result.documentsHasMore);
    } catch (error) {
      if (requestVersion === serverQueryRequestRef.current) {
        notifyError(error, {
          action: "load more search results",
          dedupeKey: `library-search-more:${kind}`,
          onRetry: () => loadMoreServerDocumentsRef.current?.(),
        });
      }
    } finally {
      if (requestVersion === serverQueryRequestRef.current) {
        setServerQueryLoadingMore(false);
      }
    }
  }, [
    scoped,
    debouncedSearch,
    kind,
    serverDocuments?.length,
    serverQueryActive,
    serverQueryHasMore,
    serverQueryLoading,
    serverQueryLoadingMore,
    tableQuery.fileType,
    tableQuery.sort,
  ]);

  // "Retry" re-enters the latest loader; a callback cannot reference itself.
  useAssignLatest(loadMoreServerDocumentsRef, () => void handleLoadMoreServerDocuments());

    // Desktop: the Library's documents are the files in the Library folder
    // (templates are Mike's own and are not). A file added, edited, renamed,
    // moved or removed there shows here: the table stays on screen while it
    // asks again, and a reload that fails says nothing.
    const filesOnDisk = DESKTOP && kind === "files";
    // Two changes on disk close together ask twice. The answers must not
    // land out of order, or the older one is what stays on screen: the list
    // is asked for one at a time, and a change that comes while it is being
    // read is one more read after it; a search keeps only its latest answer.
    // An answer that a next page or a folder's contents overtook is dropped
    // (it would take those rows off the screen) and asked for again. "Again"
    // waits for the next render, so that it asks with the rows then on screen.
    const quietReload = useRef({ running: false, again: false });
    const [quietReloadTurn, setQuietReloadTurn] = useState(0);
    const quietSearch = useRef(0);
    const reloadListQuietly = () => {
        const state = quietReload.current;
        if (state.running) {
            state.again = true;
            return;
        }
        state.running = true;
        void loadLibrary(kind, {
            quiet: true,
            onOvertaken: () => {
                state.again = true;
            },
        }).finally(() => {
            state.running = false;
            if (!state.again) return;
            state.again = false;
            setQuietReloadTurn((turn) => turn + 1);
        });
    };
    const reloadListQuietlyRef = useLatestRef(reloadListQuietly);
    useEffect(() => {
        if (quietReloadTurn > 0) reloadListQuietlyRef.current();
    }, [quietReloadTurn, reloadListQuietlyRef]);
    useLocalFileChanges(filesOnDisk && collectionLoaded ? "library" : null, () => {
        reloadListQuietly();
        refreshSearchRef.current();
    });
    // A search, filter or sort on screen is its own list, and is asked for
    // again too. While it is itself being loaded the change is not dropped:
    // that answer may have been read before the change, so it is asked for
    // once more when the loading ends.
    const refreshSearchRef = useRef<() => void>(() => undefined);
    const searchRefreshWaiting = useRef(false);
    const [searchRefreshTurn, setSearchRefreshTurn] = useState(0);
    useAssignLatest(refreshSearchRef, () => {
        if (!serverQueryActive) return;
        if (serverQueryLoading || serverQueryLoadingMore) {
            searchRefreshWaiting.current = true;
            return;
        }
        const requestVersion = serverQueryRequestRef.current;
        const asked = ++quietSearch.current;
        const pagesLanded = searchPagesLandedRef.current;
        const latest = () =>
            requestVersion === serverQueryRequestRef.current && asked === quietSearch.current;
        // As many rows as are on screen. One request returns only so many,
        // so a longer list is read in pages: it must not come back shorter.
        const wanted = Math.max(DOCUMENT_PAGE_SIZE, serverDocuments?.length ?? 0);
        const read = async () => {
            const documents: NonNullable<typeof serverDocuments> = [];
            const seen = new Set<string>();
            let documentsHasMore = true;
            let offset = 0;
            while (documentsHasMore && documents.length < wanted && latest()) {
                const page = await searchLibraryDocuments(scoped(kind), {
                    limit: Math.min(ROWS_PER_REQUEST, wanted - documents.length),
                    offset,
                    search: debouncedSearch.trim() || undefined,
                    fileType: tableQuery.fileType ?? undefined,
                    sortKey: tableQuery.sort?.key,
                    sortDirection: tableQuery.sort?.direction,
                });
                documentsHasMore = page.documentsHasMore;
                if (page.documents.length === 0) break;
                offset += page.documents.length;
                for (const document of page.documents) {
                    if (seen.has(document.id)) continue;
                    seen.add(document.id);
                    documents.push(document);
                }
            }
            return { documents, documentsHasMore };
        };
        void read()
            .then((result) => {
                if (!latest()) return;
                // A next page was put on screen while this was being read,
                // and is not in it. It is dropped, and asked for again after
                // the next render, with the rows then on screen.
                if (pagesLanded !== searchPagesLandedRef.current) {
                    searchRefreshWaiting.current = true;
                    setSearchRefreshTurn((turn) => turn + 1);
                    return;
                }
                setServerDocuments(result.documents);
                setServerQueryHasMore(result.documentsHasMore);
            })
            .catch(() => {
                // Nobody asked for this reload: the list on screen stays,
                // and the next change on disk asks again.
            });
    });
    useEffect(() => {
        if (serverQueryLoading || serverQueryLoadingMore) return;
        if (!searchRefreshWaiting.current) return;
        searchRefreshWaiting.current = false;
        refreshSearchRef.current();
    }, [searchRefreshTurn, serverQueryLoading, serverQueryLoadingMore]);

    const operations = useMemo(
        () => ({
            uploadDocument: (file: File, folderId?: string | null) =>
                uploadLibraryDocument(scoped(kind), file, folderId),
            uploadDocuments: (
                files: Array<{
                    file: File;
                    folderId: string | null;
                    clientId: string;
                }>,
                options?: Parameters<typeof uploadLibraryDocuments>[2],
            ) =>
                uploadLibraryDocuments(
                    scoped(kind),
                    files.map(({ file, folderId, clientId }) => ({
                        file,
                        folderId,
                        clientId,
                    })),
                    options,
                ),
      refreshCollection: async () => {
        await loadLibrary(kind);
        setServerQueryRefreshVersion((current) => current + 1);
      },
            createFolder: (name: string, parentFolderId?: string | null) =>
                createLibraryFolder(scoped(kind), name, parentFolderId),
            resolveFolderPath: (
                segments: string[],
                baseFolderId: string | null,
                conflictResolution?: "error" | "reuse" | "rename",
            ) =>
                resolveLibraryFolderPath(
                    scoped(kind),
                    segments,
                    baseFolderId,
                    conflictResolution,
                ),
            renameFolder: (folderId: string, name: string) =>
                renameLibraryFolder(scoped(kind), folderId, name),
      deleteFolder: (folderId: string) => deleteLibraryFolder(scoped(kind), folderId),
            moveFolder: (folderId: string, parentFolderId: string | null) =>
                moveLibraryFolder(scoped(kind), folderId, parentFolderId),
            moveDocument: (documentId: string, folderId: string | null) =>
                moveLibraryDocument(scoped(kind), documentId, folderId),
            renameDocument: (documentId: string, filename: string) =>
                renameLibraryDocument(scoped(kind), documentId, filename),
      // Desktop: each document is a file that Delete moves to the Trash,
      // which the bulk request does not do; the table deletes them one by
      // one instead (deleteDocument in mikeApi.ts).
      bulkDeleteDocuments: filesOnDisk
        ? undefined
        : (documentIds: string[]) =>
            bulkDeleteLibraryDocuments(scoped(kind), documentIds),
        }),
        [filesOnDisk, kind, loadLibrary, scoped],
    );

    return (
        <OpenPage>
            <PageHeader
                breadcrumbs={[
                    {
                        label: "Library",
                        onClick: () => router.push("/library"),
                    },
                    {
                        label: title,
                        onClick: () => router.push(collectionRootPath),
                    },
                    ...folderBreadcrumbs,
                ]}
                actionGroups={[
                    {
                        actions: [
                            {
                                type: "search",
                                value: search,
                onChange: (value) => setSearchForKind(kind, value),
                                placeholder: `Search ${title.toLowerCase()}...`,
                            },
                            kind === "templates" && {
                                type: "custom",
                                render: (
                                    <HeaderActionsMenu
                                        title="More actions"
                                        items={[
                                            {
                                                label: "Add preset templates",
                                                icon: BookOpen,
                                                onSelect: openPresets,
                                            },
                                        ]}
                                    />
                                ),
                            },
                        ],
                    },
                    {
                        actions: [
                            {
                                type: "custom",
                                render: (
                                    <DocumentUploadMenu
                                        onUploadFiles={addDocumentsAction}
                                        onUploadFolder={uploadFolderAction}
                                        disabled={loading}
                                    />
                                ),
                            },
                        ],
                    },
                ]}
            />

            <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
                <TableToolbar
                    items={folderBackAction ? [] : LIBRARY_TABS}
                    active={kind}
                    onChange={(next) =>
                        router.push(
                            next === "files" ? "/library" : "/library/templates",
                        )
                    }
                    leading={
                        folderBackAction ? (
                            <TabPillButtonUI onClick={folderBackAction} className="pl-2">
                                <ChevronLeft className="h-3.5 w-3.5" />
                                Back
                            </TabPillButtonUI>
                        ) : undefined
                    }
                    actions={
                        <>
                            {selectionActions && (
                                <SelectionActionsMenu renderItems={selectionActions.renderMenuItems} />
                            )}
                            <TabPillButtonUI
                                onClick={createFolderAction ?? undefined}
                                disabled={!createFolderAction || loading}
                            >
                                <Plus className="h-3.5 w-3.5" />
                                <span className="hidden sm:inline">Folder</span>
                            </TabPillButtonUI>
                        </>
                    }
                />
                <DocTable
                    onSelectionActionsChange={setSelectionActions}
                    key={`${identity}:${kind}`}
                    scopeKey={`${identity}:${kind}`}
                    documents={collection?.documents ?? []}
                    setDocuments={setDocuments}
                    folders={collection?.folders ?? []}
                    setFolders={setFolders}
                    loading={loading}
                    search={search}
                    operations={operations}
                    emptyStateTitle={title}
                    filesOnDisk={kind === "files"}
                    emptyStateSecondaryAction={
                        kind === "templates"
                            ? presetsEmptyStateAction
                            : undefined
                    }
                    onAddDocumentsActionChange={handleAddDocumentsActionChange}
                    onUploadFolderActionChange={
                        handleUploadFolderActionChange
                    }
          onCreateFolderActionChange={handleCreateFolderActionChange}
                    onFolderViewBackActionChange={handleFolderBackActionChange}
                    onFolderViewChange={handleFolderViewChange}
                    folderViewId={folderId}
                    onFolderViewIdChange={handleFolderViewIdChange}
                    onExpandFolder={handleExpandFolder}
                    documentsHasMoreByLevel={documentsHasMoreByKind[kind]}
          loadingMoreDocumentsByLevel={loadingMoreDocumentsByKind[kind]}
                    onLoadMoreDocuments={handleLoadMoreDocuments}
          serverDocuments={serverDocuments}
          serverQueryLoading={serverQueryLoading}
          serverQueryHasMore={serverQueryHasMore}
          serverQueryLoadingMore={serverQueryLoadingMore}
          onLoadMoreServerDocuments={handleLoadMoreServerDocuments}
          onServerQueryChange={handleServerQueryChange}
          onSelectAllMatching={handleSelectAllMatching}
          documentTypeOptions={documentTypeOptions.map((fileType) => ({
            value: fileType,
            label: fileType.toUpperCase(),
          }))}
          autoLoadOnScroll
                    enableHeaderFilters
                    defaultSort={{ key: "updated", direction: "desc" }}
                    // The library is the caller's own shelf: there is no
                    // project, so no project role. Stated rather than left
                    // implicit, so a surface that DOES have a role and forgot
                    // to pass it stands out instead of silently opening.
                    canDo={NO_ROLE_MODEL}
                />
            </div>
        </OpenPage>
    );
}
