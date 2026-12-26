import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../lib/storage", () => {
    const deleteFile = vi.fn(async (_key: string) => {});
    return {
    assertStorageConfigured: vi.fn(),
    deleteFile,
    // The best-effort wrapper resolves through the mocked delete so the
    // assertions on which paths were removed keep working.
    deleteFileBestEffort: (key: string) =>
        Promise.resolve(deleteFile(key)).catch(() => undefined),
    listFiles: vi.fn(async () => [] as string[]),
    // Kept real: cleanup must delete the exact key the
    // document.precompute_text job writes, so a fake would defeat the point
    // of asserting on the collected paths.
    extractedTextKey: (versionId: string) => `extracted-text/${versionId}.txt`,
    };
});

// The bulk deletes ask the same access derivation as the single-item routes.
// Here it answers from `access.projectRoles` (a project id to the caller's
// role in it, or null for a project they can no longer open); the
// caller's own standalone rows are theirs to Own. lib/__tests__/access.test.ts
// runs the real derivation.
const access = vi.hoisted(() => ({
    projectRoles: {} as Record<string, "owner" | "editor" | "viewer" | null>,
    // A skill id to the caller's role on it, or null for one they can no
    // longer open; absent is Owner, as its creator is.
    skillRoles: {} as Record<string, "owner" | "editor" | "viewer" | null>,
    checked: [] as string[],
}));
vi.mock("../../../lib/access", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../../lib/access")>();
    return {
        ...actual,
        createSharedRowAccessChecker:
            (_kind: string, userId: string) =>
            async (row: { id: string; user_id: string | null; project_id: string | null }) => {
                access.checked.push(row.id);
                const isCreator = row.user_id === userId;
                if (!row.project_id)
                    return isCreator
                        ? { ok: true, isCreator, orgRole: null, projectRole: "owner" }
                        : { ok: false };
                const role = access.projectRoles[row.project_id];
                if (role === null) return { ok: false };
                return { ok: true, isCreator, orgRole: null, projectRole: role ?? "owner" };
            },
        checkSkillAccess: async (skillId: string) => {
            access.checked.push(skillId);
            const role = access.skillRoles[skillId];
            if (role === null) return { ok: false };
            return { ok: true, isCreator: true, orgRole: null, projectRole: role ?? "owner" };
        },
    };
});

// The playbook bulk delete runs each playbook's and each review's own single
// delete (modules/playbooks, tested there). Here each deletes its row, and
// `playbooks.refused` makes one answer as the single route would refuse it.
const playbooks = vi.hoisted(() => ({
    refused: {} as Record<string, 403 | 404 | 409 | 400>,
    deleted: [] as string[],
    canceled: [] as string[],
}));
vi.mock("../../../modules/playbooks/playbooks.service", () => {
    class PlaybookRequestError extends Error {
        constructor(message: string, readonly status: number) {
            super(message);
        }
    }
    const single =
        (table: string) =>
        async (userId: string, id: string, db: any) => {
            const status = playbooks.refused[id];
            if (status) throw new PlaybookRequestError("refused", status);
            let query = db.from(table).delete().eq("id", id);
            if (table === "playbook_runs") query = query.eq("user_id", userId);
            const { error } = await query;
            if (error) throw error;
            playbooks.deleted.push(id);
        };
    return {
        PlaybookRequestError,
        cancelPlaybookWork: async (_db: unknown, _userId: string, work: { importIds?: string[] }) => {
            playbooks.canceled.push(...(work.importIds ?? []));
        },
        deletePlaybook: single("playbooks"),
        deletePlaybookRun: single("playbook_runs"),
    };
});

import { deleteFile, listFiles } from "../../../lib/storage";
import {
    deleteAllUserChats,
    deleteAllUserLibrary,
    deleteAllUserPlaybooks,
    deleteAllUserSkills,
    deleteAllUserTabularReviews,
    deleteUserProjects,
    deleteUserAccountData,
} from "../dataCleanup";

const deleteFileMock = vi.mocked(deleteFile);
const listFilesMock = vi.mocked(listFiles);

type Row = Record<string, unknown>;

/**
 * Stateful Supabase mock: deletes and updates mutate `tables`, so tests can
 * assert on exactly which rows survived a cleanup call. Supports the chains
 * userDataCleanup uses (select/delete/update + eq/in/not/order/filter-cs, and
 * the gt + order keyset paging of lib/batchedQuery) and can
 * inject a delete error per table to exercise error propagation. `maxRows`
 * caps every select the way PostgREST's max_rows does: silently, no error.
 * `maxInIds` fails a request whose `.in()` list is longer, as the gateway
 * refuses an over-long URL; `selectErrors` fails every select of a table.
 */
function makeDb(
    initialTables: Record<string, Row[]>,
    options: {
        deleteErrors?: Record<string, string>;
        selectErrors?: Record<string, string>;
        maxRows?: number;
        maxInIds?: number;
    } = {},
) {
    const tables: Record<string, Row[]> = {};
    for (const [name, rows] of Object.entries(initialTables)) {
        tables[name] = rows.map((row) => ({ ...row }));
    }

    const removeRows = (
        table: string,
        predicate: (row: Row) => boolean,
    ): Row[] => {
        const rows = tables[table] ?? [];
        const removed = rows.filter(predicate);
        tables[table] = rows.filter((row) => !predicate(row));
        return removed;
    };

    // The production schema uses FK cascades for project/review/chat trees.
    // Model those cascades here so a parent-only DELETE exercises the same
    // behavior without reintroducing unsafe pre-delete child enumeration.
    const cascadeDelete = (table: string, removed: Row[]) => {
        const removedIds = removed
            .map((row) => row.id)
            .filter((id): id is string => typeof id === "string");
        if (removedIds.length === 0) return;

        if (table === "projects") {
            cascadeDelete(
                "documents",
                removeRows("documents", (row) =>
                    removedIds.includes(String(row.project_id)),
                ),
            );
            cascadeDelete(
                "chats",
                removeRows("chats", (row) =>
                    removedIds.includes(String(row.project_id)),
                ),
            );
            cascadeDelete(
                "tabular_reviews",
                removeRows("tabular_reviews", (row) =>
                    removedIds.includes(String(row.project_id)),
                ),
            );
            removeRows("project_subfolders", (row) =>
                removedIds.includes(String(row.project_id)),
            );
            cascadeDelete(
                "memory_files",
                removeRows("memory_files", (row) =>
                    removedIds.includes(String(row.project_id)),
                ),
            );
        } else if (table === "project_subfolders") {
            cascadeDelete("project_subfolders", removeRows("project_subfolders", row =>
                removedIds.includes(String(row.parent_folder_id))));
        } else if (table === "documents") {
            removeRows("document_versions", (row) =>
                removedIds.includes(String(row.document_id)),
            );
        } else if (table === "chats") {
            removeRows("chat_messages", (row) =>
                removedIds.includes(String(row.chat_id)),
            );
        } else if (table === "tabular_reviews") {
            cascadeDelete(
                "tabular_review_chats",
                removeRows("tabular_review_chats", (row) =>
                    removedIds.includes(String(row.review_id)),
                ),
            );
            removeRows("tabular_cells", (row) =>
                removedIds.includes(String(row.review_id)),
            );
            removeRows("tabular_review_rows", (row) =>
                removedIds.includes(String(row.review_id)),
            );
        } else if (table === "tabular_review_chats") {
            removeRows("tabular_review_chat_messages", (row) =>
                removedIds.includes(String(row.chat_id)),
            );
        } else if (table === "playbooks") {
            for (const child of [
                "playbook_runs",
                "playbook_sources",
                "playbook_shares",
            ]) {
                removeRows(child, (row) =>
                    removedIds.includes(String(row.playbook_id)),
                );
            }
        } else if (table === "skills") {
            // Skill assets are documents with a skill_id (ON DELETE CASCADE).
            cascadeDelete(
                "documents",
                removeRows("documents", (row) =>
                    removedIds.includes(String(row.skill_id)),
                ),
            );
            removeRows("quick_actions", (row) =>
                removedIds.includes(String(row.skill_id)),
            );
        } else if (table === "library_folders") {
            cascadeDelete("library_folders", removeRows("library_folders", (row) =>
                removedIds.includes(String(row.parent_folder_id))));
        } else if (table === "word_documents") {
            cascadeDelete(
                "word_chats",
                removeRows("word_chats", (row) =>
                    removedIds.includes(String(row.document_id)),
                ),
            );
        } else if (table === "word_chats") {
            removeRows("word_chat_messages", (row) =>
                removedIds.includes(String(row.chat_id)),
            );
        }
    };
    const db = {
        async rpc(name: string, args: Record<string, unknown>) {
            // These fixtures exercise the post-offboarding data/storage cascade.
            // Departure classification and atomicity have real PostgreSQL tests.
            if (name === "prepare_account_org_departures") return { data: null, error: null };
            if (name === "org_default_departure_successor") {
                const departing = args.p_departing as string[];
                const owner = (tables.org_members ?? []).find(
                    (row) =>
                        row.org_id === args.p_org_id &&
                        row.role === "owner" &&
                        !departing.includes(String(row.user_id)),
                );
                return { data: owner?.user_id ?? null, error: null };
            }
            // The cleanup worker's reference checks are body-based RPCs (a
            // GET `in(...)` with hundreds of keys drew a gateway 414).
            if (name === "document_cache_writer_active") {
                const ids = args.p_version_ids as string[];
                return {
                    data: (tables.db_jobs ?? []).some(
                        (row) =>
                            row.kind === "document.precompute_text" &&
                            row.status === "running" &&
                            ids.includes(
                                String((row.payload as Record<string, unknown> | undefined)?.versionId),
                            ),
                    ),
                    error: null,
                };
            }
            if (name === "document_cleanup_referenced_keys") {
                const keys = args.p_keys as string[];
                const referenced = new Set<string>();
                for (const row of tables.document_versions ?? []) {
                    if (row.deleted_at) continue;
                    for (const column of ["storage_path", "pdf_storage_path"]) {
                        const key = row[column];
                        if (typeof key === "string" && keys.includes(key)) referenced.add(key);
                    }
                }
                return { data: [...referenced].map((key) => ({ key })), error: null };
            }
            if (name !== "wipe_memory_file") {
                return { data: null, error: { message: `unknown rpc: ${name}` } };
            }
            const file = (tables.memory_files ?? []).find(
                (row) => row.id === args.p_memory_file_id,
            );
            if (!file) {
                return { data: null, error: { message: "memory_file_not_found" } };
            }
            Object.assign(file, {
                enabled: args.p_enabled,
                epoch: Number(file.epoch ?? 0) + 1,
                version: Number(file.version ?? 0) + 1,
                content: "",
                content_sha256: null,
                size_bytes: 0,
            });
            return {
                data: [
                    {
                        new_epoch: Number(file.epoch),
                        new_revision: Number(file.version),
                        effective_enabled: file.enabled,
                    },
                ],
                error: null,
            };
        },
        from(table: string) {
            const rowsOf = () => tables[table] ?? (tables[table] = []);
            let predicate: (row: Row) => boolean = () => true;
            let mode: "select" | "delete" | "update" = "select";
            let patch: Row = {};
            let limitCount = Infinity;
            let rangeFrom = 0;
            let uriTooLong = false;
            const orders: Array<[string, boolean]> = [];
            const narrow = (next: (row: Row) => boolean) => {
                const prev = predicate;
                predicate = (row) => prev(row) && next(row);
            };
            const query: any = {
                select: () => query,
                delete: () => {
                    mode = "delete";
                    return query;
                },
                update: (value: Row) => {
                    mode = "update";
                    patch = value;
                    return query;
                },
                eq: (column: string, value: unknown) => {
                    narrow((row) => row[column] === value);
                    return query;
                },
                is: (column: string, value: unknown) => {
                    narrow((row) => value === null ? row[column] == null : row[column] === value);
                    return query;
                },
                neq: (column: string, value: unknown) => {
                    narrow((row) => row[column] !== value);
                    return query;
                },
                // PostgREST's "a.eq.x,b.is.null": a row matching any clause.
                or: (filter: string) => {
                    const clauses = filter.split(",").map((clause) => {
                        const [column, operator, value] = clause.split(".");
                        return (row: Row) =>
                            operator === "is" && value === "null"
                                ? row[column] == null
                                : String(row[column]) === value;
                    });
                    narrow((row) => clauses.some((matches) => matches(row)));
                    return query;
                },
                // Keyset pages: rows strictly after the cursor, in key order.
                // A limit is not needed to end the loop: the page after the
                // last row is empty.
                gt: (column: string, value: never) => {
                    narrow((row) => (row[column] as never) > value);
                    return query;
                },
                limit: (count: number) => {
                    limitCount = count;
                    return query;
                },
                // Offset pages, as the personal organization's content sweep reads.
                range: (from: number, to: number) => {
                    rangeFrom = from;
                    limitCount = to - from + 1;
                    return query;
                },
                order: (column: string, options?: { ascending?: boolean }) => {
                    orders.push([column, options?.ascending !== false]);
                    return query;
                },
                in: (column: string, values: unknown[]) => {
                    if (options.maxInIds && values.length > options.maxInIds) uriTooLong = true;
                    narrow((row) => values.includes(row[column]));
                    return query;
                },
                // Retention asks "is this row org-owned?" as
                // .not("org_id", "is", null); a missing key and an explicit
                // null both mean "no", which is what the column means too.
                not: (column: string, operator: string, value: unknown) => {
                    if (operator === "is" && value === null) {
                        narrow((row) => row[column] !== null && row[column] !== undefined);
                    }
                    return query;
                },
                filter: (column: string, operator: string, value: string) => {
                    if (operator !== "cs") return query;
                    const expected = (JSON.parse(value) as string[]).map((item) =>
                        item.toLowerCase(),
                    );
                    narrow((row) => {
                        const actual = row[column];
                        if (!Array.isArray(actual)) return false;
                        const normalized = actual.map((item) =>
                            String(item).toLowerCase(),
                        );
                        return expected.every((item) => normalized.includes(item));
                    });
                    return query;
                },
                then: (
                    resolve: (value: { data: Row[] | null; error: unknown }) => unknown,
                    reject?: (reason: unknown) => unknown,
                ) => {
                    let result: { data: Row[] | null; error: unknown };
                    if (uriTooLong) {
                        result = { data: null, error: { message: "414 Request-URI Too Large" } };
                    } else if (mode === "select" && options.selectErrors?.[table]) {
                        result = {
                            data: null,
                            error: { message: options.selectErrors[table], code: "XX000" },
                        };
                    } else if (mode === "delete") {
                        const message = options.deleteErrors?.[table];
                        if (message) {
                            result = { data: null, error: { message } };
                        } else {
                            const removed = rowsOf().filter(predicate);
                            tables[table] = rowsOf().filter(
                                (row) => !predicate(row),
                            );
                            cascadeDelete(table, removed);
                            // Supabase returns the deleted rows when the call
                            // chains .select(); the grant cleanup uses that to
                            // learn which projects need their mirror rebuilt.
                            result = { data: removed, error: null };
                        }
                    } else if (mode === "update") {
                        for (const row of rowsOf().filter(predicate)) {
                            Object.assign(row, patch);
                        }
                        result = { data: null, error: null };
                    } else {
                        const rows = rowsOf().filter(predicate).map((row) => ({ ...row }));
                        rows.sort((a, b) => {
                            for (const [column, ascending] of orders) {
                                const left = a[column] as string;
                                const right = b[column] as string;
                                if (left !== right) return (left < right ? -1 : 1) * (ascending ? 1 : -1);
                            }
                            return 0;
                        });
                        result = {
                            data: rows.slice(rangeFrom, rangeFrom + Math.min(limitCount, options.maxRows ?? Infinity)),
                            error: null,
                        };
                    }
                    return Promise.resolve(result).then(resolve, reject);
                },
            };
            return query;
        },
    };
    return { db: db as any, tables };
}

const ids = (rows: Row[] | undefined) => (rows ?? []).map((row) => row.id);

beforeEach(() => {
    access.projectRoles = {};
    access.skillRoles = {};
    access.checked = [];
    playbooks.refused = {};
    playbooks.canceled = [];
    playbooks.deleted = [];
    vi.stubEnv("DB_JOBS_ENABLED", "false");
    deleteFileMock.mockClear();
    deleteFileMock.mockResolvedValue(undefined as never);
    listFilesMock.mockClear();
    listFilesMock.mockResolvedValue([]);
});

// ---------------------------------------------------------------------------
// deleteAllUserChats
// ---------------------------------------------------------------------------

describe("deleteAllUserChats", () => {
    const fixture = () =>
        makeDb({
            chats: [
                { id: "c-personal", user_id: "u1", org_id: null },
                { id: "c-firm", user_id: "u1", org_id: "o1" },
                { id: "c-other-firm", user_id: "u1", org_id: "o2" },
                { id: "c-colleague", user_id: "u2", org_id: "o1" },
            ],
            tabular_reviews: [
                { id: "r-personal", user_id: "u1", org_id: null },
                // A colleague's review in a firm project the user can open.
                { id: "r-firm", user_id: "u2", project_id: "p-firm", org_id: "o1" },
                { id: "r-other-firm", user_id: "u1", org_id: "o2" },
            ],
            tabular_review_chats: [
                { id: "tc-personal", user_id: "u1", review_id: "r-personal" },
                // On a colleague's review in the firm: still the user's chat.
                { id: "tc-firm", user_id: "u1", review_id: "r-firm" },
                { id: "tc-other-firm", user_id: "u1", review_id: "r-other-firm" },
                { id: "tc-colleague", user_id: "u2", review_id: "r-firm" },
            ],
            word_documents: [
                { id: "wd1", user_id: "u1" },
                { id: "wd2", user_id: "u2" },
                // No chat about it any more: a link the add-in may reuse.
                { id: "wd3", user_id: "u1" },
            ],
            word_chats: [
                { id: "w-personal", user_id: "u1", word_document_id: "wd1", org_id: null },
                { id: "w-firm", user_id: "u1", word_document_id: "wd1", org_id: "o1" },
                { id: "w-colleague", user_id: "u2", word_document_id: "wd2", org_id: null },
            ],
            word_chat_messages: [
                { id: "wm-personal", chat_id: "w-personal" },
                { id: "wm-firm", chat_id: "w-firm" },
            ],
        });

    it("deletes only the user's Personal assistant, Word, and tabular chats", async () => {
        const { db, tables } = fixture();
        await expect(deleteAllUserChats(db, "u1", null, "u1@x.test")).resolves.toEqual({
            deleted: 3,
            kept: 0,
        });
        expect(ids(tables.chats)).toEqual(["c-firm", "c-other-firm", "c-colleague"]);
        expect(ids(tables.tabular_review_chats)).toEqual([
            "tc-firm",
            "tc-other-firm",
            "tc-colleague",
        ]);
        expect(ids(tables.word_chats)).toEqual(["w-firm", "w-colleague"]);
        expect(ids(tables.word_chat_messages)).toEqual(["wm-firm"]);
        // A link to a document open in Word holds no content and stays: removing
        // it would race the add-in starting a chat on it.
        expect(ids(tables.word_documents)).toEqual(["wd1", "wd2", "wd3"]);
    });

    it("deletes only the user's chats in the organization named", async () => {
        const { db, tables } = fixture();
        await expect(deleteAllUserChats(db, "u1", "o1", "u1@x.test")).resolves.toEqual({
            deleted: 3,
            kept: 0,
        });
        expect(ids(tables.chats)).toEqual([
            "c-personal",
            "c-other-firm",
            "c-colleague",
        ]);
        expect(ids(tables.tabular_review_chats)).toEqual([
            "tc-personal",
            "tc-other-firm",
            "tc-colleague",
        ]);
        expect(ids(tables.word_chats)).toEqual(["w-personal", "w-colleague"]);
        expect(ids(tables.word_chat_messages)).toEqual(["wm-personal"]);
        expect(ids(tables.word_documents)).toEqual(["wd1", "wd2", "wd3"]);
        // The reviews themselves stay.
        expect(tables.tabular_reviews).toHaveLength(3);
    });

    it("surfaces delete failures with context", async () => {
        const { db } = makeDb(
            { chats: [{ id: "c1", user_id: "u1" }], tabular_review_chats: [] },
            { deleteErrors: { chats: "boom" } },
        );
        await expect(deleteAllUserChats(db, "u1", null, "u1@x.test")).rejects.toThrow(
            "Failed to delete assistant chats: boom",
        );
    });

    describe("deletes only what the user could delete one chat at a time", () => {
        const roleFixture = () => {
            access.projectRoles = {
                "p-owner": "owner",
                "p-editor": "editor",
                "p-viewer": "viewer",
                "p-gone": null,
            };
            return makeDb({
                chats: [
                    { id: "c-standalone", user_id: "u1", project_id: null, org_id: null },
                    { id: "c-owner", user_id: "u1", project_id: "p-owner", org_id: null },
                    { id: "c-editor", user_id: "u1", project_id: "p-editor", org_id: null },
                    { id: "c-viewer", user_id: "u1", project_id: "p-viewer", org_id: null },
                    { id: "c-viewer-2", user_id: "u1", project_id: "p-viewer", org_id: null },
                    { id: "c-gone", user_id: "u1", project_id: "p-gone", org_id: null },
                ],
                tabular_reviews: [
                    { id: "r-viewer", user_id: "u2", project_id: "p-viewer", org_id: null },
                    { id: "r-gone", user_id: "u2", project_id: "p-gone", org_id: null },
                ],
                tabular_review_chats: [
                    // Review chats are creator-write: a Viewer may still
                    // delete their own thread on a review they can open.
                    { id: "tc-viewer", user_id: "u1", review_id: "r-viewer" },
                    { id: "tc-gone", user_id: "u1", review_id: "r-gone" },
                ],
                word_chats: [
                    { id: "w-personal", user_id: "u1", word_document_id: "wd1", org_id: null },
                ],
            });
        };

        it("keeps a viewer-creator's chats and counts them", async () => {
            const { db, tables } = roleFixture();
            await expect(deleteAllUserChats(db, "u1", null, "u1@x.test")).resolves.toEqual({
                // c-standalone, c-owner, c-editor, w-personal, tc-viewer
                deleted: 5,
                // c-viewer, c-viewer-2, c-gone, tc-gone
                kept: 4,
            });
            expect(ids(tables.chats)).toEqual(["c-viewer", "c-viewer-2", "c-gone"]);
            expect(ids(tables.tabular_review_chats)).toEqual(["tc-gone"]);
            expect(tables.word_chats).toEqual([]);
        });

        it("asks the access check about the user's own rows only", async () => {
            const { db } = roleFixture();
            await deleteAllUserChats(db, "u1", null, "u1@x.test");
            expect(access.checked.sort()).toEqual([
                "c-editor",
                "c-gone",
                "c-owner",
                "c-standalone",
                "c-viewer",
                "c-viewer-2",
                "r-gone",
                "r-viewer",
            ]);
        });

        it("reports nothing kept when there is nothing to delete", async () => {
            const { db } = makeDb({ chats: [], tabular_review_chats: [], word_chats: [] });
            await expect(deleteAllUserChats(db, "u1", null, "u1@x.test")).resolves.toEqual({
                deleted: 0,
                kept: 0,
            });
        });
    });
});

// ---------------------------------------------------------------------------
// deleteAllUserTabularReviews
// ---------------------------------------------------------------------------

describe("deleteAllUserTabularReviews", () => {
    const fixture = () =>
        makeDb({
            tabular_reviews: [
                { id: "r1", user_id: "u1", org_id: null },
                { id: "r2", user_id: "u1", org_id: null },
                { id: "r-firm", user_id: "u1", org_id: "o1" },
                { id: "r-other", user_id: "u2", org_id: null },
            ],
            tabular_review_chats: [
                { id: "rc1", review_id: "r1" },
                { id: "rc-firm", review_id: "r-firm" },
                { id: "rc-other", review_id: "r-other" },
            ],
            tabular_review_chat_messages: [
                { id: "rm1", chat_id: "rc1" },
                { id: "rm-other", chat_id: "rc-other" },
            ],
            tabular_cells: [
                { id: "cell1", review_id: "r1" },
                { id: "cell-other", review_id: "r-other" },
            ],
        });

    it("atomically cascades messages, chats, and cells with the Personal reviews", async () => {
        const { db, tables } = fixture();
        await expect(deleteAllUserTabularReviews(db, "u1", null, "u1@x.test")).resolves.toEqual({
            deleted: 2,
            kept: 0,
        });
        expect(ids(tables.tabular_reviews)).toEqual(["r-firm", "r-other"]);
        expect(ids(tables.tabular_review_chats)).toEqual(["rc-firm", "rc-other"]);
        expect(ids(tables.tabular_review_chat_messages)).toEqual(["rm-other"]);
        expect(ids(tables.tabular_cells)).toEqual(["cell-other"]);
    });

    it("deletes only the user's reviews in the organization named", async () => {
        const { db, tables } = fixture();
        await expect(deleteAllUserTabularReviews(db, "u1", "o1", "u1@x.test")).resolves.toEqual({
            deleted: 1,
            kept: 0,
        });
        expect(ids(tables.tabular_reviews)).toEqual(["r1", "r2", "r-other"]);
        expect(ids(tables.tabular_review_chats)).toEqual(["rc1", "rc-other"]);
    });

    it("returns 0 and deletes nothing for a user with no reviews", async () => {
        const { db, tables } = fixture();
        await expect(deleteAllUserTabularReviews(db, "u3", null, "u3@x.test")).resolves.toEqual({
            deleted: 0,
            kept: 0,
        });
        expect(tables.tabular_reviews).toHaveLength(4);
        expect(tables.tabular_cells).toHaveLength(2);
    });

    it("deletes only the reviews the user owns, keeping editor- and viewer-created ones", async () => {
        access.projectRoles = {
            "p-owner": "owner",
            "p-editor": "editor",
            "p-viewer": "viewer",
            "p-gone": null,
        };
        const { db, tables } = makeDb({
            tabular_reviews: [
                { id: "r-standalone", user_id: "u1", project_id: null, org_id: null },
                { id: "r-owner", user_id: "u1", project_id: "p-owner", org_id: null },
                { id: "r-editor", user_id: "u1", project_id: "p-editor", org_id: null },
                { id: "r-viewer", user_id: "u1", project_id: "p-viewer", org_id: null },
                { id: "r-gone", user_id: "u1", project_id: "p-gone", org_id: null },
            ],
            tabular_review_chats: [
                { id: "rc-viewer", review_id: "r-viewer" },
                { id: "rc-owner", review_id: "r-owner" },
            ],
        });
        await expect(deleteAllUserTabularReviews(db, "u1", null, "u1@x.test")).resolves.toEqual({
            deleted: 2,
            kept: 3,
        });
        expect(ids(tables.tabular_reviews)).toEqual(["r-editor", "r-viewer", "r-gone"]);
        // A kept review keeps its chats.
        expect(ids(tables.tabular_review_chats)).toEqual(["rc-viewer"]);
    });

    it("keeps a viewer-creator's review in an organization workspace too", async () => {
        access.projectRoles = { "p-firm": "viewer" };
        const { db, tables } = makeDb({
            tabular_reviews: [
                { id: "r-firm-standalone", user_id: "u1", project_id: null, org_id: "o1" },
                { id: "r-firm-viewer", user_id: "u1", project_id: "p-firm", org_id: "o1" },
                { id: "r-personal", user_id: "u1", project_id: null, org_id: null },
            ],
        });
        await expect(deleteAllUserTabularReviews(db, "u1", "o1", "u1@x.test")).resolves.toEqual({
            deleted: 1,
            kept: 1,
        });
        expect(ids(tables.tabular_reviews)).toEqual(["r-firm-viewer", "r-personal"]);
    });
});

// ---------------------------------------------------------------------------
// deleteAllUserLibrary / deleteAllUserSkills / deleteAllUserPlaybooks
// ---------------------------------------------------------------------------

describe("deleteAllUserLibrary", () => {
    const doc = (id: string, fields: Row = {}): Row => ({
        id,
        user_id: "u1",
        project_id: null,
        org_id: null,
        skill_id: null,
        library_kind: "file",
        ...fields,
    });
    const fixture = () =>
        makeDb({
            documents: [
                doc("file", { library_folder_id: "folder" }),
                doc("template", { library_kind: "template" }),
                doc("firm-file", { org_id: "o1" }),
                doc("project-doc", { project_id: "p1" }),
                doc("skill-asset", { skill_id: "s1", library_kind: "skill_asset" }),
                doc("colleague-file", { user_id: "u2" }),
            ],
            document_versions: [
                { id: "v-file", document_id: "file", storage_path: "documents/u1/file/v1.docx" },
                { id: "v-firm", document_id: "firm-file", storage_path: "documents/u1/firm-file/v1.docx" },
            ],
            library_folders: [
                { id: "folder", user_id: "u1", org_id: null, parent_folder_id: null },
                { id: "subfolder", user_id: "u1", org_id: null, parent_folder_id: "folder" },
                { id: "firm-folder", user_id: "u1", org_id: "o1", parent_folder_id: null },
                { id: "colleague-folder", user_id: "u2", org_id: null, parent_folder_id: null },
            ],
        });

    it("deletes the user's Personal files, templates, folders and their stored versions", async () => {
        const { db, tables } = fixture();
        await expect(deleteAllUserLibrary(db, "u1", null)).resolves.toEqual({ deleted: 2, kept: 0 });
        expect(ids(tables.documents)).toEqual([
            "firm-file",
            "project-doc",
            "skill-asset",
            "colleague-file",
        ]);
        expect(ids(tables.library_folders)).toEqual(["firm-folder", "colleague-folder"]);
        expect(ids(tables.document_versions)).toEqual(["v-firm"]);
        expect(deleteFileMock).toHaveBeenCalledWith("documents/u1/file/v1.docx");
        expect(deleteFileMock).not.toHaveBeenCalledWith("documents/u1/firm-file/v1.docx");
    });

    it("deletes only the user's library in the organization named", async () => {
        const { db, tables } = fixture();
        await expect(deleteAllUserLibrary(db, "u1", "o1")).resolves.toEqual({ deleted: 1, kept: 0 });
        expect(ids(tables.documents)).not.toContain("firm-file");
        expect(ids(tables.documents)).toContain("file");
        expect(ids(tables.library_folders)).toEqual(["folder", "subfolder", "colleague-folder"]);
    });

    it("surfaces delete failures with context", async () => {
        const { db } = makeDb(
            { documents: [doc("file")] },
            { deleteErrors: { documents: "boom" } },
        );
        await expect(deleteAllUserLibrary(db, "u1", null)).rejects.toThrow(
            /Failed to delete library documents/,
        );
    });
});

describe("deleteAllUserSkills", () => {
    const fixture = () =>
        makeDb({
            skills: [
                { id: "s1", user_id: "u1", org_id: null },
                { id: "s-firm", user_id: "u1", org_id: "o1", visibility: "organization" },
                { id: "s-other", user_id: "u2", org_id: null },
            ],
            documents: [
                { id: "asset", user_id: "u1", skill_id: "s1", project_id: null, library_kind: "skill_asset" },
                { id: "firm-asset", user_id: "u1", skill_id: "s-firm", project_id: null, library_kind: "skill_asset" },
            ],
            document_versions: [
                { id: "v-asset", document_id: "asset", storage_path: "documents/u1/asset/v1.md" },
            ],
            quick_actions: [
                { id: "qa", user_id: "u1", skill_id: "s1" },
                { id: "qa-other", user_id: "u1", skill_id: "s-other" },
            ],
        });

    it("deletes the user's Personal skills with their assets", async () => {
        const { db, tables } = fixture();
        await expect(deleteAllUserSkills(db, "u1", null, "u1@example.test")).resolves.toEqual({ deleted: 1, kept: 0 });
        expect(ids(tables.skills)).toEqual(["s-firm", "s-other"]);
        expect(ids(tables.documents)).toEqual(["firm-asset"]);
        expect(ids(tables.quick_actions)).toEqual(["qa-other"]);
        expect(deleteFileMock).toHaveBeenCalledWith("documents/u1/asset/v1.md");
    });

    it("deletes only the skills the user created in the organization named", async () => {
        const { db, tables } = fixture();
        await expect(deleteAllUserSkills(db, "u1", "o1", "u1@example.test")).resolves.toEqual({ deleted: 1, kept: 0 });
        expect(ids(tables.skills)).toEqual(["s1", "s-other"]);
        expect(ids(tables.documents)).toEqual(["asset"]);
    });

    it("keeps a skill the user could not delete on its own, and counts it", async () => {
        const { db, tables } = makeDb({
            skills: [
                { id: "s-owned", user_id: "u1", org_id: "o1" },
                { id: "s-demoted", user_id: "u1", org_id: "o1" },
                { id: "s-gone", user_id: "u1", org_id: "o1" },
            ],
        });
        // An override took them off one; they can no longer open another.
        access.skillRoles = { "s-demoted": "editor", "s-gone": null };

        await expect(deleteAllUserSkills(db, "u1", "o1", "u1@example.test")).resolves.toEqual({
            deleted: 1,
            kept: 2,
        });
        expect(ids(tables.skills)).toEqual(["s-demoted", "s-gone"]);
    });
});

describe("deleteAllUserPlaybooks", () => {
    const fixture = () =>
        makeDb({
            playbooks: [
                { id: "pb", user_id: "u1", org_id: null, source_storage_key: "playbooks/u1/pb/source.docx" },
                { id: "pb-firm", user_id: "u1", org_id: "o1", visibility: "organization" },
                { id: "pb-colleague", user_id: "u2", org_id: "o1", visibility: "organization" },
                { id: "pb-other", user_id: "u2", org_id: null },
            ],
            playbook_sources: [
                { id: "src", playbook_id: "pb", storage_key: "playbooks/u1/pb/sources/a.pdf" },
            ],
            playbook_shares: [{ id: "share", playbook_id: "pb", shared_with_email: "x@example.test" }],
            playbook_runs: [
                { id: "run-own", playbook_id: "pb", user_id: "u1" },
                { id: "run-on-colleague", playbook_id: "pb-colleague", user_id: "u1" },
                { id: "run-colleague", playbook_id: "pb-colleague", user_id: "u2" },
                { id: "run-on-other", playbook_id: "pb-other", user_id: "u1" },
            ],
            playbook_imports: [
                { id: "import-done", user_id: "u1", org_id: null, status: "completed" },
                { id: "import-running", user_id: "u1", org_id: null, status: "running" },
                { id: "import-firm", user_id: "u1", org_id: "o1", status: "failed" },
            ],
        });

    it("deletes the user's Personal playbooks, their files, runs and imports, stopping a running import first", async () => {
        const { db, tables } = fixture();
        // The playbook, and their review of someone else's Personal playbook.
        await expect(deleteAllUserPlaybooks(db, "u1", null, "u1@example.test")).resolves.toEqual({
            deleted: 2,
            kept: 0,
        });
        expect(ids(tables.playbooks)).toEqual(["pb-firm", "pb-colleague", "pb-other"]);
        expect(tables.playbook_sources).toEqual([]);
        expect(tables.playbook_shares).toEqual([]);
        expect(ids(tables.playbook_runs)).toEqual(["run-on-colleague", "run-colleague"]);
        expect(ids(tables.playbook_imports)).toEqual(["import-firm"]);
        expect(playbooks.canceled).toEqual(["import-running"]);
        // Each through its own single delete.
        expect(playbooks.deleted).toEqual(["pb", "run-on-other"]);
    });

    it("keeps what the single deletes refuse, and counts it", async () => {
        const { db, tables } = fixture();
        // No longer the playbook's Owner; a review its playbook's owner removed.
        playbooks.refused = { "pb-firm": 403, "run-on-colleague": 404 };

        await expect(deleteAllUserPlaybooks(db, "u1", "o1", "u1@example.test")).resolves.toEqual({
            deleted: 0,
            kept: 2,
        });
        expect(ids(tables.playbooks)).toContain("pb-firm");
        expect(ids(tables.playbook_runs)).toContain("run-on-colleague");
    });

    it("fails on a refusal that is not about permission", async () => {
        const { db } = fixture();
        playbooks.refused = { pb: 400 };
        await expect(deleteAllUserPlaybooks(db, "u1", null, "u1@example.test")).rejects.toThrow("refused");
    });

    it("deletes the playbooks the user created in the organization named and their reviews there", async () => {
        const { db, tables } = fixture();
        await expect(deleteAllUserPlaybooks(db, "u1", "o1", "u1@example.test")).resolves.toEqual({
            deleted: 2,
            kept: 0,
        });
        expect(ids(tables.playbooks)).toEqual(["pb", "pb-colleague", "pb-other"]);
        // A colleague's playbook and their own runs stay; this user's review with it goes.
        expect(ids(tables.playbook_runs)).toEqual(["run-own", "run-colleague", "run-on-other"]);
        expect(ids(tables.playbook_imports)).toEqual(["import-done", "import-running"]);
        expect(playbooks.canceled).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
// deleteUserProjects
// ---------------------------------------------------------------------------

describe("deleteUserProjects", () => {
    const fixture = (options: { deleteErrors?: Record<string, string> } = {}) =>
        makeDb({
            projects: [
                { id: "p1", user_id: "u1", org_id: null },
                { id: "p2", user_id: "u1", org_id: null },
                { id: "p-other", user_id: "u2", org_id: null },
            ],
            documents: [
                { id: "d1", user_id: "u1", project_id: "p1" },
                { id: "d-loose", user_id: "u1", project_id: null },
                { id: "d-other", user_id: "u2", project_id: "p-other" },
            ],
            document_versions: [
                {
                    id: "v1",
                    document_id: "d1",
                    storage_path: "documents/u1/d1/source.pdf",
                    pdf_storage_path: "documents/u1/d1/converted.pdf",
                },
                {
                    id: "v-other",
                    document_id: "d-other",
                    storage_path: "documents/u2/d-other/source.pdf",
                    pdf_storage_path: null,
                },
            ],
            chats: [
                { id: "c1", project_id: "p1" },
                { id: "c-other", project_id: "p-other" },
            ],
            chat_messages: [
                { id: "m1", chat_id: "c1" },
                { id: "m-other", chat_id: "c-other" },
            ],
            tabular_reviews: [
                { id: "r1", project_id: "p1" },
                { id: "r-other", project_id: "p-other" },
            ],
            tabular_review_chats: [
                { id: "rc1", review_id: "r1" },
                { id: "rc-other", review_id: "r-other" },
            ],
            tabular_review_chat_messages: [
                { id: "rm1", chat_id: "rc1" },
                { id: "rm-other", chat_id: "rc-other" },
            ],
            tabular_cells: [
                { id: "cell1", review_id: "r1" },
                { id: "cell-other", review_id: "r-other" },
            ],
            project_subfolders: [
                { id: "f1", project_id: "p1" },
                { id: "f-other", project_id: "p-other" },
            ],
            memory_files: [
                {
                    id: "memory-p1",
                    scope: "project",
                    project_id: "p1",
                    enabled: true,
                },
                {
                    id: "memory-p2",
                    scope: "project",
                    project_id: "p2",
                    enabled: true,
                },
                {
                    id: "memory-other",
                    scope: "project",
                    project_id: "p-other",
                    enabled: true,
                },
            ],
        }, options);

    it("cascades project contents and storage files for owned projects", async () => {
        const { db, tables } = fixture();
        await expect(deleteUserProjects(db, "u1", null)).resolves.toBe(2);

        expect(ids(tables.projects)).toEqual(["p-other"]);
        expect(ids(tables.documents)).toEqual(["d-loose", "d-other"]);
        expect(ids(tables.chats)).toEqual(["c-other"]);
        expect(ids(tables.chat_messages)).toEqual(["m-other"]);
        expect(ids(tables.tabular_reviews)).toEqual(["r-other"]);
        expect(ids(tables.tabular_review_chats)).toEqual(["rc-other"]);
        expect(ids(tables.tabular_review_chat_messages)).toEqual(["rm-other"]);
        expect(ids(tables.tabular_cells)).toEqual(["cell-other"]);
        expect(ids(tables.project_subfolders)).toEqual(["f-other"]);
        // Deleted projects' memory is emptied under its row lock before the
        // rows cascade; a colleague's surviving project keeps its own.
        expect(
            (tables.memory_files ?? []).map((row) => [row.id, row.content]),
        ).toEqual([["memory-other", undefined]]);
        expect(
            (tables.db_jobs ?? []).filter(
                (job) => job.kind === "storage.cleanup",
            ),
        ).toEqual([]);

        const deletedPaths = deleteFileMock.mock.calls.map(([path]) => path);
        expect(deletedPaths.sort()).toEqual([
            "documents/u1/d1/converted.pdf",
            "documents/u1/d1/source.pdf",
            // The read_document text cache lives outside the per-user
            // prefixes, so this walk is the only thing that can reach it.
            "extracted-text/v1.txt",
        ]);
    });

    it("returns 0 when the user owns no projects", async () => {
        const { db, tables } = fixture();
        await expect(deleteUserProjects(db, "u3", null)).resolves.toBe(0);
        expect(tables.projects).toHaveLength(3);
        expect(deleteFileMock).not.toHaveBeenCalled();
    });

    it("leaves storage untouched when a row deletion fails mid-cascade", async () => {
        // Same ordering contract as account deletion: bytes go last, so a
        // failed cascade leaves rows AND bytes for the retry instead of
        // surviving documents whose versions all 404.
        const { db } = fixture({
            deleteErrors: { projects: "connection reset" },
        });

        await expect(deleteUserProjects(db, "u1", null)).rejects.toThrow();
        expect(deleteFileMock).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
// deleteUserAccountData
// ---------------------------------------------------------------------------

describe("deleteUserAccountData", () => {
    const fixture = (options: { deleteErrors?: Record<string, string> } = {}) =>
        makeDb({
            projects: [
                { id: "p1", user_id: "u1", org_id: null },
                {
                    id: "p-other",
                    user_id: "u2",
                    org_id: null,
                },
            ],
            project_access_grants: [
                {
                    id: "g-u1",
                    project_id: "p-other",
                    email: "u1@example.com",
                    role: "member",
                },
                {
                    id: "g-keep",
                    project_id: "p-other",
                    email: "keep@example.com",
                    role: "viewer",
                },
            ],
            tabular_review_access_grants: [
                {
                    id: "rg-u1",
                    tabular_review_id: "r-other",
                    email: "u1@example.com",
                    role: "member",
                },
                {
                    id: "rg-keep",
                    tabular_review_id: "r-other",
                    email: "keep@example.com",
                    role: "viewer",
                },
            ],
            tabular_reviews: [
                { id: "r1", user_id: "u1" },
                { id: "r-other", user_id: "u2" },
            ],
            documents: [
                { id: "d1", user_id: "u1", project_id: null },
                // Guest doc uploaded by another user into u1's project: deleted too.
                { id: "d-guest", user_id: "u2", project_id: "p1" },
                { id: "d-other", user_id: "u2", project_id: "p-other" },
            ],
            document_versions: [
                {
                    id: "v1",
                    document_id: "d1",
                    storage_path: "documents/u1/d1/source.pdf",
                    pdf_storage_path: "documents/u1/d1/converted.pdf",
                },
                {
                    id: "v-guest",
                    document_id: "d-guest",
                    storage_path: "documents/u2/d-guest/source.docx",
                    pdf_storage_path: null,
                },
                {
                    id: "v-other",
                    document_id: "d-other",
                    storage_path: "documents/u2/d-other/source.pdf",
                    pdf_storage_path: null,
                },
            ],
            chats: [
                { id: "c1", user_id: "u1" },
                { id: "c-other", user_id: "u2" },
            ],
            chat_access_grants: [
                {
                    id: "cg-u1",
                    chat_id: "c-other",
                    email: "u1@example.com",
                    role: "member",
                },
                {
                    id: "cg-keep",
                    chat_id: "c-other",
                    email: "keep@example.com",
                    role: "viewer",
                },
            ],
            tabular_review_chats: [{ id: "rc1", user_id: "u1" }],
            project_subfolders: [
                { id: "f1", user_id: "u1", project_id: "p1" },
                { id: "contributed", user_id: "u1", project_id: "p-other", parent_folder_id: null },
                { id: "nested", user_id: "u2", project_id: "p-other", parent_folder_id: "contributed" },
            ],
            hidden_skills: [{ id: "h1", user_id: "u1" }],
            skill_open_source_submissions: [
                { id: "s1", submitted_by_user_id: "u1" },
            ],
            skill_shares: [
                { id: "ws-by", shared_by_user_id: "u1", shared_with_email: "x@y.z" },
                {
                    id: "ws-to",
                    shared_by_user_id: "u2",
                    shared_with_email: "u1@example.com",
                },
                {
                    id: "ws-keep",
                    shared_by_user_id: "u2",
                    shared_with_email: "keep@example.com",
                },
            ],
            skills: [
                { id: "w1", user_id: "u1" },
                { id: "w-other", user_id: "u2" },
            ],
            organizations: [
                { id: "personal-u1", kind: "personal", personal_user_id: "u1" },
            ],
            audit_events: [
                { id: "a1", user_id: "u1", org_id: null, user_email: "u1@example.com" },
                { id: "a2", user_id: "u1", org_id: "personal-u1", user_email: "u1@example.com" },
                { id: "a-org", user_id: "u1", org_id: "team-1", user_email: "u1@example.com", action: "org.private_content.opened" },
                { id: "a-departed", user_id: "u1", org_id: "team-1", user_email: null, action: "org.departure.member.departed" },
                { id: "a-other", user_id: "u2", org_id: "team-1", user_email: null },
            ],
            memory_files: [
                {
                    id: "memory-u1",
                    scope: "user",
                    user_id: "u1",
                    enabled: true,
                },
                {
                    id: "memory-p1",
                    scope: "project",
                    project_id: "p1",
                    enabled: true,
                },
                {
                    id: "memory-p-other",
                    scope: "project",
                    project_id: "p-other",
                    enabled: true,
                },
            ],
        }, options);

    it("removes the user's rows, files, and share references everywhere", async () => {
        const { db, tables } = fixture();
        listFilesMock.mockImplementation(async (prefix: string) =>
            prefix === "documents/u1/"
                ? ["documents/u1/orphan.bin"]
                : prefix === "exports/u1/"
                  ? ["exports/u1/e1-account.json"]
                  : [],
        );

        await deleteUserAccountData(db, "u1", " U1@Example.COM ");

        // Owned docs and guest docs inside owned projects are gone.
        expect(ids(tables.documents)).toEqual(["d-other"]);
        expect(ids(tables.projects)).toEqual(["p-other"]);
        expect(ids(tables.chats)).toEqual(["c-other"]);
        expect(tables.tabular_review_chats).toEqual([]);
        expect(ids(tables.tabular_reviews)).toEqual(["r-other"]);
        expect(tables.project_subfolders).toEqual([
            { id: "contributed", user_id: null, project_id: "p-other", parent_folder_id: null },
            { id: "nested", user_id: "u2", project_id: "p-other", parent_folder_id: "contributed" },
        ]);
        expect(tables.hidden_skills).toEqual([]);
        expect(tables.skill_open_source_submissions).toEqual([]);
        expect(ids(tables.skills)).toEqual(["w-other"]);

        // Personal audit rows carry PII (email, titles, prompt excerpts) and
        // are purged: those outside any organization and those of the
        // personal workspace. A team organization's rows are its record and
        // still say who acted, including rows a database function wrote
        // without an email. Deleting an account must not erase attribution.
        expect(tables.audit_events).toEqual([
            { id: "a-org", user_id: "u1", org_id: "team-1", user_email: "u1@example.com", action: "org.private_content.opened" },
            { id: "a-departed", user_id: "u1", org_id: "team-1", user_email: "U1@Example.COM", action: "org.departure.member.departed" },
            { id: "a-other", user_id: "u2", org_id: "team-1", user_email: null },
        ]);

        // Private app memory and personal-project memory are emptied under
        // their row locks before their owner rows cascade. A colleague's
        // surviving project memory is not this account's data.
        expect(
            (tables.memory_files ?? []).map((row) => ({
                id: row.id,
                enabled: row.enabled,
                content: row.content,
            })),
        ).toEqual([
            // The app file is emptied and fenced here; its row goes with the
            // auth.users cascade.
            { id: "memory-u1", enabled: false, content: "" },
            // A colleague's project keeps its own shared memory.
            { id: "memory-p-other", enabled: true, content: undefined },
        ]);

        // Shares by the user and shares to the user's email are both removed.
        expect(ids(tables.skill_shares)).toEqual(["ws-keep"]);

        // The user's project access grants are revoked and other
        // collaborators' grants are preserved.
        expect(
            tables.project_access_grants.map((row) => row.id),
        ).toEqual(["g-keep"]);
        expect(
            tables.tabular_review_access_grants.map((row) => row.id),
        ).toEqual(["rg-keep"]);
        expect(tables.chat_access_grants.map((row) => row.id)).toEqual([
            "cg-keep",
        ]);

        // Version files for deleted docs plus orphans under the user's prefix.
        const deletedPaths = deleteFileMock.mock.calls.map(([path]) => path);
        expect(deletedPaths.sort()).toEqual([
            "documents/u1/d1/converted.pdf",
            "documents/u1/d1/source.pdf",
            "documents/u1/orphan.bin",
            "documents/u2/d-guest/source.docx",
            // Export artifacts hold a full copy of the account's data;
            // erasure must purge them with the rest.
            "exports/u1/e1-account.json",
            // Version-id-keyed text caches: not under any user prefix, so
            // account erasure would leak them without this.
            "extracted-text/v-guest.txt",
            "extracted-text/v1.txt",
        ]);
        expect(listFilesMock).toHaveBeenCalledWith("documents/u1/");
        expect(listFilesMock).toHaveBeenCalledWith("exports/u1/");
    });

    // Erasure's last steps are org settlement and — in the caller — the auth
    // user itself. An object store that refuses DELETE must not abort the
    // cascade before them: that combination leaves the content erased and the
    // login still working. The trigger's db_jobs rows stay pending, so the
    // bytes are still owned by a retryable record.
    it("deletes the user's playbooks, runs, imports and shares with their files", async () => {
        const { db, tables } = makeDb({
            playbooks: [
                {
                    id: "pb1",
                    user_id: "u1",
                    org_id: null,
                    visibility: "private",
                    source_storage_key: "playbooks/u1/pb1/source-a.docx",
                },
                { id: "pb-other", user_id: "u2", org_id: null, visibility: "private" },
            ],
            playbook_sources: [
                {
                    id: "src1",
                    playbook_id: "pb1",
                    storage_key: "playbooks/u1/pb1/sources/src1.pdf",
                },
            ],
            playbook_runs: [
                { id: "run-own", playbook_id: "pb1", user_id: "u1" },
                { id: "run-on-other", playbook_id: "pb-other", user_id: "u1" },
                { id: "run-colleague", playbook_id: "pb-other", user_id: "u2" },
            ],
            playbook_imports: [
                { id: "import-own", user_id: "u1" },
                { id: "import-other", user_id: "u2" },
            ],
            playbook_shares: [
                { id: "share-to-u1", playbook_id: "pb-other", shared_with_email: "u1@example.com" },
                { id: "share-keep", playbook_id: "pb-other", shared_with_email: "keep@example.com" },
            ],
        });
        listFilesMock.mockImplementation(async (prefix: string) =>
            prefix === "playbooks/u1/"
                ? [
                      "playbooks/u1/pb1/source-a.docx",
                      "playbooks/u1/pb1/sources/src1.pdf",
                      // A staged upload an interrupted import never read.
                      "playbooks/u1/imports/staged.docx",
                  ]
                : [],
        );

        await deleteUserAccountData(db, "u1", "U1@example.com");

        expect(ids(tables.playbooks)).toEqual(["pb-other"]);
        expect(tables.playbook_sources).toEqual([]);
        expect(ids(tables.playbook_runs)).toEqual(["run-colleague"]);
        expect(ids(tables.playbook_imports)).toEqual(["import-other"]);
        expect(ids(tables.playbook_shares)).toEqual(["share-keep"]);
        expect(deleteFileMock.mock.calls.map(([path]) => path).sort()).toEqual([
            "playbooks/u1/imports/staged.docx",
            "playbooks/u1/pb1/source-a.docx",
            "playbooks/u1/pb1/sources/src1.pdf",
        ]);
    });

    it("finishes the cascade when the object store refuses a delete", async () => {
        const { db, tables } = fixture();
        deleteFileMock.mockRejectedValue(new Error("storage unavailable"));
        await expect(
            deleteUserAccountData(db, "u1", "u1@example.com"),
        ).resolves.toBeUndefined();
        expect(deleteFileMock).toHaveBeenCalled();
        // Everything after the cleanup step still ran.
        expect(ids(tables.documents)).toEqual(["d-other"]);
        expect(ids(tables.projects)).toEqual(["p-other"]);
    });

    it("treats document/skill prefix cleanup as best-effort", async () => {
        const { db, tables } = fixture();
        // Orphan sweep failing is tolerable: version-linked files were
        // already deleted (throwing) via the document_versions walk.
        listFilesMock.mockImplementation(async (prefix: string) => {
            if (prefix === "exports/u1/") return [];
            throw new Error("storage unavailable");
        });
        await expect(
            deleteUserAccountData(db, "u1", "u1@example.com"),
        ).resolves.toBeUndefined();
        expect(ids(tables.documents)).toEqual(["d-other"]);
    });

    // The exports/ prefix is different in kind from the orphan sweep: each
    // object under it is a complete copy of the account's data, and once the
    // account.delete job purges the user's db_jobs rows this listing is the
    // last enumeration of those objects anywhere. A swallowed failure here
    // means the deletion "succeeds" while a full export survives with nothing
    // left to retry its removal — so failures must propagate and let the
    // durable job retry.
    it("propagates an export-prefix listing failure so the durable job retries", async () => {
        const { db } = fixture();
        listFilesMock.mockImplementation(async (prefix: string) => {
            if (prefix === "exports/u1/") throw new Error("storage unavailable");
            return [];
        });
        await expect(
            deleteUserAccountData(db, "u1", "u1@example.com"),
        ).rejects.toThrow(/export/i);
    });

    it("propagates an export-artifact delete failure so the durable job retries", async () => {
        const { db } = fixture();
        listFilesMock.mockImplementation(async (prefix: string) =>
            prefix === "exports/u1/" ? ["exports/u1/e1-account.json"] : [],
        );
        deleteFileMock.mockImplementation(async (path: string) => {
            if (path === "exports/u1/e1-account.json")
                throw new Error("storage unavailable");
        });
        await expect(
            deleteUserAccountData(db, "u1", "u1@example.com"),
        ).rejects.toThrow(/export/i);
    });

    it("keeps every storage byte until the last doomed row is gone", async () => {
        // Nothing here is transactional. If any row deletion fails, the
        // request 500s and the account survives — so the bytes must still
        // be there for the retry. Files deleted BEFORE the rows meant a
        // mid-sequence failure left a live account whose every document
        // 404s. A failure injected into one of the by-user deletions must
        // now abort the cleanup with storage untouched.
        const { db, tables } = fixture({
            deleteErrors: { chats: "connection reset" },
        });

        await expect(
            deleteUserAccountData(db, "u1", "u1@example.com"),
        ).rejects.toThrow(/Failed to delete account data/);

        expect(deleteFileMock).not.toHaveBeenCalled();
        // The account's chats are still there for the retry to find.
        expect(ids(tables.chats)).toContain("c1");
    });

    it("skips share scrubbing when no email is known", async () => {
        const { db, tables } = fixture();
        await deleteUserAccountData(db, "u1", null);
        // Rows referencing the email by value are left in place...
        expect(
            tables.project_access_grants.map((row) => row.id),
        ).toEqual(["g-u1", "g-keep"]);
        expect(tables.chat_access_grants.map((row) => row.id)).toEqual([
            "cg-u1",
            "cg-keep",
        ]);
        expect(
            tables.tabular_review_access_grants.map((row) => row.id),
        ).toEqual(["rg-u1", "rg-keep"]);
        expect(ids(tables.skill_shares)).toEqual(["ws-to", "ws-keep"]);
        // ...but the user's own data is still deleted.
        expect(ids(tables.documents)).toEqual(["d-other"]);
        expect(tables.skills.map((row) => row.id)).toEqual(["w-other"]);
    });
});

// ---------------------------------------------------------------------------
// deleteUserAccountData — what the organization keeps
// ---------------------------------------------------------------------------

describe("deleteUserAccountData organization retention", () => {
    // u1 is leaving. u2 stays. "org-1" owns two projects: one u1 opened and
    // one u2 opened that u1 contributed to. Everything org-owned survives
    // with user_id blanked; everything personal is destroyed.
    const fixture = () =>
        makeDb({
            projects: [
                { id: "p-own-org", user_id: "u1", org_id: "org-1" },
                { id: "p-colleague", user_id: "u2", org_id: "org-1" },
                { id: "p-personal", user_id: "u1", org_id: null },
            ],
            documents: [
                { id: "d-own-org", user_id: "u1", project_id: "p-own-org", org_id: "org-1" },
                { id: "d-colleague", user_id: "u1", project_id: "p-colleague", org_id: "org-1" },
                { id: "d-loose-org", user_id: "u1", project_id: null, org_id: "org-1" },
                { id: "d-personal", user_id: "u1", project_id: "p-personal", org_id: null },
                { id: "d-loose-personal", user_id: "u1", project_id: null, org_id: null },
                // Skill assets are documents rows since 20260901_03 —
                // deliberately with no org_id of their own, the shape legacy
                // migrated assets have: only skill_id ties them to the
                // tenant.
                { id: "wa-org", user_id: "u1", project_id: null, org_id: null, skill_id: "w-org" },
                { id: "wa-personal", user_id: "u1", project_id: null, org_id: null, skill_id: "w-personal" },
            ],
            document_versions: [
                {
                    id: "v-colleague",
                    document_id: "d-colleague",
                    storage_path: "documents/u1/d-colleague/source.pdf",
                    pdf_storage_path: null,
                },
                {
                    id: "v-personal",
                    document_id: "d-personal",
                    storage_path: "documents/u1/d-personal/source.pdf",
                    pdf_storage_path: null,
                },
                {
                    id: "v-wa-org",
                    document_id: "wa-org",
                    storage_path: "workflow-references/u1/w-org/wr-org/abc.pdf",
                    pdf_storage_path: null,
                },
                {
                    id: "v-wa-personal",
                    document_id: "wa-personal",
                    storage_path:
                        "workflow-references/u1/w-personal/wr-personal/def.pdf",
                    pdf_storage_path: null,
                },
            ],
            chats: [
                { id: "ch-colleague", user_id: "u1", project_id: "p-colleague" },
                { id: "ch-personal", user_id: "u1", project_id: null },
            ],
            project_subfolders: [
                { id: "f-colleague", user_id: "u1", project_id: "p-colleague" },
                { id: "f-personal", user_id: "u1", project_id: "p-personal" },
            ],
            tabular_reviews: [
                { id: "r-org", user_id: "u1", project_id: "p-colleague", org_id: "org-1" },
                { id: "r-personal", user_id: "u1", project_id: null, org_id: null },
            ],
            tabular_review_chats: [
                { id: "rc-org", user_id: "u1", review_id: "r-org" },
                { id: "rc-personal", user_id: "u1", review_id: "r-personal" },
            ],
            skills: [
                { id: "w-org", user_id: "u1", org_id: "org-1" },
                { id: "w-personal", user_id: "u1", org_id: null },
            ],
        });

    const row = (rows: Row[] | undefined, id: string) =>
        (rows ?? []).find((candidate) => candidate.id === id);

    it("keeps the leaver's content inside a COLLEAGUE's org project", async () => {
        // The case the first cut missed: retention keyed on "org projects
        // this user created", so a departing associate's uploads into a
        // partner's matter were deleted with their account.
        const { db, tables } = fixture();
        await deleteUserAccountData(db, "u1", null);

        expect(row(tables.documents, "d-colleague")).toMatchObject({
            user_id: null,
            project_id: "p-colleague",
        });
        expect(row(tables.chats, "ch-colleague")?.user_id).toBeNull();
        expect(row(tables.project_subfolders, "f-colleague")?.user_id).toBeNull();
        expect(row(tables.tabular_reviews, "r-org")?.user_id).toBeNull();

        // And the colleague's own project does NOT change hands.
        expect(row(tables.projects, "p-colleague")?.user_id).toBe("u2");
    });

    it("detaches the org projects the leaver created, contents included", async () => {
        const { db, tables } = fixture();
        await deleteUserAccountData(db, "u1", null);

        expect(row(tables.projects, "p-own-org")?.user_id).toBeNull();
        expect(row(tables.documents, "d-own-org")?.user_id).toBeNull();
    });

    it("keeps org-tagged content that sits outside any project", async () => {
        const { db, tables } = fixture();
        await deleteUserAccountData(db, "u1", null);

        expect(row(tables.documents, "d-loose-org")?.user_id).toBeNull();
    });

    it("keeps org skills and the asset documents they depend on", async () => {
        // documents.skill_id cascades from skills, so a surviving org
        // skill whose assets were deleted with their uploader would still
        // be there and no longer work. The asset carries no org_id of its
        // own (the migrated legacy shape) — the skill's org is the claim.
        const { db, tables } = fixture();
        await deleteUserAccountData(db, "u1", null);

        expect(row(tables.skills, "w-org")?.user_id).toBeNull();
        expect(row(tables.documents, "wa-org")?.user_id).toBeNull();
    });

    it("keeps the review chat attached to a surviving org review", async () => {
        const { db, tables } = fixture();
        await deleteUserAccountData(db, "u1", null);

        expect(row(tables.tabular_review_chats, "rc-org")?.user_id).toBeNull();
    });

    it("still destroys everything personal", async () => {
        const { db, tables } = fixture();
        await deleteUserAccountData(db, "u1", null);

        expect(row(tables.projects, "p-personal")).toBeUndefined();
        expect(row(tables.documents, "d-personal")).toBeUndefined();
        expect(row(tables.documents, "d-loose-personal")).toBeUndefined();
        expect(row(tables.chats, "ch-personal")).toBeUndefined();
        expect(row(tables.project_subfolders, "f-personal")).toBeUndefined();
        expect(row(tables.tabular_reviews, "r-personal")).toBeUndefined();
        expect(row(tables.tabular_review_chats, "rc-personal")).toBeUndefined();
        expect(row(tables.skills, "w-personal")).toBeUndefined();
        expect(row(tables.documents, "wa-personal")).toBeUndefined();
    });

    it("deletes storage only for the documents it actually destroys", async () => {
        const { db } = fixture();
        await deleteUserAccountData(db, "u1", null);

        const deleted = deleteFileMock.mock.calls.map(([path]) => path);
        expect(deleted).toContain("documents/u1/d-personal/source.pdf");
        expect(deleted).not.toContain("documents/u1/d-colleague/source.pdf");
    });

    it("hands the leaver's public org playbooks to an org owner and deletes the private ones", async () => {
        const { db, tables } = fixture();
        tables.org_members = [
            { org_id: "org-1", user_id: "u2", role: "owner" },
        ];
        tables.playbooks = [
            {
                id: "pb-public",
                user_id: "u1",
                org_id: "org-1",
                visibility: "organization",
                source_storage_key: "playbooks/u1/pb-public/source-a.docx",
            },
            {
                id: "pb-private",
                user_id: "u1",
                org_id: "org-1",
                visibility: "private",
                source_storage_key: "playbooks/u1/pb-private/source-b.docx",
            },
        ];
        tables.playbook_sources = [
            {
                id: "src-public",
                playbook_id: "pb-public",
                storage_key: "playbooks/u1/pb-public/sources/src.pdf",
            },
        ];
        listFilesMock.mockImplementation(async (prefix: string) =>
            prefix === "playbooks/u1/"
                ? [
                      "playbooks/u1/pb-public/source-a.docx",
                      "playbooks/u1/pb-public/sources/src.pdf",
                      "playbooks/u1/pb-private/source-b.docx",
                  ]
                : [],
        );

        await deleteUserAccountData(db, "u1", null);

        expect(row(tables.playbooks, "pb-public")?.user_id).toBe("u2");
        expect(row(tables.playbooks, "pb-private")).toBeUndefined();
        expect(ids(tables.playbook_sources)).toEqual(["src-public"]);
        const deleted = deleteFileMock.mock.calls.map(([path]) => path);
        // The kept playbook's files stay under the departed creator's prefix.
        expect(deleted).not.toContain("playbooks/u1/pb-public/source-a.docx");
        expect(deleted).not.toContain("playbooks/u1/pb-public/sources/src.pdf");
        expect(deleted).toContain("playbooks/u1/pb-private/source-b.docx");
    });

    it("leaves the bytes of every row the organization keeps", async () => {
        // Storage keys are namespaced by the UPLOADER, not the owner:
        // documents/{uploaderId}/{documentId}/…. So the leaver's prefix holds
        // the bytes of documents the firm is deliberately KEEPING, and a
        // blanket "delete documents/u1/" destroyed them while their rows
        // survived — a matter full of documents whose every version 404s.
        const { db } = fixture();
        // Prefix-exact on purpose: main's export-artifact cleanup sweeps
        // exports/u1/ too, and a mock that answers every prefix with the
        // skill files would hand them to that sweep as its own.
        listFilesMock.mockImplementation(async (prefix: string) => {
            if (prefix === "documents/u1/")
                return [
                    "documents/u1/d-colleague/source.pdf",
                    "documents/u1/d-personal/source.pdf",
                    "documents/u1/interrupted-upload.bin",
                ];
            if (prefix === "workflow-references/u1/")
                return [
                    "workflow-references/u1/w-org/wr-org/abc.pdf",
                    "workflow-references/u1/w-personal/wr-personal/def.pdf",
                ];
            return [];
        });

        await deleteUserAccountData(db, "u1", null);
        const deleted = deleteFileMock.mock.calls.map(([path]) => path);

        // Kept by the organization — a surviving row still points at these.
        expect(deleted).not.toContain("documents/u1/d-colleague/source.pdf");
        expect(deleted).not.toContain(
            "workflow-references/u1/w-org/wr-org/abc.pdf",
        );
        // Destroyed with the account, or claimed by nothing at all.
        expect(deleted).toContain("documents/u1/d-personal/source.pdf");
        expect(deleted).toContain(
            "workflow-references/u1/w-personal/wr-personal/def.pdf",
        );
        expect(deleted).toContain("documents/u1/interrupted-upload.bin");
    });

    it("sweeps unfinished uploads and unclaimed PDF renditions, for this user only", async () => {
        const { db, tables } = fixture();
        row(tables.document_versions, "v-colleague")!.pdf_storage_path =
            "converted-pdfs/u1/d-colleague/v1.pdf";
        // "u10" starts with "u1": the listing prefix must end at the slash.
        const stored = [
            "upload-sessions/u1/s1/f1/staging",
            "upload-sessions/u1/s1/f2/sealed",
            "upload-sessions/u10/s9/f9/sealed",
            "converted-pdfs/u1/d-colleague/v1.pdf",
            "converted-pdfs/u1/d-personal/v1.pdf",
            "converted-pdfs/u1/never-linked.pdf",
            "converted-pdfs/u10/d-theirs/v1.pdf",
        ];
        listFilesMock.mockImplementation(async (prefix: string) =>
            stored.filter((path) => path.startsWith(prefix)),
        );

        await deleteUserAccountData(db, "u1", null);
        const deleted = deleteFileMock.mock.calls
            .map(([path]) => path)
            .filter((path) => stored.includes(path))
            .sort();

        expect(deleted).toEqual([
            "converted-pdfs/u1/d-personal/v1.pdf",
            "converted-pdfs/u1/never-linked.pdf",
            "upload-sessions/u1/s1/f1/staging",
            "upload-sessions/u1/s1/f2/sealed",
        ]);
    });
});

// ---------------------------------------------------------------------------
// More rows than PostgREST returns from one select
// ---------------------------------------------------------------------------

describe("cleanup past PostgREST's max_rows", () => {
    // supabase/config.toml caps a response at 1000 rows without an error. Ids
    // sort in key order, so the rows past the cap are the ones a single
    // select used to miss.
    const MAX_ROWS = 1000;
    const many = (prefix: string, count: number, row: Row) =>
        Array.from({ length: count }, (_, i) => ({
            id: `${prefix}-${String(i).padStart(4, "0")}`,
            ...row,
        }));

    it("deletes every tabular review in the workspace, not the first 1000", async () => {
        const { db, tables } = makeDb(
            { tabular_reviews: many("r", 1201, { user_id: "u1", org_id: null }) },
            { maxRows: MAX_ROWS },
        );
        await expect(deleteAllUserTabularReviews(db, "u1", null, "u1@x.test")).resolves.toEqual({
            deleted: 1201,
            kept: 0,
        });
        expect(tables.tabular_reviews).toEqual([]);
    });

    it("deletes every project the user created, not the first 1000", async () => {
        const { db, tables } = makeDb(
            { projects: many("p", 1201, { user_id: "u1", org_id: null }) },
            { maxRows: MAX_ROWS },
        );
        await deleteUserProjects(db, "u1", null);
        expect(tables.projects).toEqual([]);
    });

    it("keeps the cause of a failed paged read", async () => {
        const { db } = makeDb(
            { tabular_reviews: [{ id: "r1", user_id: "u1", org_id: null }] },
            { selectErrors: { tabular_reviews: "connection reset" } },
        );
        const failure = await deleteAllUserTabularReviews(db, "u1", null, "u1@x.test").catch(
            (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toBe(
            "Failed to load tabular reviews: connection reset",
        );
        expect((failure as Error).cause).toBeDefined();
    });

    it("keeps the content of many org projects without an over-long request", async () => {
        // About 208 project ids already pass the gateway's URL limit; every
        // id list goes out in batches of 50.
        const projects = many("p", 120, { user_id: "u2", org_id: "org-1" });
        const { db, tables } = makeDb(
            {
                projects,
                documents: projects.map((project) => ({
                    id: `d-${project.id}`,
                    user_id: "u1",
                    project_id: project.id,
                    org_id: "org-1",
                })),
            },
            { maxInIds: 50 },
        );
        await deleteUserAccountData(db, "u1", null);
        expect(tables.documents).toHaveLength(120);
        expect(tables.documents.every((row) => row.user_id === null)).toBe(true);
    });

    it("deletes every review chat in the workspace, not the first 1000", async () => {
        const { db, tables } = makeDb(
            {
                // A colleague's review in a project shared with the user.
                tabular_reviews: [{ id: "r1", user_id: "u2", project_id: "p1", org_id: null }],
                tabular_review_chats: many("rc", 1201, { user_id: "u1", review_id: "r1" }),
            },
            { maxRows: MAX_ROWS },
        );
        await deleteAllUserChats(db, "u1", null, "u1@x.test");
        expect(tables.tabular_review_chats).toEqual([]);
    });

    it("keeps content in an organization project found past the first 1000 rows", async () => {
        // 1000 personal chats come first in key order; the chat in a
        // colleague's org project is row 1001. Missing it meant the project
        // was not recognised as holding the leaver's content, and the
        // by-user chat delete then took the firm's chat with the account.
        const { db, tables } = makeDb(
            {
                projects: [
                    { id: "p-personal", user_id: "u1", org_id: null },
                    { id: "p-colleague", user_id: "u2", org_id: "org-1" },
                ],
                chats: [
                    ...many("ch", 1000, { user_id: "u1", project_id: "p-personal" }),
                    { id: "zz-colleague", user_id: "u1", project_id: "p-colleague" },
                ],
            },
            { maxRows: MAX_ROWS },
        );
        await deleteUserAccountData(db, "u1", null);

        expect(tables.chats).toEqual([
            { id: "zz-colleague", user_id: null, project_id: "p-colleague" },
        ]);
    });

    it("keeps a review chat on a surviving org review found past the first 1000 rows", async () => {
        const { db, tables } = makeDb(
            {
                tabular_reviews: [
                    { id: "r-personal", user_id: "u1", org_id: null },
                    { id: "r-org", user_id: "u1", org_id: "org-1" },
                ],
                tabular_review_chats: [
                    ...many("rc", 1000, { user_id: "u1", review_id: "r-personal" }),
                    { id: "zz-org", user_id: "u1", review_id: "r-org" },
                ],
            },
            { maxRows: MAX_ROWS },
        );
        await deleteUserAccountData(db, "u1", null);

        expect(tables.tabular_review_chats).toEqual([
            { id: "zz-org", user_id: null, review_id: "r-org" },
        ]);
    });
});
