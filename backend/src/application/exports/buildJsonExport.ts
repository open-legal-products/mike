import { loadMemoryExport } from "../../lib/memory/export";
import {
    checkProjectAccess,
    checkSkillAccess,
    createDocumentAccessChecker,
    createSharedRowAccessChecker,
    readableChatIds,
    type OrgRole,
} from "../../lib/access";
import { mapWithConcurrency } from "../../lib/concurrency";
import {
    selectAllByKey,
    selectAllPages,
    selectInBatches,
    sortRows,
    uniqueIds,
} from "../../lib/batchedQuery";
import { type Db } from "../../lib/supabase";
import type { JsonExportType } from "./exportContracts";
import {
    resolvePlaybookRoles,
    type PlaybookAccessRow,
} from "../../modules/playbooks/playbooks.service";
import {
    filterReadableReviewRows,
    loadReviewRows,
} from "../../modules/tabular/tabular.service";


function nowStamp() {
    return new Date().toISOString().replace(/[:.]/g, "-");
}

export function userExportFilename(
    kind: JsonExportType,
    userId: string,
    orgId: string | null = null,
) {
    const workspace = orgId ? `-org-${orgId.slice(0, 8)}` : "";
    return `mike-${kind}-export-${userId.slice(0, 8)}${workspace}-${nowStamp()}.json`;
}

type Row = Record<string, unknown>;

type ReadOptions = {
    /** Narrows the builder; no `order`/`limit` — paging adds them. */
    filter?: (query: any) => any;
    /** Must include `id`, the paging key. */
    columns?: string;
    /** The order the export promises, applied after the complete read. */
    order?: string[];
};

/**
 * Only the columns a read names. The select already asks for no more; this
 * keeps a table's secret columns (key material, tokens) out of the file
 * even if a read ever returns them.
 */
function onlyColumns(rows: Row[], columns: string): Row[] {
    if (columns.trim() === "*") return rows;
    const names = columns.split(",").map((name) => name.trim());
    return rows.map((row) =>
        Object.fromEntries(
            names.filter((name) => name in row).map((name) => [name, row[name]]),
        ),
    );
}

/**
 * Every row of `table` the filter matches. Keyset-paged on `id` to an empty
 * page: the `.range` loop this replaced stopped on a short page, which a
 * gateway configured below the page size returns long before the end.
 */
async function selectAll(
    db: Db,
    table: string,
    { filter = (query) => query, columns = "*", order = [] }: ReadOptions = {},
): Promise<Row[]> {
    const rows = await selectAllByKey<Row>(`export ${table}`, () =>
        filter((db as any).from(table).select(columns)),
    );
    return sortRows(onlyColumns(rows, columns), ...order);
}

/** Rows whose `column` is one of `ids`: URL-safe id batches, each paged. */
async function selectByIds(
    db: Db,
    table: string,
    column: string,
    ids: string[],
    { filter = (query) => query, columns = "*", order = ["created_at"] }: ReadOptions = {},
): Promise<Row[]> {
    const rows = await selectInBatches<Row>(`export ${table}`, ids, (batch) =>
        selectAllByKey<Row>(`export ${table}`, () =>
            filter((db as any).from(table).select(columns).in(column, batch)),
        ),
    );
    return sortRows(onlyColumns(rows, columns), ...order);
}

/**
 * {@link selectByIds} for a link table with a composite primary key and no
 * `id` column: each batch is paged by offset over a stable order instead.
 */
async function selectLinksByIds(
    db: Db,
    table: string,
    column: string,
    ids: string[],
    orderColumns: string[],
): Promise<Row[]> {
    return selectInBatches<Row>(`export ${table}`, ids, (batch) =>
        selectAllPages<Row>(`export ${table}`, (_after, limit, offset) => {
            let query = (db as any).from(table).select("*").in(column, batch);
            for (const orderColumn of orderColumns)
                query = query.order(orderColumn, { ascending: true });
            return query.range(offset, offset + limit - 1);
        }),
    );
}

/**
 * The workspace an export covers: an organization's id, or null for
 * Personal. Settings exports one workspace at a time; a row is in it as
 * public.workspace_matches decides, by its org_id.
 */
type ExportWorkspace = string | null;

function inWorkspace(query: any, orgId: ExportWorkspace, column = "org_id") {
    return orgId ? query.eq(column, orgId) : query.is(column, null);
}

function rowInWorkspace(row: Row, orgId: ExportWorkspace) {
    return (typeof row.org_id === "string" ? row.org_id : null) === orgId;
}

function idsFrom(rows: Row[], column = "id"): string[] {
    return uniqueIds(
        rows.map((row) =>
            typeof row[column] === "string" ? (row[column] as string) : null,
        ),
    );
}

type ExportResourceRow = Row & {
    id: string;
    user_id: string | null;
    project_id: string | null;
    org_id?: string | null;
    skill_id?: string | null;
    archived_at?: string | null;
};

/**
 * Export jobs use the service-role client. Creator provenance only chooses
 * candidates; normal read permissions decide which content may leave the app.
 * Check at build time, since membership or sharing may change while queued.
 */
async function readableRows(
    rows: Row[],
    authorize: (row: ExportResourceRow) => Promise<{ ok: boolean }>,
): Promise<Row[]> {
    const allowed = await mapWithConcurrency(rows, 8, async (row) =>
        typeof row.id === "string" && !row.archived_at
            ? (await authorize(row as ExportResourceRow)).ok
            : false,
    );
    return rows.filter((_, index) => allowed[index]);
}

async function loadUserReviews(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const reviews = await selectAll(db, "tabular_reviews", {
        filter: (query) => inWorkspace(query.eq("user_id", userId), orgId),
        order: ["created_at"],
    });
    return readableRows(
        reviews,
        createSharedRowAccessChecker("tabular_review", userId, userEmail, db),
    );
}

async function loadUserChats(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const candidates = await selectAll(db, "chats", {
        filter: (query) => inWorkspace(query.eq("user_id", userId), orgId),
        order: ["created_at"],
    });
    const chats = await readableRows(
        candidates,
        createSharedRowAccessChecker("chat", userId, userEmail, db),
    );
    const chatIds = idsFrom(chats);
    const [messages, subagentRuns] = await Promise.all([
        selectByIds(db, "chat_messages", "chat_id", chatIds),
        // A delegated subagent's transcript is part of the turn that ran it.
        selectByIds(db, "chat_subagent_runs", "chat_id", chatIds),
    ]);
    return { chats, messages, subagent_runs: subagentRuns };
}

async function loadUserWordChats(
    db: Db,
    userId: string,
    orgId: ExportWorkspace,
) {
    // A Word chat is private to its author and carries its workspace, like a
    // chat started on its own. The document rows are the author's, and one
    // document can hold chats in several workspaces, so an organization's
    // export lists only those its chats are in.
    const chats = await selectAll(db, "word_chats", {
        filter: (query) => inWorkspace(query.eq("user_id", userId), orgId),
        order: ["created_at"],
    });
    const allDocuments = await selectAll(db, "word_documents", {
        filter: (query) => query.eq("user_id", userId),
        order: ["created_at"],
    });
    const chatDocumentIds = new Set(idsFrom(chats, "word_document_id"));
    const documents = orgId
        ? allDocuments.filter((document) =>
              chatDocumentIds.has(String(document.id)),
          )
        : allDocuments;
    const messages = await selectByIds(
        db,
        "word_chat_messages",
        "chat_id",
        idsFrom(chats),
    );
    // The edits the assistant proposed or applied in those turns.
    const documentEdits = await selectByIds(
        db,
        "word_document_edits",
        "word_chat_message_id",
        idsFrom(messages),
    );
    return { documents, chats, messages, document_edits: documentEdits };
}

async function loadUserTabularChats(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const candidates = await selectAll(db, "tabular_review_chats", {
        filter: (query) => query.eq("user_id", userId),
        order: ["created_at"],
    });
    // A review chat retains its creator after that person leaves the team.
    // Its parent review, not that creator id, controls access to the transcript.
    const reviews = await selectByIds(
        db,
        "tabular_reviews",
        "id",
        idsFrom(candidates, "review_id"),
    );
    // A review chat is in its review's workspace.
    const readableReviews = await readableRows(
        reviews.filter((review) => rowInWorkspace(review, orgId)),
        createSharedRowAccessChecker("tabular_review", userId, userEmail, db),
    );
    const reviewIds = new Set(idsFrom(readableReviews));
    const chats = candidates.filter(
        (chat) => typeof chat.review_id === "string" && reviewIds.has(chat.review_id),
    );
    const chatIds = idsFrom(chats);
    const messages = await selectByIds(
        db,
        "tabular_review_chat_messages",
        "chat_id",
        chatIds,
    );
    return { chats, messages };
}

/**
 * The playbooks this user created, the reviews they ran, and their imports.
 *
 * Playbook access is decided by resolvePlaybookRoles, the same rule the
 * playbooks list uses: an organization's playbook needs current membership,
 * even for its creator. A run's rules snapshot (`content_json`) is the
 * playbook's policy, so a run leaves only while its playbook can still be
 * opened, whoever created that playbook. The supplementary documents' text
 * stays behind like document bytes do; their metadata is listed.
 */
async function loadUserPlaybooks(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgMemberships: Row[],
    orgId: ExportWorkspace,
) {
    const orgRoles = new Map<string, OrgRole>();
    for (const row of orgMemberships) {
        if (typeof row.org_id === "string" && typeof row.role === "string")
            orgRoles.set(row.org_id, row.role as OrgRole);
    }

    const [created, runCandidates, imports] = await Promise.all([
        selectAll(db, "playbooks", {
            filter: (query) => query.eq("user_id", userId),
            order: ["created_at"],
        }),
        selectAll(db, "playbook_runs", {
            filter: (query) => query.eq("user_id", userId),
            order: ["started_at"],
        }),
        selectAll(db, "playbook_imports", {
            filter: (query) => query.eq("user_id", userId),
            order: ["started_at"],
        }),
    ]);
    const createdIds = new Set(idsFrom(created));
    const runPlaybooks = await selectByIds(
        db,
        "playbooks",
        "id",
        idsFrom(runCandidates, "playbook_id").filter((id) => !createdIds.has(id)),
    );
    const roles = await resolvePlaybookRoles(
        db,
        [...created, ...runPlaybooks] as PlaybookAccessRow[],
        userId,
        userEmail,
        orgRoles,
    );
    // A run is in its playbook's workspace.
    const inScope = new Set(
        idsFrom(
            [...created, ...runPlaybooks].filter(
                (row) => roles.has(row.id as string) && rowInWorkspace(row, orgId),
            ),
        ),
    );
    const playbooks = created.filter((row) => inScope.has(row.id as string));
    const sources = await selectByIds(db, "playbook_sources", "playbook_id", idsFrom(playbooks), {
        columns: "id, playbook_id, filename, file_type, storage_key, size_bytes, text_length, created_at",
    });

    return {
        playbooks,
        playbook_sources: sources,
        playbook_runs: runCandidates.filter(
            (row) =>
                typeof row.playbook_id === "string" &&
                inScope.has(row.playbook_id),
        ),
        // Import records are metadata (file name, stage, error); one made in
        // an organization the user has left stays with that organization.
        playbook_imports: imports.filter(
            (row) =>
                rowInWorkspace(row, orgId) &&
                (typeof row.org_id !== "string" || orgRoles.has(row.org_id)),
        ),
    };
}

async function loadApiKeyStatus(db: Db, userId: string) {
    const rows = await selectAll(db, "user_api_keys", {
        filter: (query) => query.eq("user_id", userId),
        // Never the key material (encrypted_key, iv, auth_tag): only what
        // the user can already see in Settings.
        columns: "id, provider, settings, enabled, created_at, updated_at",
        order: ["provider"],
    });
    // A disabled key the idle cleanup erased leaves its row behind as the
    // provider's "off" switch (lib/storedCredentials.ts).
    const erased = await selectAll(db, "user_api_keys", {
        filter: (query) => query.eq("user_id", userId).is("encrypted_key", null),
        columns: "id",
        order: ["id"],
    });
    const erasedIds = new Set(erased.map((row) => row.id));
    return rows.map((row) => ({
        provider: row.provider,
        has_key: !erasedIds.has(row.id),
        // A disabled provider keeps its key; enabled defaults to true.
        enabled: row.enabled !== false,
        // The non-secret region/endpoint/location/base URL saved with it.
        settings: row.settings ?? null,
        created_at: row.created_at,
        updated_at: row.updated_at,
    }));
}

/** What the export says it covers: Personal, or the organization's id. */
function workspaceLabel(orgId: ExportWorkspace) {
    return orgId ? { organization_id: orgId } : { personal: true };
}

function exportHeader(
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    return {
        exported_at: new Date().toISOString(),
        user: { id: userId, email: userEmail ?? null },
        workspace: workspaceLabel(orgId),
    };
}

/** Account-level data has no workspace; it leaves with Personal's export. */
function personalOnly<T>(
    orgId: ExportWorkspace,
    load: () => Promise<T>,
    empty: T,
): Promise<T> {
    return orgId ? Promise.resolve(empty) : load();
}

function normalizeEmail(userEmail: string | null | undefined) {
    return userEmail?.trim().toLowerCase() || null;
}

async function loadOrgMemberships(db: Db, userId: string) {
    return selectAll(db, "org_members", {
        filter: (query) => query.eq("user_id", userId),
        order: ["created_at"],
    });
}

/** The projects this user created in the workspace and can still open. */
async function loadOwnedProjects(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const rows = await selectAll(db, "projects", {
        filter: (query) => inWorkspace(query.eq("user_id", userId), orgId),
        order: ["created_at"],
    });
    return readableRows(rows, (row) =>
        checkProjectAccess(row.id, userId, userEmail, db),
    );
}

/** Other people's projects shared with this user: metadata only. */
async function loadSharedProjects(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const email = normalizeEmail(userEmail);
    if (!email) return [];
    // Grants are candidates too: stale grants cannot override current
    // organization membership or resource permissions.
    const grantRows = await selectAll(db, "project_access_grants", {
        filter: (query) => query.eq("email", email),
        columns: "id, project_id",
    });
    const projectIds = idsFrom(grantRows, "project_id");
    if (projectIds.length === 0) return [];
    const rows = await selectByIds(db, "projects", "id", projectIds, {
        filter: (query) => inWorkspace(query.neq("user_id", userId), orgId),
        columns: "id, user_id, org_id, name, cm_number, created_at, updated_at",
    });
    const readable = await readableRows(rows, (row) =>
        checkProjectAccess(row.id, userId, userEmail, db),
    );
    return readable.map(({ org_id: _org, ...row }) => row);
}

/** Other people's tabular reviews shared with this user: metadata only. */
async function loadSharedReviews(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const email = normalizeEmail(userEmail);
    if (!email) return [];
    const grantRows = await selectAll(db, "tabular_review_access_grants", {
        filter: (query) => query.eq("email", email),
        columns: "id, tabular_review_id",
    });
    const reviewIds = idsFrom(grantRows, "tabular_review_id");
    if (reviewIds.length === 0) return [];
    const rows = await selectByIds(db, "tabular_reviews", "id", reviewIds, {
        filter: (query) => query.neq("user_id", userId),
        columns: "id, user_id, project_id, org_id, archived_at, title, practice, created_at, updated_at",
    });
    const readable = await readableRows(
        rows.filter((row) => rowInWorkspace(row, orgId)),
        createSharedRowAccessChecker("tabular_review", userId, userEmail, db),
    );
    return readable.map(({ org_id: _org, archived_at: _archive, ...row }) => row);
}

/** This user's documents outside any project in the workspace. */
async function loadStandaloneDocuments(
    db: Db,
    userId: string,
    orgId: ExportWorkspace,
) {
    return selectAll(db, "documents", {
        filter: (query) =>
            inWorkspace(query.eq("user_id", userId).is("project_id", null), orgId),
        order: ["created_at"],
    });
}

/** A library file or template: outside any project, and no skill's asset. */
function isLibraryDocument(row: Row) {
    return (
        !row.project_id &&
        !row.skill_id &&
        (row.library_kind == null ||
            row.library_kind === "file" ||
            row.library_kind === "template")
    );
}

/**
 * The readable rows among `candidates`, with every version and edit of
 * each. The bytes stay behind: the versions name their files.
 */
async function loadDocumentRecords(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    candidates: Row[],
) {
    const documents = await readableRows(
        candidates,
        createDocumentAccessChecker(userId, userEmail, db),
    );
    const documentIds = idsFrom(documents);
    const [versions, edits] = await Promise.all([
        selectByIds(db, "document_versions", "document_id", documentIds),
        selectByIds(db, "document_edits", "document_id", documentIds),
    ]);
    return {
        documents,
        document_versions: versions,
        document_edits: edits,
    };
}

async function loadLibraryFolders(
    db: Db,
    userId: string,
    orgId: ExportWorkspace,
) {
    return selectAll(db, "library_folders", {
        filter: (query) => inWorkspace(query.eq("user_id", userId), orgId),
        order: ["created_at"],
    });
}

/** The skills this user created in the workspace and can still open. */
async function loadOwnedSkills(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const rows = await selectAll(db, "skills", {
        filter: (query) => inWorkspace(query.eq("user_id", userId), orgId),
        order: ["created_at"],
    });
    return readableRows(rows, (row) =>
        checkSkillAccess(row.id, userId, userEmail, db),
    );
}

/**
 * How this user has set up skills: the defaults they installed, their quick
 * actions, the built-in skills they hid, their catalogue submissions, and
 * the skills shared with them. None of it has a workspace.
 */
async function loadSkillPreferences(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const [
        defaultSkillInstallations,
        quickActions,
        skillOpenSourceSubmissions,
        hiddenSkills,
        skillSharesWithUser,
    ] = await Promise.all([
        personalOnly(
            orgId,
            () =>
                selectAll(db, "default_skill_installations", {
                    filter: (query) => query.eq("user_id", userId),
                    order: ["installed_at"],
                }),
            [],
        ),
        personalOnly(
            orgId,
            () =>
                selectAll(db, "quick_actions", {
                    filter: (query) => query.eq("user_id", userId),
                    order: ["sort_order"],
                }),
            [],
        ),
        personalOnly(
            orgId,
            () =>
                selectAll(db, "skill_open_source_submissions", {
                    filter: (query) => query.eq("submitted_by_user_id", userId),
                    order: ["submitted_at"],
                }),
            [],
        ),
        personalOnly(
            orgId,
            () =>
                selectAll(db, "hidden_skills", {
                    filter: (query) => query.eq("user_id", userId),
                    order: ["created_at"],
                }),
            [],
        ),
        userEmail
            ? personalOnly(
                  orgId,
                  () =>
                      selectAll(db, "skill_shares", {
                          filter: (query) => query.eq("shared_with_email", userEmail),
                          order: ["created_at"],
                      }),
                  [],
              )
            : Promise.resolve([]),
    ]);
    return {
        default_skill_installations: defaultSkillInstallations,
        quick_actions: quickActions,
        skill_open_source_submissions: skillOpenSourceSubmissions,
        hidden_skills: hiddenSkills,
        skill_shares_with_user: skillSharesWithUser,
    };
}

/** The shares this user made of the exported skills. */
async function loadSkillSharesByUser(db: Db, userId: string, skills: Row[]) {
    const exportedSkillIds = new Set(idsFrom(skills));
    const rows = await selectAll(db, "skill_shares", {
        filter: (query) => query.eq("shared_by_user_id", userId),
        order: ["created_at"],
    });
    return rows.filter(
        (row) =>
            typeof row.skill_id === "string" && exportedSkillIds.has(row.skill_id),
    );
}

/**
 * What a set of exported tabular reviews is made of: the cells, the rows
 * and the documents each row draws on, and who each review is shared with.
 * A review can hold rows a co-editor built from documents the exporter
 * cannot open; the grid hides those rows (filterReadableReviewRows), so
 * their cells, rows and sources stay out of the export too.
 */
async function loadReviewStructure(
    db: Db,
    reviews: Row[],
    userId: string,
    userEmail: string | null | undefined,
) {
    const reviewIds = idsFrom(reviews);
    const [readableRowIds, cells, rows, grants] = await Promise.all([
        loadReadableReviewRowIds(db, reviewIds, userId, userEmail),
        selectByIds(db, "tabular_cells", "review_id", reviewIds),
        selectByIds(db, "tabular_review_rows", "review_id", reviewIds, {
            order: ["review_id", "sort_index"],
        }),
        selectByIds(db, "tabular_review_access_grants", "tabular_review_id", reviewIds),
    ]);
    const readableRows = rows.filter((row) => readableRowIds.has(row.id as string));
    const rowSources = await selectLinksByIds(
        db,
        "tabular_review_row_sources",
        "row_id",
        idsFrom(readableRows),
        ["row_id", "document_id"],
    );
    return {
        tabular_cells: cells.filter((cell) => readableRowIds.has(cell.row_id as string)),
        tabular_review_rows: readableRows,
        tabular_review_row_sources: rowSources,
        tabular_review_access_grants: grants,
    };
}

/**
 * The connectors this user set up in the workspace and the calls the
 * assistant made through them. Never the credentials: no token, header or
 * key leaves, only whether one is saved and what the user can see in
 * Settings.
 */
async function loadConnectorSettings(
    db: Db,
    userId: string,
    orgId: ExportWorkspace,
) {
    const workspaceRows = (query: any) =>
        inWorkspace(query.eq("user_id", userId), orgId);
    const [connectors, googleWorkspace, googleDrive, courtListener, courtListenerKeys] =
        await Promise.all([
            selectAll(db, "user_mcp_connectors", {
                filter: workspaceRows,
                columns:
                    "id, org_id, name, transport, server_url, auth_type, enabled, require_write_approval, read_only, tool_policy, last_used_at, created_at, updated_at",
                order: ["created_at"],
            }),
            selectAll(db, "user_google_workspace_tokens", {
                filter: workspaceRows,
                columns:
                    "id, org_id, provider, account_email, scope, write_enabled, enabled, require_write_approval, read_only, disabled_tools, last_used_at, updated_at",
                order: ["provider"],
            }),
            selectAll(db, "user_google_drive_tokens", {
                filter: workspaceRows,
                columns:
                    "id, org_id, account_email, scope, enabled, require_write_approval, read_only, disabled_tools, last_used_at, created_at, updated_at",
                order: ["created_at"],
            }),
            selectAll(db, "user_courtlistener_connections", {
                filter: workspaceRows,
                columns: "id, org_id, enabled, last_used_at, created_at, updated_at",
                order: ["created_at"],
            }),
            selectAll(db, "user_courtlistener_connections", {
                filter: (query) =>
                    workspaceRows(query).not("encrypted_key", "is", null),
                columns: "id",
            }),
        ]);
    const connectorIds = idsFrom(connectors);
    const [tools, toolCalls] = await Promise.all([
        selectByIds(db, "user_mcp_connector_tools", "connector_id", connectorIds, {
            columns:
                "id, connector_id, tool_name, title, description, enabled, requires_confirmation, last_seen_at, created_at, updated_at",
            order: ["connector_id", "tool_name"],
        }),
        // The upstream error text stays behind: it is the third party's.
        selectByIds(db, "user_mcp_tool_audit_logs", "connector_id", connectorIds, {
            filter: (query) => query.eq("user_id", userId),
            columns:
                "id, connector_id, tool_id, tool_name, status, duration_ms, result_size_chars, created_at",
        }),
    ]);
    const keyed = new Set(idsFrom(courtListenerKeys));
    return {
        mcp_connectors: connectors,
        mcp_connector_tools: tools,
        mcp_tool_calls: toolCalls,
        google_workspace: googleWorkspace,
        google_drive: googleDrive,
        courtlistener: courtListener.map((row) => ({
            ...row,
            has_key: keyed.has(row.id as string),
        })),
    };
}

/**
 * Automation in the workspace: the user's run schedules,
 * the runs started for them, the agents that may start runs (never their
 * token's hash), the remote agents they delegate to (never the token), and
 * the tasks handed to those agents (never the push secret's hash).
 */
async function loadAutomationSettings(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const workspaceRows = (query: any) =>
        inWorkspace(query.eq("user_id", userId), orgId);
    const [schedules, runs, clients, agents, remoteTasks] = await Promise.all([
        selectAll(db, "agent_run_schedules", { filter: workspaceRows, order: ["created_at"] }),
        selectAll(db, "agent_runs", { filter: workspaceRows, order: ["created_at"] }),
        selectAll(db, "a2a_clients", {
            filter: workspaceRows,
            columns: "id, org_id, project_id, name, token_prefix, last_used_at, created_at",
            order: ["created_at"],
        }),
        selectAll(db, "user_a2a_agents", {
            filter: workspaceRows,
            columns:
                "id, org_id, name, description, card_url, endpoint_url, skills, supports_push, supports_streaming, auth_type, enabled, permission, card_fetched_at, last_used_at, created_at, updated_at",
            order: ["created_at"],
        }),
        selectAll(db, "a2a_remote_tasks", {
            filter: workspaceRows,
            columns:
                "id, org_id, chat_id, agent_id, agent_name, endpoint_url, remote_task_id, remote_context_id, delivery, state, status, result_text, expires_at, ready_at, delivered_at, delivered_run_id, created_at, updated_at",
            order: ["created_at"],
        }),
    ]);
    // Runs' answers and remote agents' results were written from a chat:
    // only those whose chat the user can still read are exported.
    const readable = await readableChatIds(
        db,
        [...runs, ...remoteTasks].map((row) => row.chat_id as string | null),
        userId,
        userEmail,
    );
    const inReadableChat = (row: Row) => typeof row.chat_id === "string" && readable.has(row.chat_id);
    return {
        run_schedules: schedules,
        runs: runs.filter(inReadableChat),
        incoming_agents: clients,
        remote_agents: agents,
        remote_agent_tasks: remoteTasks.filter(inReadableChat),
    };
}

/** The model usage this user's work in the workspace was counted as. */
async function loadApiKeyUsage(db: Db, userId: string, orgId: ExportWorkspace) {
    return selectAll(db, "api_key_usage_daily", {
        filter: (query) => inWorkspace(query.eq("user_id", userId), orgId),
        columns:
            "id, org_id, day, model, provider, key_source, surface, requests, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, updated_at",
        order: ["day", "model", "surface"],
    });
}

/**
 * This user's playbooks (as {@link loadUserPlaybooks} decides), who each is
 * shared with, and the playbooks shared with them.
 */
async function loadPlaybookExport(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgMemberships: Row[],
    orgId: ExportWorkspace,
) {
    const email = normalizeEmail(userEmail);
    const [playbooks, sharesWithUser] = await Promise.all([
        loadUserPlaybooks(db, userId, userEmail, orgMemberships, orgId),
        email
            ? personalOnly(
                  orgId,
                  () =>
                      selectAll(db, "playbook_shares", {
                          filter: (query) => query.eq("shared_with_email", email),
                          order: ["created_at"],
                      }),
                  [],
              )
            : Promise.resolve([]),
    ]);
    const shares = await selectByIds(
        db,
        "playbook_shares",
        "playbook_id",
        idsFrom(playbooks.playbooks),
    );
    return {
        ...playbooks,
        playbook_shares: shares,
        ...(orgId ? {} : { playbook_shares_with_user: sharesWithUser }),
    };
}

export async function buildUserChatsExport(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const [assistant, wordAddin, tabular] = await Promise.all([
        loadUserChats(db, userId, userEmail, orgId),
        loadUserWordChats(db, userId, orgId),
        loadUserTabularChats(db, userId, userEmail, orgId),
    ]);
    const chatGrants = await selectByIds(
        db,
        "chat_access_grants",
        "chat_id",
        idsFrom(assistant.chats),
    );

    return {
        ...exportHeader(userId, userEmail, orgId),
        assistant_chats: assistant,
        word_addin_chats: wordAddin,
        tabular_review_chats: tabular,
        chat_access_grants: chatGrants,
    };
}

/**
 * The rows of a user's reviews that the user may read: every source
 * document of the row is one they can open (filterReadableReviewRows, the
 * rule the grid applies).
 */
async function loadReadableReviewRowIds(
    db: Db,
    reviewIds: string[],
    userId: string,
    userEmail: string | null | undefined,
): Promise<Set<string>> {
    if (reviewIds.length === 0) return new Set();
    const rows = (
        await mapWithConcurrency(reviewIds, 4, (reviewId) =>
            loadReviewRows(db, reviewId),
        )
    ).flat();
    const readable = await filterReadableReviewRows(db, rows, [], userId, userEmail);
    return new Set(readable.rows.map((row) => row.id));
}

export async function buildUserTabularReviewsExport(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const tabularReviews = await loadUserReviews(db, userId, userEmail, orgId);
    const reviewIds = idsFrom(tabularReviews);

    const [structure, chats] = await Promise.all([
        loadReviewStructure(db, tabularReviews, userId, userEmail),
        selectByIds(db, "tabular_review_chats", "review_id", reviewIds),
    ]);
    const chatIds = idsFrom(chats);
    const messages = await selectByIds(
        db,
        "tabular_review_chat_messages",
        "chat_id",
        chatIds,
    );

    return {
        ...exportHeader(userId, userEmail, orgId),
        tabular_reviews: tabularReviews,
        ...structure,
        tabular_review_chats: {
            chats,
            messages,
        },
    };
}

/**
 * The projects this user created in the workspace: their folders, who each
 * is shared with, and the metadata and version history of every document
 * in them; and the projects others have shared with this user.
 */
export async function buildUserProjectsExport(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const [projects, sharedProjects] = await Promise.all([
        loadOwnedProjects(db, userId, userEmail, orgId),
        loadSharedProjects(db, userId, userEmail, orgId),
    ]);
    const projectIds = idsFrom(projects);
    const [folders, grants, projectDocuments] = await Promise.all([
        selectByIds(db, "project_subfolders", "project_id", projectIds),
        selectByIds(db, "project_access_grants", "project_id", projectIds),
        selectByIds(db, "documents", "project_id", projectIds),
    ]);
    const documents = await loadDocumentRecords(
        db,
        userId,
        userEmail,
        projectDocuments,
    );

    return {
        ...exportHeader(userId, userEmail, orgId),
        projects,
        project_subfolders: folders,
        project_access_grants: grants,
        ...documents,
        shared_projects: sharedProjects,
    };
}

/**
 * The library's files and templates this user keeps in the workspace, with
 * the folders they are filed in and each document's version history.
 */
export async function buildUserLibraryExport(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const [folders, standalone] = await Promise.all([
        loadLibraryFolders(db, userId, orgId),
        loadStandaloneDocuments(db, userId, orgId),
    ]);
    const documents = await loadDocumentRecords(
        db,
        userId,
        userEmail,
        standalone.filter(isLibraryDocument),
    );

    return {
        ...exportHeader(userId, userEmail, orgId),
        library_folders: folders,
        ...documents,
    };
}

/**
 * The skills this user created in the workspace, with their asset
 * documents and shares; and, in Personal's export, how the user has set
 * skills up.
 */
export async function buildUserSkillsExport(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const [skills, preferences] = await Promise.all([
        loadOwnedSkills(db, userId, userEmail, orgId),
        loadSkillPreferences(db, userId, userEmail, orgId),
    ]);
    const [shares, assetCandidates] = await Promise.all([
        loadSkillSharesByUser(db, userId, skills),
        selectByIds(db, "documents", "skill_id", idsFrom(skills)),
    ]);
    const assets = await loadDocumentRecords(db, userId, userEmail, assetCandidates);

    return {
        ...exportHeader(userId, userEmail, orgId),
        skills,
        skill_shares_by_user: shares,
        skill_assets: assets.documents,
        document_versions: assets.document_versions,
        document_edits: assets.document_edits,
        ...(orgId ? {} : preferences),
    };
}

/**
 * The playbooks this user created in the workspace, with their reference
 * document metadata, shares, the reviews run with them and the user's
 * imports.
 */
export async function buildUserPlaybooksExport(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const orgMemberships = await loadOrgMemberships(db, userId);
    const playbooks = await loadPlaybookExport(
        db,
        userId,
        userEmail,
        orgMemberships,
        orgId,
    );
    return {
        ...exportHeader(userId, userEmail, orgId),
        ...playbooks,
    };
}

/**
 * The account JSON for one workspace: everything the per-feature exports
 * carry, in one file. Personal's carries the account itself as well —
 * profile, keys, preferences, the organizations the person belongs to —
 * and Personal's content; an organization's carries only the person's work
 * in it.
 */
export async function buildUserAccountExport(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: ExportWorkspace,
) {
    const normalizedEmail = normalizeEmail(userEmail);
    const [
        profile,
        apiKeys,
        routerModels,
        projects,
        standaloneDocuments,
        libraryFolders,
        skills,
        skillPreferences,
        assistantChats,
        wordAddinChats,
        tabularChats,
        tabularReviews,
        sharedProjects,
        sharedTabularReviews,
        connectors,
        automation,
        apiKeyUsage,
        auditEvents,
        appMemory,
        orgMemberships,
    ] = await Promise.all([
        personalOnly(
            orgId,
            () => selectAll(db, "user_profiles", { filter: (query) => query.eq("user_id", userId) }),
            [],
        ),
        personalOnly(orgId, () => loadApiKeyStatus(db, userId), null),
        personalOnly(
            orgId,
            () =>
                selectAll(db, "user_router_models", {
                    filter: (query) => query.eq("user_id", userId),
                    order: ["router", "sort_order"],
                }),
            [],
        ),
        loadOwnedProjects(db, userId, userEmail, orgId),
        loadStandaloneDocuments(db, userId, orgId),
        loadLibraryFolders(db, userId, orgId),
        loadOwnedSkills(db, userId, userEmail, orgId),
        loadSkillPreferences(db, userId, userEmail, orgId),
        loadUserChats(db, userId, userEmail, orgId),
        loadUserWordChats(db, userId, orgId),
        loadUserTabularChats(db, userId, userEmail, orgId),
        loadUserReviews(db, userId, userEmail, orgId),
        loadSharedProjects(db, userId, userEmail, orgId),
        loadSharedReviews(db, userId, userEmail, orgId),
        loadConnectorSettings(db, userId, orgId),
        loadAutomationSettings(db, userId, userEmail, orgId),
        loadApiKeyUsage(db, userId, orgId),
        selectAll(db, "audit_events", {
            filter: (query) => inWorkspace(query.eq("user_id", userId), orgId),
            order: ["created_at"],
        }),
        loadMemoryExport(db, "user", userId, orgId),
        // Organization membership + the orgs the user belongs to and the
        // invitations addressed to them, for a complete GDPR-style export of
        // their multi-tenant footprint.
        loadOrgMemberships(db, userId),
    ]);

    const orgIds = idsFrom(orgMemberships, "org_id");
    const projectIds = idsFrom(projects);
    const [
        organizations,
        orgInvitations,
        playbooks,
        skillSharesByUser,
        folders,
        projectGrants,
        projectDocuments,
        chatGrants,
        reviewStructure,
        skillAssets,
    ] = await Promise.all([
        personalOnly(orgId, () => selectByIds(db, "organizations", "id", orgIds), []),
        normalizedEmail
            ? personalOnly(
                  orgId,
                  () =>
                      selectAll(db, "org_invitations", {
                          filter: (query) => query.eq("email", normalizedEmail),
                          order: ["created_at"],
                      }),
                  [],
              )
            : Promise.resolve([]),
        loadPlaybookExport(db, userId, userEmail, orgMemberships, orgId),
        loadSkillSharesByUser(db, userId, skills),
        selectByIds(db, "project_subfolders", "project_id", projectIds),
        selectByIds(db, "project_access_grants", "project_id", projectIds),
        selectByIds(db, "documents", "project_id", projectIds),
        selectByIds(db, "chat_access_grants", "chat_id", idsFrom(assistantChats.chats)),
        loadReviewStructure(db, tabularReviews, userId, userEmail),
        // A co-editor's asset on the user's skill is the skill's, as the
        // skills export has it, though its user_id is the co-editor's.
        selectByIds(db, "documents", "skill_id", idsFrom(skills)),
    ]);

    // Library files and templates, skill assets and project documents alike,
    // each once.
    const candidates = new Map<string, Row>();
    for (const row of [...standaloneDocuments, ...projectDocuments, ...skillAssets])
        candidates.set(row.id as string, row);
    const documents = await loadDocumentRecords(db, userId, userEmail, [
        ...candidates.values(),
    ]);

    return {
        ...exportHeader(userId, userEmail, orgId),
        ...(orgId
            ? {}
            : {
                  profile,
                  api_keys: apiKeys,
                  router_models: routerModels,
                  organizations,
                  org_members: orgMemberships,
                  org_invitations: orgInvitations,
                  ...skillPreferences,
              }),
        projects,
        project_subfolders: folders,
        project_access_grants: projectGrants,
        library_folders: libraryFolders,
        ...documents,
        skills,
        skill_shares_by_user: skillSharesByUser,
        chats: assistantChats,
        chat_access_grants: chatGrants,
        word_addin_chats: wordAddinChats,
        tabular_reviews: tabularReviews,
        ...reviewStructure,
        tabular_review_chats: tabularChats,
        ...playbooks,
        shared_access: {
            projects: sharedProjects,
            tabular_reviews: sharedTabularReviews,
        },
        connectors,
        automation,
        api_key_usage: apiKeyUsage,
        memory: appMemory,
        audit_events: auditEvents,
    };
}
