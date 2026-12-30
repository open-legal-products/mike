// Review-lifecycle services for the tabular module: the review record itself
// (list, create, detail, people, patch, delete) plus the row/cell scaffolding
// behind it — building a review's rows from its selected documents (grouped
// per document or per folder), rebuilding them when the selection changes, and
// reconciling the cell grid to the active column set.

import { reviewCellSnapshot } from "./tabular.cellSnapshots";
import { recordAudit } from "../../lib/audit";
import { chunkArray } from "../../lib/arrays";
import { mutateInBatches, selectAllByKey, selectInBatches } from "../../lib/batchedQuery";
import { walkFolderGraph } from "../../lib/folderTree";
import type { TabularReviewHistoryStatus } from "@mike/contracts";
import {
    checkProjectAccess,
    creatorScopedAllowed,
    ensureReviewAccess,
    filterAccessibleDocumentIds,
    normalizeEmail,
    resolveContentOrgId,
    resolveStandaloneOrgId,
} from "../../lib/access";
import { teamOrgIdOf } from "../../lib/personalOrgs";
import {
    DOCUMENT_WORKSPACE_MISMATCH_CODE,
    DOCUMENT_WORKSPACE_MISMATCH_DETAIL,
    findDocumentsOutsideWorkspace,
} from "../../lib/documentWorkspace";
import { can, canDeleteTabularReview, type ProjectRole } from "../../lib/permissions";
import { loadCreatorProfiles, loadProfileUsersByEmail } from "../../lib/userLookup";
import { type WorkspaceFilter } from "../../lib/workspace";
import {
    deleteContentGrant,
    listContentGrants,
    upsertContentGrant,
    type ContentAccessGrant,
} from "../../lib/contentAccess";
import {
    listContentPeople,
    type ResourcePeopleResult,
} from "../../lib/resourcePeople";
import { attachActiveVersionPaths } from "../../lib/documentVersions";
import { TABULAR_MODEL_REQUIRED_DETAIL } from "../../lib/modelSelection";
import { failure, internalFailure } from "../../lib/serviceResult";
import {
    buildTabularReviewIdsOverviewRpcArgs,
    buildTabularReviewsOverviewRpcArgs,
    type TabularReviewScope,
} from "./tabular.overview";
import {
    fetchSourceDocuments,
    filterReadableReviewRows,
    loadReviewCells,
    loadReviewRows,
    type ReviewRow,
    type SourceDocument,
} from "./tabular.rows";
import {
    isReviewGenerationRunning,
    modelFailure,
    parseCellContent,
    statusFailure,
    validateSelectedModel,
    type Column,
    type Db,
    type TabularFailure,
    type TabularResult,
} from "./tabular.shared";
import { dbRefusalKind } from "../../lib/dbRefusal";

export type DocumentGrouping = "document" | "folder";

export function normalizeGrouping(value: unknown): DocumentGrouping {
    return value === "folder" ? "folder" : "document";
}

function buildFolderPathMap(
    folders: {
        id: string;
        name: string;
        parent_folder_id: string | null;
    }[],
): Map<string, string> {
    const byId = new Map(folders.map((folder) => [folder.id, folder]));
    const paths = new Map<string, string>();
    const resolve = (id: string): string => {
        const existing = paths.get(id);
        if (existing) return existing;
        const folder = byId.get(id);
        if (!folder) return "Unknown folder";
        const path = folder.parent_folder_id
            ? `${resolve(folder.parent_folder_id)} / ${folder.name}`
            : folder.name;
        paths.set(id, path);
        return path;
    };
    for (const folder of folders) resolve(folder.id);
    return paths;
}

type FolderRow = {
    id: string;
    name: string;
    parent_folder_id: string | null;
    project_id?: string | null;
};

/**
 * Path labels for the folders `docs` sit in. Only those folders and their
 * ancestors are read (one batched round trip per tree level), not every
 * folder of every source project and the caller's whole library. The scope
 * is unchanged: project folders must belong to a source document's project,
 * library folders to the caller.
 */
async function getFolderPathMaps(
    db: Db,
    userId: string,
    docs: SourceDocument[],
): Promise<{
    project: Map<string, string>;
    library: Map<string, string>;
}> {
    const projectIds = new Set(
        docs.map((doc) => doc.project_id).filter((id): id is string => !!id),
    );
    const [projectFolders, libraryFolders] = await Promise.all([
        walkFolderGraph<FolderRow>(
            docs.filter((doc) => doc.project_id).map((doc) => doc.folder_id),
            async (ids) =>
                (
                    await selectInBatches<FolderRow>("project folder paths", ids, (batch) =>
                        db
                            .from("project_subfolders")
                            .select("id, name, parent_folder_id, project_id")
                            .in("id", batch),
                    )
                ).filter((folder) => projectIds.has(folder.project_id ?? "")),
            (folder) => [folder.parent_folder_id],
        ),
        walkFolderGraph<FolderRow>(
            docs.map((doc) => doc.library_folder_id),
            (ids) =>
                selectInBatches<FolderRow>("library folder paths", ids, (batch) =>
                    db
                        .from("library_folders")
                        .select("id, name, parent_folder_id")
                        .eq("user_id", userId)
                        .in("id", batch),
                ),
            (folder) => [folder.parent_folder_id],
        ),
    ]);
    return {
        project: buildFolderPathMap(projectFolders),
        library: buildFolderPathMap(libraryFolders),
    };
}

type RowInput = {
    label: string;
    row_type: "document" | "folder";
    folder_id: string | null;
    library_folder_id: string | null;
    document_id: string | null;
    sourceIds: string[];
};

/** The row a document belongs to under `grouping`: its folder's, or its own. */
function rowKeyOf(
    grouping: DocumentGrouping,
    item: { id?: string; folder_id?: string | null; library_folder_id?: string | null },
    documentId: string | null,
): string {
    if (grouping === "folder" && item.folder_id) return `project:${item.folder_id}`;
    if (grouping === "folder" && item.library_folder_id)
        return `library:${item.library_folder_id}`;
    return `document:${documentId}`;
}

/** Group fetched documents into row inputs (one per document or folder). */
async function buildRowInputs(
    db: Db,
    userId: string,
    docs: SourceDocument[],
    grouping: DocumentGrouping,
): Promise<RowInput[]> {
    const groups = new Map<string, SourceDocument[]>();
    for (const doc of docs) {
        const key = rowKeyOf(grouping, doc, doc.id);
        const group = groups.get(key);
        if (group) group.push(doc);
        else groups.set(key, [doc]);
    }
    const needsPaths = [...groups.keys()].some((key) => !key.startsWith("document:"));
    const folderPaths = needsPaths
        ? await getFolderPathMaps(db, userId, docs)
        : { project: new Map<string, string>(), library: new Map<string, string>() };
    const inputs: RowInput[] = [];
    for (const [key, group] of groups) {
        const [first] = group;
        if (key.startsWith("document:")) {
            inputs.push({
                label: first.filename,
                row_type: "document",
                folder_id: null,
                library_folder_id: null,
                document_id: first.id,
                sourceIds: [first.id],
            });
            continue;
        }
        const folder_id = key.startsWith("project:") ? first.folder_id ?? null : null;
        const library_folder_id = folder_id ? null : first.library_folder_id ?? null;
        const label = folder_id
            ? folderPaths.project.get(folder_id)
            : library_folder_id
              ? folderPaths.library.get(library_folder_id)
              : null;
        inputs.push({
            label: label ?? "Unknown folder",
            row_type: "folder",
            folder_id,
            library_folder_id,
            document_id: null,
            sourceIds: group.map((doc) => doc.id),
        });
    }
    return inputs;
}

/** Insert rows (at the given sort positions), their sources and pending cells. */
async function insertRows(
    db: Db,
    reviewId: string,
    inputs: { input: RowInput; sort_index: number }[],
    columns: Column[],
): Promise<void> {
    if (inputs.length === 0) return;
    const { data, error } = await db
        .from("tabular_review_rows")
        .insert(
            inputs.map(({ input, sort_index }) => ({
                review_id: reviewId,
                label: input.label,
                row_type: input.row_type,
                folder_id: input.folder_id,
                library_folder_id: input.library_folder_id,
                document_id: input.document_id,
                sort_index,
            })),
        )
        .select("*");
    if (error) throw new Error(error.message);
    const inputBySortIndex = new Map(inputs.map((entry) => [entry.sort_index, entry.input]));
    const rows = (data ?? []) as ReviewRow[];
    const sources = rows.flatMap((row) =>
        (inputBySortIndex.get(row.sort_index)?.sourceIds ?? []).map(
            (document_id, sort_index) => ({
                row_id: row.id,
                document_id,
                sort_index,
            }),
        ),
    );
    if (sources.length) {
        const { error: sourceError } = await db
            .from("tabular_review_row_sources")
            .insert(sources);
        if (sourceError) throw new Error(sourceError.message);
    }
    const cells = rows.flatMap((row) =>
        columns.map((column) => ({
            review_id: reviewId,
            row_id: row.id,
            document_id: row.document_id,
            column_index: column.index,
            status: "pending",
        })),
    );
    if (cells.length) {
        const { error: cellError } = await db
            .from("tabular_cells")
            .insert(cells);
        if (cellError) throw new Error(cellError.message);
    }
}

export async function createRowsForReview(
    db: Db,
    reviewId: string,
    userId: string,
    documentIds: string[],
    columns: Column[],
    grouping: DocumentGrouping,
): Promise<void> {
    const docs = await fetchSourceDocuments(db, documentIds);
    const inputs = await buildRowInputs(db, userId, docs, grouping);
    inputs.sort((a, b) => a.label.localeCompare(b.label));
    await insertRows(
        db,
        reviewId,
        inputs.map((input, sort_index) => ({ input, sort_index })),
        columns,
    );
}

/** Delete every row and build them again: only for a grouping change. */
export async function rebuildRowsForReview(
    db: Db,
    reviewId: string,
    userId: string,
    documentIds: string[],
    columns: Column[],
    grouping: DocumentGrouping,
): Promise<void> {
    const { error } = await db
        .from("tabular_review_rows")
        .delete()
        .eq("review_id", reviewId);
    if (error) throw new Error(error.message);
    await createRowsForReview(
        db,
        reviewId,
        userId,
        documentIds,
        columns,
        grouping,
    );
}

/**
 * Apply a change to a review's document set without touching unaffected
 * rows. Deleting a row cascades to its cells (tabular_cells.row_id is ON
 * DELETE CASCADE), so the old delete-everything rebuild threw away every
 * finished — paid-for — answer whenever one document was added or removed.
 * Here a row is kept only when its group is unchanged: the same documents
 * would form it today. Under document grouping that is "its document is
 * still selected". Under folder grouping it is compared against the
 * documents' CURRENT folders, not just the selection: a document that moved
 * folders since the row was built changes both its old and its new group,
 * whether or not the selection change touched them. Every other row is
 * rebuilt (its cells start over), and rows are renumbered by label exactly
 * as a rebuild would order them.
 */
export async function syncRowsForDocumentChange(
    db: Db,
    reviewId: string,
    userId: string,
    documentIds: string[],
    columns: Column[],
    grouping: DocumentGrouping,
): Promise<void> {
    const next = new Set(documentIds);
    const rows = await loadReviewRows(db, reviewId);
    const rowKey = (row: ReviewRow) => {
        if (row.row_type !== "folder")
            return `document:${row.source_document_ids?.[0] ?? row.document_id}`;
        // A folder row whose folder was deleted (folder_id set null) matches
        // no current group, so it is rebuilt from its documents.
        const key = rowKeyOf("folder", row, null);
        return key === "document:null" ? `row:${row.id}` : key;
    };
    const kept = new Map<string, ReviewRow>();
    const dropped: ReviewRow[] = [];
    let docs: SourceDocument[];
    if (grouping === "folder") {
        // One batched read of every selected document's current folder; the
        // groups are derived once and each row is compared with its group.
        docs = await fetchSourceDocuments(db, [...next]);
        const members = new Map<string, Set<string>>();
        for (const doc of docs) {
            const key = rowKeyOf(grouping, doc, doc.id);
            const group = members.get(key);
            if (group) group.add(doc.id);
            else members.set(key, new Set([doc.id]));
        }
        for (const row of rows) {
            const key = rowKey(row);
            const sources = new Set(row.source_document_ids ?? []);
            const group = members.get(key);
            const unchanged =
                !!group &&
                !kept.has(key) &&
                group.size === sources.size &&
                [...group].every((id) => sources.has(id));
            if (unchanged) kept.set(key, row);
            else dropped.push(row);
        }
        docs = docs.filter((doc) => !kept.has(rowKeyOf(grouping, doc, doc.id)));
    } else {
        for (const row of rows) {
            const sources = row.source_document_ids ?? [];
            const intact = sources.length > 0 && sources.every((id) => next.has(id));
            if (intact && !kept.has(rowKey(row))) kept.set(rowKey(row), row);
            else dropped.push(row);
        }
        const covered = new Set([...kept.values()].flatMap((row) => row.source_document_ids ?? []));
        docs = await fetchSourceDocuments(
            db,
            [...next].filter((id) => !covered.has(id)),
        );
    }

    // Every read (folder labels included) happens before the first write: a
    // failure here must leave the grid as it was, not with rows deleted
    // (their finished cells cascading away) and nothing inserted.
    const inputs = await buildRowInputs(db, userId, docs, grouping);

    await mutateInBatches(
        "review row delete",
        dropped.map((row) => row.id),
        (batch) =>
            db
                .from("tabular_review_rows")
                .delete()
                .eq("review_id", reviewId)
                .in("id", batch),
    );
    const order = [
        ...[...kept.values()].map((row) => ({ label: row.label, row, input: null as RowInput | null })),
        ...inputs.map((input) => ({ label: input.label, row: null as ReviewRow | null, input })),
    ].sort((a, b) => a.label.localeCompare(b.label));
    await insertRows(
        db,
        reviewId,
        order.flatMap((entry, sort_index) =>
            entry.input ? [{ input: entry.input, sort_index }] : [],
        ),
        columns,
    );
    // Renumber only kept rows whose position moved; one call per page. Only
    // sort_index changes, so a caller acting as the user needs no more than
    // the right to reorder rows (reorder_tabular_review_rows runs under the
    // caller's own row-level security).
    const moved = order.flatMap((entry, sort_index) =>
        !entry.row || entry.row.sort_index === sort_index
            ? []
            : [{ id: entry.row.id, sort_index }],
    );
    for (const batch of chunkArray(moved, 500)) {
        const { error } = await db.rpc("reorder_tabular_review_rows", {
            p_review_id: reviewId,
            p_rows: batch,
        });
        if (error) throw new Error(error.message);
    }
}

export async function syncCellsForReviewRows(
    db: Db,
    reviewId: string,
    columns: Column[],
): Promise<void> {
    // Both reads are paged: a truncated cell read made every cell past the
    // first max_rows look missing, and the insert below then duplicated it.
    const rows = await selectAllByKey<{ id: string; document_id: string | null }>("review rows", () =>
              db
                .from("tabular_review_rows")
                .select("id,document_id")
                .eq("review_id", reviewId));
    const cells = await loadReviewCells<{ id: string; row_id: string; column_index: number }>(
        db,
        reviewId,
        "id,row_id,column_index",
    );

    const activeColumnIndexes = new Set(columns.map((column) => column.index));
    await mutateInBatches(
        "stale review cell delete",
        cells
            .filter((cell) => !activeColumnIndexes.has(cell.column_index))
            .map((cell) => cell.id),
        (batch) => db.from("tabular_cells").delete().in("id", batch),
    );

    const existingKeys = new Set(
        cells
            .filter((cell) => activeColumnIndexes.has(cell.column_index))
            .map((cell) => `${cell.row_id}:${cell.column_index}`),
    );
    const missingCells = rows.flatMap((row) =>
        columns
            .filter((column) => !existingKeys.has(`${row.id}:${column.index}`))
            .map((column) => ({
                review_id: reviewId,
                row_id: row.id,
                document_id: row.document_id,
                column_index: column.index,
                status: "pending",
            })),
    );
    if (missingCells.length) {
        const { error } = await db.from("tabular_cells").insert(missingCells);
        if (error) throw new Error(error.message);
    }
}

// ---------------------------------------------------------------------------
// Review CRUD
// ---------------------------------------------------------------------------
//
// The endpoints below own the review record itself: the two overview listings,
// create, detail, the people roster, patch and delete. Each takes an explicit
// `db` and returns a typed result; the route only maps that result onto a
// status code.

export async function getTabularReviewHistoryStatuses(
    db: Db,
    userId: string,
    userEmail: string | undefined,
    reviewIds: string[],
): Promise<TabularResult<TabularReviewHistoryStatus[]>> {
    const { data, error } = await db.rpc("get_tabular_review_history_status", {
        p_user_id: userId,
        p_user_email: userEmail?.trim().toLowerCase() ?? null,
        p_review_ids: reviewIds,
    });
    if (error) return internalFailure(error);
    return { ok: true, data: data ?? [] };
}

export type ListReviewsFilters = {
    userId: string;
    userEmail: string | undefined;
    projectIdFilter: string | null;
    scope: TabularReviewScope;
    pagination: { limit: number; offset: number };
    searchTerm: string | null;
    sort: { key: string; direction: string };
    workspace?: WorkspaceFilter;
    includeStatus?: boolean;
    ownerUserIdFilter?: string | null;
};

export async function listTabularReviews(
    db: Db,
    filters: ListReviewsFilters,
): Promise<TabularResult<unknown[]>> {
    const rpcArgs = buildTabularReviewsOverviewRpcArgs(filters);
    const { data, error } = await db.rpc(
        "get_tabular_reviews_overview",
        rpcArgs,
    );
    if (error) return internalFailure(error);
    const reviews = (data ?? []) as {
        id: string;
        project_id?: string | null;
        project_name?: string | null;
        user_id?: string | null;
        owner_display_name?: string | null;
        owner_profile_photo?: string | null;
    }[];
    // Both review lists show a Creator column with each creator's name and photo.
    const profileByUserId = await loadCreatorProfiles(db, reviews);
    for (const review of reviews) {
        if (!review.user_id) continue;
        const profile = profileByUserId.get(review.user_id);
        review.owner_display_name = profile?.display_name ?? null;
        review.owner_profile_photo = profile?.profile_photo ?? null;
    }
    if (filters.includeStatus && reviews.length) {
        // Only resolve projects from this authorized page, including those
        // outside the sidebar's independently paginated Recent Projects list.
        const projectIds = [...new Set(reviews.flatMap(review => review.project_id ? [review.project_id] : []))];
        if (projectIds.length) {
            const { data: projects, error: projectError } = await db
                .from("projects")
                .select("id, name")
                .in("id", projectIds);
            if (projectError) return internalFailure(projectError);
            const names = new Map((projects ?? []).map(project => [project.id, project.name]));
            for (const review of reviews) {
                review.project_name = review.project_id ? names.get(review.project_id) ?? null : null;
            }
        }
        const result = await getTabularReviewHistoryStatuses(
            db, filters.userId, filters.userEmail, reviews.map(review => review.id),
        );
        if (!result.ok) return result;
        const byId = new Map(result.data.map(status => [status.id, status]));
        return { ok: true, data: reviews.map(review => ({ ...review, ...byId.get(review.id) })) };
    }
    return { ok: true, data: reviews };
}

export type ReviewCreator = {
    user_id: string;
    display_name: string | null;
    email: null;
    profile_photo: string | null;
};

/**
 * Everyone who created a review in a project, for its Creator filter. Every
 * project review inherits the project's access, so a caller who can open the
 * project can see each of these rows and therefore who made them.
 */
export async function listProjectReviewCreators(
    db: Db,
    args: { projectId: string; userId: string; userEmail: string | undefined },
): Promise<TabularResult<ReviewCreator[]>> {
    const access = await checkProjectAccess(
        args.projectId,
        args.userId,
        args.userEmail,
        db,
    );
    if (!access.ok) return failure("not_found", "Project not found");
    const { data, error } = await db
        .from("tabular_reviews")
        .select("user_id")
        .eq("project_id", args.projectId)
        .not("user_id", "is", null);
    if (error) return internalFailure(error);
    const rows = (data ?? []) as { user_id: string }[];
    const profileByUserId = await loadCreatorProfiles(db, rows);
    const creators = [...new Set(rows.map((row) => row.user_id))].map(
        (userId) => ({
            user_id: userId,
            display_name: profileByUserId.get(userId)?.display_name ?? null,
            email: null,
            profile_photo: profileByUserId.get(userId)?.profile_photo ?? null,
        }),
    );
    return { ok: true, data: creators };
}

// PostgREST enforces its own row cap on every RPC response (db-max-rows),
// independent of anything the caller asks for, and truncates silently
// (206 + a shorter array, no error) rather than failing. So this pages through
// the RPC itself — server-side, same-datacenter round trips — until a page
// comes back empty, rather than trusting one call to return everything.
const TABULAR_REVIEW_IDS_PAGE_SIZE = 1000;
const TABULAR_REVIEW_IDS_MAX_PAGES = 200; // guards a runaway loop, not a product limit

export type ReviewIdRow = { id: string; user_id: string };

export async function listTabularReviewIds(
    db: Db,
    filters: {
        userId: string;
        userEmail: string | undefined;
        projectIdFilter: string | null;
        scope: TabularReviewScope;
        searchTerm: string | null;
        workspace?: WorkspaceFilter;
        ownerUserIdFilter?: string | null;
    },
): Promise<TabularResult<ReviewIdRow[]>> {
    const ids: ReviewIdRow[] = [];
    let offset = 0;
    for (let page = 0; page < TABULAR_REVIEW_IDS_MAX_PAGES; page++) {
        const rpcArgs = buildTabularReviewIdsOverviewRpcArgs({
            ...filters,
            pagination: { limit: TABULAR_REVIEW_IDS_PAGE_SIZE, offset },
        });
        const { data, error } = await db.rpc(
            "get_tabular_review_ids_overview",
            rpcArgs,
        );
        if (error) return internalFailure(error);

        const rows = (data ?? []) as ReviewIdRow[];
        if (rows.length === 0) break;
        ids.push(...rows);
        offset += rows.length;
    }
    return { ok: true, data: ids };
}

export type CreateReviewInput = {
    userId: string;
    userEmail: string | undefined;
    title?: string;
    document_ids: string[];
    columns_config: { index: number; name: string; prompt: string }[];
    skill_id?: string;
    project_id?: string;
    org_id?: unknown;
    document_grouping?: DocumentGrouping;
    model?: unknown;
};

/** Create an authorized review, returning lookup failures before any review is saved. */
export async function createTabularReview(
    db: Db,
    input: CreateReviewInput,
): Promise<TabularResult<Record<string, unknown>>> {
    const {
        userId,
        userEmail,
        title,
        document_ids,
        columns_config,
        skill_id,
        project_id,
        org_id,
        document_grouping,
        model,
    } = input;

    if (typeof model !== "string" || !model.trim()) {
        return statusFailure(400, {
            code: "model_required",
            detail: TABULAR_MODEL_REQUIRED_DETAIL,
        });
    }

    // The project is checked before the model: it decides whose keys the
    // review runs on (its organization's, when it has one).
    let projectOrgId: string | null = null;
    if (project_id) {
        // Creating a review inside a project contributes content to it.
        const access = await checkProjectAccess(
            project_id,
            userId,
            userEmail,
            db,
        );
        // A Viewer can open the project, so "not found" would be a lie; the
        // read-only tier gets a refusal that names itself.
        if (!access.ok) return failure("not_found", "Project not found");
        if (!can(access.projectRole, "content.edit"))
            return failure(
                "forbidden",
                "You do not have permission to write in this project.",
            );
        projectOrgId = access.project.org_id ?? null;
    }

    // A review started on its own belongs to the workspace it was started
    // in: the organization the client names, or Personal when it names none.
    // Inside a project the project decides, and `org_id` is not consulted.
    let standaloneOrgId: string | null = null;
    if (!project_id) {
        const standalone = await resolveStandaloneOrgId(db, {
            userId,
            orgId: org_id,
        });
        if (!standalone.ok) return failure("validation", standalone.detail);
        standaloneOrgId = standalone.orgId;
    }

    const selectedModel = await validateSelectedModel(
        model,
        userId,
        db,
        project_id ? projectOrgId : standaloneOrgId,
    );
    if (!selectedModel.ok) return modelFailure(selectedModel);
    let allowedDocumentIds: string[];
    try {
        allowedDocumentIds = Array.isArray(document_ids)
            ? await filterAccessibleDocumentIds(document_ids, userId, userEmail, db)
            : [];
    } catch (error) {
        return internalFailure(error);
    }
    const grouping = normalizeGrouping(document_grouping);
    // Project reviews inherit their project's organization as tenant
    // provenance.
    const resolvedOrg = project_id
        ? await resolveContentOrgId(db, { projectId: project_id })
        : ({ ok: true, orgId: standaloneOrgId } as const);
    if (!resolvedOrg.ok) return internalFailure(resolvedOrg.detail);
    // A review is built from documents in its own workspace. Refused rather
    // than dropped: a review that quietly came out with fewer rows than were
    // chosen would look like a fault.
    try {
        const outside = await findDocumentsOutsideWorkspace(
            db,
            allowedDocumentIds,
            resolvedOrg.orgId,
        );
        if (outside.length > 0)
            return failure(
                "validation",
                DOCUMENT_WORKSPACE_MISMATCH_DETAIL,
                DOCUMENT_WORKSPACE_MISMATCH_CODE,
            );
    } catch (error) {
        return internalFailure(error);
    }
    const { data: review, error } = await db
        .from("tabular_reviews")
        .insert({
            user_id: userId,
            title: title ?? null,
            model: selectedModel.model,
            columns_config,
            document_ids: allowedDocumentIds,
            project_id: project_id ?? null,
            skill_id: skill_id ?? null,
            document_grouping: grouping,
            org_id: resolvedOrg.orgId,
        })
        .select("*")
        .single();
    if (error || !review)
        return internalFailure(
            error ?? new Error("Review create returned no data"),
        );

    try {
        await createRowsForReview(
            db,
            review.id,
            userId,
            allowedDocumentIds,
            columns_config,
            grouping,
        );
    } catch (rowsError) {
        await db.from("tabular_reviews").delete().eq("id", review.id);
        return internalFailure(rowsError);
    }

    void recordAudit(db, {
        userId,
        userEmail,
        action: "tabular.created",
        orgId: resolvedOrg.orgId,
        title: (review as { title?: string | null }).title ?? null,
        surface: "tabular",
        projectId: project_id ?? null,
        reviewId: (review as { id: string }).id,
        model: selectedModel.model,
    });
    return {
        ok: true,
        data: {
            ...(review as Record<string, unknown>),
            is_owner: true,
            access_role: "owner",
        },
    };
}

export type ReviewDetail = {
    review: Record<string, unknown>;
    cells: Record<string, unknown>[];
    cell_revision?: string;
    removed_cell_ids?: string[];
    rows: ReviewRow[];
    documents: Record<string, unknown>[];
};

/** Load an accessible review with rows, cells and metadata limited to readable sources. */
export async function getTabularReviewDetail(
    db: Db,
    args: { reviewId: string; userId: string; userEmail: string | undefined; cellRevision?: string },
): Promise<TabularResult<ReviewDetail>> {
    const { reviewId, userId, userEmail } = args;

    const { data: review, error } = await db
        .from("tabular_reviews")
        .select("*")
        .eq("id", reviewId)
        .single();
    if (error || !review) return failure("not_found", "Review not found");
    const access = await ensureReviewAccess(review, userId, userEmail, db);
    if (!access.ok) return failure("not_found", "Review not found");

    let allRows: ReviewRow[];
    try {
        allRows = await loadReviewRows(db, reviewId);
    } catch (loadError) {
        return internalFailure(loadError);
    }
    const allRowDocIds = allRows.flatMap(
        (row) => row.source_document_ids ?? [],
    );
    const allDocIds = Array.isArray(review.document_ids)
        ? (review.document_ids as string[])
        : allRowDocIds;
    // Review access says who may open the grid, not whose documents they may
    // read. Rows, cells, and document metadata are narrowed to the caller's
    // own document access (see filterReadableReviewRows).
    let rows: ReviewRow[];
    let readableDocumentIds: Set<string>;
    try {
        ({ rows, readableDocumentIds } = await filterReadableReviewRows(
            db,
            allRows,
            allDocIds,
            userId,
            userEmail,
        ));
    } catch (lookupError) {
        return internalFailure(lookupError);
    }
    const visibleRowIds = new Set(rows.map((row) => row.id));
    let snapshot: Awaited<ReturnType<typeof reviewCellSnapshot>>;
    try {
        snapshot = await reviewCellSnapshot(db, reviewId, userId, visibleRowIds, args.cellRevision);
    } catch (error) {
        return internalFailure(error);
    }
    const docIds = allDocIds.filter((id) => readableDocumentIds.has(id));
    // Only how many: the reader learns that the review holds documents they
    // cannot open, never which. Counted from row sources, which a deleted
    // document leaves, rather than document_ids, which keeps it.
    const hiddenDocumentCount = new Set(
        allRowDocIds.filter((id) => !readableDocumentIds.has(id)),
    ).size;
    const docs: {
        id: string;
        current_version_id?: string | null;
    }[] = [];
    for (const batch of chunkArray([...new Set(docIds)], 50)) {
        const { data, error: documentError } = await db
            .from("documents")
            .select("*")
            .in("id", batch);
        if (documentError) return internalFailure(documentError);
        const batchDocs = data ?? [];
        await attachActiveVersionPaths(db, batchDocs);
        docs.push(...batchDocs);
    }
    const clientReview = { ...review };
    delete clientReview.active_generation_id;
    delete clientReview.generation_lease_expires_at;

    return {
        ok: true,
        data: {
            review: {
                ...clientReview,
                is_owner: access.isCreator,
                access_role: access.projectRole,
                is_running: isReviewGenerationRunning(review),
                hidden_document_count: hiddenDocumentCount,
            },
            ...snapshot,
            cells: snapshot.cells
                .map((cell) => ({
                    ...cell,
                    content: parseCellContent(cell.content),
                })),
            rows,
            documents: docs as unknown as Record<string, unknown>[],
        },
    };
}

/** A review row as the access/people endpoints need it. */
type ReviewAccessRow = {
    id: string;
    user_id: string | null;
    project_id: string | null;
    org_id?: string | null;
};

export type ReviewPeople = Extract<ResourcePeopleResult, { ok: true }>;

export async function getTabularReviewPeople(
    db: Db,
    args: { reviewId: string; userId: string; userEmail: string | undefined },
): Promise<TabularResult<ReviewPeople>> {
    const { reviewId, userId, userEmail } = args;

    const { data: review } = await db
        .from("tabular_reviews")
        .select("id, user_id, project_id, org_id")
        .eq("id", reviewId)
        .single();
    if (!review) return failure("not_found", "Review not found");
    const access = await ensureReviewAccess(review, userId, userEmail, db);
    if (!access.ok) return failure("not_found", "Review not found");

    const people = await listContentPeople(
        db,
        "tabular_review",
        review as ReviewAccessRow,
        userId,
    );
    if (!people.ok) return internalFailure(people.detail);
    return { ok: true, data: people };
}

// ---------------------------------------------------------------------------
// Direct access grants
// ---------------------------------------------------------------------------
//
// The trio behind GET/POST /:reviewId/access and DELETE
// /:reviewId/access/:email. All three share one preamble — load the review,
// derive the caller's role, and refuse anyone below `access.manage` — so it
// lives in a helper rather than being restated (and drifting) three times.

export type ReviewAccessSummary = {
    scope: "project" | "direct";
    inherited_from_project_id?: string;
    org_id: string | null;
    access_role: ProjectRole;
    grants: ContentAccessGrant[];
};

async function ensureReviewAccessManager(
    db: Db,
    args: { reviewId: string; userId: string; userEmail: string | undefined },
): Promise<
    | { ok: true; review: ReviewAccessRow; projectRole: ProjectRole }
    | TabularFailure
> {
    const { data: review } = await db
        .from("tabular_reviews")
        .select("id, user_id, project_id, org_id")
        .eq("id", args.reviewId)
        .maybeSingle();
    if (!review) return failure("not_found", "Review not found");
    const access = await ensureReviewAccess(
        review,
        args.userId,
        args.userEmail,
        db,
    );
    if (!access.ok) return failure("not_found", "Review not found");
    if (!can(access.projectRole, "access.manage"))
        return failure(
            "forbidden",
            "Only a review owner can change who has access.",
        );
    return {
        ok: true,
        review: review as ReviewAccessRow,
        projectRole: access.projectRole,
    };
}

/** Role-aware direct grants, admin-only. */
export async function getTabularReviewAccess(
    db: Db,
    args: { reviewId: string; userId: string; userEmail: string | undefined },
): Promise<TabularResult<ReviewAccessSummary>> {
    const gate = await ensureReviewAccessManager(db, args);
    if (!gate.ok) return gate;
    const { review, projectRole } = gate;
    if (review.project_id)
        return {
            ok: true,
            data: {
                scope: "project",
                inherited_from_project_id: review.project_id,
                org_id: review.org_id ?? null,
                access_role: projectRole,
                grants: [],
            },
        };
    const listed = await listContentGrants(db, "tabular_review", args.reviewId, args.userId);
    if (!listed.ok) return internalFailure(listed.detail);
    return {
        ok: true,
        data: {
            scope: "direct",
            // The organization whose members it can be shared with, or null
            // for a personal review, which can be shared with anyone.
            org_id: await teamOrgIdOf(db, review.org_id),
            access_role: projectRole,
            grants: listed.grants,
        },
    };
}

/** Grant or re-role one recipient on a standalone review. */
export async function grantTabularReviewAccess(
    db: Db,
    args: {
        reviewId: string;
        userId: string;
        userEmail: string | undefined;
        email: unknown;
        role: unknown;
    },
): Promise<TabularResult<ContentAccessGrant>> {
    const gate = await ensureReviewAccessManager(db, args);
    if (!gate.ok) return gate;
    if (gate.review.project_id)
        return failure(
            "conflict",
            "Project-owned reviews inherit access from their project.",
            "access_inherited",
        );
    const email = normalizeEmail(
        typeof args.email === "string" ? args.email : null,
    );
    if (email && normalizeEmail(args.userEmail) === email)
        return failure(
            "validation",
            "You cannot share a tabular review with yourself.",
        );
    if (args.role === "deny")
        return failure(
            "validation",
            "Deny is only available for organization members",
        );
    const { userById } = await loadProfileUsersByEmail(db, {
        userIds: gate.review.user_id ? [gate.review.user_id] : [],
        emails: [],
    });
    const result = await upsertContentGrant(db, {
        kind: "tabular_review",
        resourceId: args.reviewId,
        email: args.email,
        role: args.role,
        createdBy: args.userId,
        orgId: await teamOrgIdOf(db, gate.review.org_id),
        creatorEmail: gate.review.user_id
            ? userById.get(gate.review.user_id)?.email
            : null,
    });
    if (!result.ok) {
        if (result.kind === "validation")
            return failure("validation", result.detail);
        return internalFailure(result.detail);
    }
    return { ok: true, data: result.grant };
}

/** Revoke one recipient's direct grant. */
export async function revokeTabularReviewAccess(
    db: Db,
    args: {
        reviewId: string;
        userId: string;
        userEmail: string | undefined;
        email: string;
    },
): Promise<TabularResult<null>> {
    const gate = await ensureReviewAccessManager(db, args);
    if (!gate.ok) return gate;
    if (gate.review.project_id)
        return failure(
            "conflict",
            "Project-owned reviews inherit access from their project.",
            "access_inherited",
        );
    const result = await deleteContentGrant(db, {
        kind: "tabular_review",
        resourceId: args.reviewId,
        email: args.email,
        actorId: args.userId,
    });
    if (!result.ok) return internalFailure(result.detail);
    if (!result.removed) return failure("not_found", "Access grant not found");
    return { ok: true, data: null };
}

/**
 * Apply authorized review settings while preserving sources hidden from editors.
 * Rebuild rows only for effective document-set or grouping changes, retaining
 * saved results for project moves and legacy duplicate-ID normalization.
 */
export async function updateTabularReview(
    db: Db,
    args: {
        reviewId: string;
        userId: string;
        userEmail: string | undefined;
        body: Record<string, unknown>;
    },
): Promise<TabularResult<Record<string, unknown>>> {
    const { reviewId, userId, userEmail, body } = args;

    if ("shared_with" in body)
        return failure(
            "validation",
            "shared_with is no longer supported; use the tabular review access endpoints.",
        );
    const updates: Record<string, unknown> = {};
    if (body.title != null) updates.title = body.title;
    const modelUpdateProvided = body.model !== undefined;
    const projectIdUpdateProvided = body.project_id !== undefined;
    const projectIdUpdate =
        body.project_id === null
            ? null
            : typeof body.project_id === "string" && body.project_id.trim()
              ? body.project_id.trim()
              : undefined;
    if (projectIdUpdateProvided && projectIdUpdate === undefined) {
        return failure(
            "validation",
            "project_id must be a non-empty string or null",
        );
    }
    updates.updated_at = new Date().toISOString();

    const { data: existingReview, error: reviewError } = await db
        .from("tabular_reviews")
        .select("*")
        .eq("id", reviewId)
        .single();
    if (reviewError || !existingReview)
        return failure("not_found", "Review not found");
    const access = await ensureReviewAccess(
        existingReview,
        userId,
        userEmail,
        db,
    );
    if (!access.ok) return failure("not_found", "Review not found");
    // Per-field gates, generalising #175's owner-only "settings" rule to
    // the role ladder. Title, document set and column set are content work
    // (member+): reshaping the grid destroys cells when narrowed, but so does
    // any other edit a member may already make. Sharing is admin-only — it
    // changes WHO can reach the review, which is a different kind of power.
    // Moving the review between projects stays with its creator.
    if (
        (body.title != null ||
            Array.isArray(body.document_ids) ||
            body.document_grouping != null ||
            modelUpdateProvided) &&
        !can(access.projectRole, "content.edit")
    ) {
        return failure(
            "forbidden",
            "Only a review editor can change review settings",
        );
    }
    if (modelUpdateProvided) {
        const selectedModel = await validateSelectedModel(
            body.model,
            userId,
            db,
            existingReview.org_id ?? null,
        );
        if (!selectedModel.ok) return modelFailure(selectedModel);
        updates.model = selectedModel.model;
    }
    if (body.columns_config != null) {
        if (!can(access.projectRole, "content.edit")) {
            return failure(
                "forbidden",
                "Only a review editor can change columns",
            );
        }
        updates.columns_config = body.columns_config;
    }
    if (body.document_grouping != null) {
        if (
            body.document_grouping !== "document" &&
            body.document_grouping !== "folder"
        ) {
            return failure(
                "validation",
                "document_grouping must be document or folder",
            );
        }
        updates.document_grouping = body.document_grouping;
    }
    if (Array.isArray(body.document_ids)) {
        const requestedIds = body.document_ids;
        if (requestedIds.some((id) => typeof id !== "string"))
            return failure("validation", "document_ids must contain only strings");
        const existingIds = (existingReview.document_ids ?? []) as string[];
        let readableIds: Set<string>;
        try {
            readableIds = new Set(await filterAccessibleDocumentIds(
                [...new Set([...existingIds, ...requestedIds as string[]])],
                userId,
                userEmail,
                db,
            ));
        } catch (error) {
            return internalFailure(error);
        }
        // Preserve sources hidden from a collaborating editor, even when the
        // picker only submits the documents that editor can see.
        // Sets, not nested includes(): document_ids has no cap, and the old
        // existing x requested scans were quadratic in the selection size.
        const requested = new Set(requestedIds as string[]);
        const existing = new Set(existingIds);
        updates.document_ids = [...new Set([
            ...existingIds.filter((id) => !readableIds.has(id) || requested.has(id)),
            ...(requestedIds as string[]).filter((id) => !existing.has(id) && readableIds.has(id)),
        ])];
    }
    if (projectIdUpdateProvided) {
        if (!creatorScopedAllowed(access, existingReview.user_id)) {
            return failure(
                "forbidden",
                "Only the review's creator can move a review",
            );
        }
        // Authorship is not standing. A creator whose role on the review's
        // current project was reduced to Viewer must not be able to pull the
        // review (cells, document list) out of that matter into personal
        // scope, so moving needs write access where the review lives now…
        if (!can(access.projectRole, "content.edit")) {
            return failure(
                "forbidden",
                "You do not have permission to move this review.",
            );
        }
        if (projectIdUpdate) {
            const projectAccess = await checkProjectAccess(
                projectIdUpdate,
                userId,
                userEmail,
                db,
            );
            if (!projectAccess.ok) {
                return failure("not_found", "Target project not found");
            }
            // …and where it is going: a move contributes the review to the
            // destination's members exactly as creating it there would, so it
            // takes the same content.edit gate as the create path.
            if (!can(projectAccess.projectRole, "content.edit")) {
                return failure(
                    "forbidden",
                    "You do not have permission to write in this project.",
                );
            }
        }
        updates.project_id = projectIdUpdate;
        // `tabular_reviews.org_id` is the organization the review belongs
        // to, read directly by the SQL access rule (review_access_role). In a
        // project it is a copy of the project's, so a move restamps it from
        // the destination.
        //
        // What belongs to a team organization stays in it. Taken out of its
        // project, such a review becomes a standalone review of the same
        // organization rather than its mover's personal property; and it
        // cannot be moved into a project somewhere else.
        const currentOrgId = await teamOrgIdOf(
            db,
            (existingReview.org_id as string | null | undefined) ?? null,
        );
        if (projectIdUpdate) {
            const movedOrg = await resolveContentOrgId(db, {
                projectId: projectIdUpdate,
            });
            if (!movedOrg.ok) return internalFailure(movedOrg.detail);
            if (currentOrgId && movedOrg.orgId !== currentOrgId)
                return failure(
                    "validation",
                    "This review belongs to an organization and can only be moved to a project in the same organization.",
                );
            updates.org_id = movedOrg.orgId;
        } else {
            updates.org_id = currentOrgId;
        }
    }

    // A review is built from documents in its own workspace. Documents it
    // already has are let through while it stays where it is — a review from
    // before this rule keeps working — but a move into another workspace
    // takes every document with it, so there all of them are looked at.
    if (Array.isArray(body.document_ids) || projectIdUpdateProvided) {
        try {
            const existingDocumentIds = (existingReview.document_ids ??
                []) as string[];
            const nextDocumentIds =
                (updates.document_ids as string[] | undefined) ??
                existingDocumentIds;
            const currentOrgId = await teamOrgIdOf(
                db,
                (existingReview.org_id as string | null | undefined) ?? null,
            );
            const nextOrgId = projectIdUpdateProvided
                ? await teamOrgIdOf(db, updates.org_id as string | null)
                : currentOrgId;
            const moved = nextOrgId !== currentOrgId;
            const existingDocumentIdSet = new Set(existingDocumentIds);
            const toCheck = moved
                ? nextDocumentIds
                : nextDocumentIds.filter(
                      (id) => !existingDocumentIdSet.has(id),
                  );
            const outside = await findDocumentsOutsideWorkspace(
                db,
                toCheck,
                nextOrgId,
            );
            if (outside.length > 0)
                return failure(
                    "validation",
                    moved
                        ? "This review uses documents from the workspace it is in, so it cannot be moved to a project in another one."
                        : DOCUMENT_WORKSPACE_MISMATCH_DETAIL,
                    DOCUMENT_WORKSPACE_MISMATCH_CODE,
                );
        } catch (error) {
            return internalFailure(error);
        }
    }

    const { data: updatedReview, error: updateError } = await db
        .from("tabular_reviews")
        .update(updates)
        .eq("id", reviewId)
        .select("*")
        .single();
    // As the signed-in user, the write guard refuses a change the checks
    // above cannot see, such as regrouping a review with documents the
    // editor cannot read (tabular_reviews_user_write_guard).
    if (dbRefusalKind(updateError) === "forbidden")
        return failure(
            "forbidden",
            body.document_grouping != null &&
                body.document_grouping !== existingReview.document_grouping
                ? "Only an editor who can read every document in the review can change its grouping"
                : "You do not have permission to make this change",
        );
    if (updateError || !updatedReview)
        return internalFailure(
            updateError ?? new Error("Review update returned no data"),
        );

    // Legacy selections can contain duplicates. Normalizing their representation
    // must not rebuild rows, whose deletion cascades to the saved cell results.
    const previousDocumentIds = new Set((existingReview.document_ids ?? []) as string[]);
    const nextDocumentIds = new Set(
        (updates.document_ids ?? existingReview.document_ids ?? []) as string[],
    );
    const documentSetChanged = previousDocumentIds.size !== nextDocumentIds.size ||
        [...nextDocumentIds].some(id => !previousDocumentIds.has(id));
    const rowShapeChanged =
        documentSetChanged ||
        (body.document_grouping != null &&
            body.document_grouping !== existingReview.document_grouping);
    try {
        const activeColumns = (updatedReview.columns_config ?? []) as Column[];
        const groupingChanged =
            body.document_grouping != null &&
            body.document_grouping !== existingReview.document_grouping;
        if (groupingChanged) {
            await rebuildRowsForReview(
                db,
                reviewId,
                userId,
                (updatedReview.document_ids ?? []) as string[],
                activeColumns,
                normalizeGrouping(updatedReview.document_grouping),
            );
        } else {
            if (rowShapeChanged)
                await syncRowsForDocumentChange(
                    db,
                    reviewId,
                    userId,
                    (updatedReview.document_ids ?? []) as string[],
                    activeColumns,
                    normalizeGrouping(updatedReview.document_grouping),
                );
            // The grid sends its columns with every document change, so both
            // can change in one PATCH: rows the sync kept still need cells for
            // an added column and must lose those of a removed one.
            if (Array.isArray(body.columns_config))
                await syncCellsForReviewRows(db, reviewId, activeColumns);
        }
    } catch (syncError) {
        // The cause stays in the server log; a database message is not a
        // client-facing detail.
        return internalFailure(syncError);
    }

    return { ok: true, data: updatedReview as Record<string, unknown> };
}

export async function deleteTabularReview(
    db: Db,
    args: { reviewId: string; userId: string; userEmail: string | undefined },
): Promise<TabularResult<null>> {
    const { reviewId, userId, userEmail } = args;
    // container.delete keeps review deletion at the top of the ladder: the
    // review's own creator, or an admin of the project it lives in (who could
    // already delete the whole project, review included). The old
    // `.eq("user_id", userId)` filter made that project admin's DELETE a
    // silent 204 no-op — the row survived and the UI showed it again on the
    // next load. Resolving the role first also lets members and viewers learn
    // they were refused (403) instead of guessing at a 404.
    const { data: review, error: reviewError } = await db
        .from("tabular_reviews")
        .select("id, user_id, project_id, org_id")
        .eq("id", reviewId)
        .single();
    if (reviewError || !review) return failure("not_found", "Review not found");
    const access = await ensureReviewAccess(review, userId, userEmail, db);
    if (!access.ok) return failure("not_found", "Review not found");
    if (!canDeleteTabularReview(access.projectRole))
        return failure(
            "forbidden",
            "You do not have permission to delete this review",
        );

    const { error } = await db
        .from("tabular_reviews")
        .delete()
        .eq("id", reviewId);
    if (error) return internalFailure(error);
    return { ok: true, data: null };
}
