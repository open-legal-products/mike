import { describe, it, expect, vi, beforeEach } from "vitest";
import { makeExportDb } from "../../application/exports/__tests__/exportDb.fixture";
import type { Db } from "../../lib/supabase";
import type { AuditEventInput } from "../../lib/audit";

// Every stub below carries the argument list of the function it replaces.
// That is what makes `mock.calls[n][m]` a real argument rather than an
// element of an untyped rest array — the assertions read those positions.
const insertAuditEvent =
    vi.fn<(db: Db, event: AuditEventInput) => Promise<void>>(async () => {});
const recordAudit =
    vi.fn<(db: Db, event: AuditEventInput) => Promise<void>>(async () => {});
vi.mock("../../lib/audit", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../lib/audit")>();
    return {
        ...actual,
        insertAuditEvent: (db: Db, event: AuditEventInput) =>
            insertAuditEvent(db, event),
        recordAudit: (db: Db, event: AuditEventInput) =>
            recordAudit(db, event),
    };
});

const deleteUserAccountData =
    vi.fn<
        (db: Db, userId: string, userEmail?: string | null) => Promise<void>
    >(async () => {});
const listOrgsBlockingAccountDeletion = vi.fn(async () => [] as unknown[]);
vi.mock("../../application/accounts/dataCleanup", () => ({
    deleteUserAccountData: (
        db: Db,
        userId: string,
        userEmail?: string | null,
    ) => deleteUserAccountData(db, userId, userEmail),
    listOrgsBlockingAccountDeletion: () => listOrgsBlockingAccountDeletion(),
}));

const buildUserAccountExport =
    vi.fn<
        (
            db: Db,
            userId: string,
            userEmail?: string | null,
        ) => Promise<{ hello: string }>
    >(async () => ({ hello: "world" }));
vi.mock("../../application/exports/buildJsonExport", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("../../application/exports/buildJsonExport")>();
    return {
        ...actual,
        buildUserAccountExport: (
            db: Db,
            userId: string,
            userEmail?: string | null,
        ) => buildUserAccountExport(db, userId, userEmail),
    };
});

const buildAuditCsv = vi.fn(
    async (..._a: unknown[]) => "created_at,user\n2026-01-01,a@b.test",
);
vi.mock("../../lib/auditExport", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../lib/auditExport")>();
    return {
        ...actual,
        buildAuditCsv: (...a: unknown[]) => buildAuditCsv(...a),
    };
});

const buildMemoryArchive = vi.fn(async (..._a: unknown[]) =>
    Buffer.from("memory-zip"),
);
// Whether the organization lets this member export; settled per test.
const memberDataActionAllowed = vi.fn(async (..._a: unknown[]) => true);
vi.mock("../../modules/orgs/orgs.service", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../modules/orgs/orgs.service")>()),
    memberDataActionAllowed: (...a: unknown[]) => memberDataActionAllowed(...a),
}));
vi.mock("../../lib/memory/archive", () => ({
    buildMemoryArchive: (...a: unknown[]) => buildMemoryArchive(...a),
}));

const ACTIVE_VERSION = {
    id: "v1",
    storage_path: "docs/d1/v1.docx",
    pdf_storage_path: null,
    version_number: 2,
    filename: "brief.docx",
    source: "assistant_edit",
    file_type: "docx",
    size_bytes: 3,
    page_count: null,
};

const ensureDocAccess = vi.fn(async (..._a: unknown[]) => ({ ok: true }));
vi.mock("../../lib/access", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../lib/access")>()),
    ensureDocAccess: (...a: unknown[]) => ensureDocAccess(...a),
    // The export shares verdicts through the checker; route it to the spy.
    createDocumentAccessChecker:
        (userId: string, email: string | null, db: unknown) => (doc: unknown) =>
            ensureDocAccess(doc, userId, email, db),
}));

// The export resolves active versions in one batched call over the readable
// documents; the spy records which documents it was asked about.
const attachActiveVersionPaths = vi.fn(
    async (_db: unknown, docs: Array<Record<string, unknown>>) => {
        for (const doc of docs)
            Object.assign(doc, {
                storage_path: ACTIVE_VERSION.storage_path,
                filename: ACTIVE_VERSION.filename,
                active_version_number: ACTIVE_VERSION.version_number,
                source: ACTIVE_VERSION.source,
            });
        return docs;
    },
);
vi.mock("../../lib/documentVersions", async (importOriginal) => {
    const actual =
        await importOriginal<typeof import("../../lib/documentVersions")>();
    return {
        ...actual,
        attachActiveVersionPaths: (db: unknown, docs: Array<Record<string, unknown>>) =>
            attachActiveVersionPaths(db, docs),
    };
});

const uploadFile =
    vi.fn<
        (key: string, content: ArrayBuffer, contentType: string) => Promise<void>
    >(async () => {});
const deleteFile = vi.fn<(key: string) => Promise<void>>(async () => {});
const listFiles = vi.fn<(prefix: string) => Promise<string[]>>(
    async () => [] as string[],
);
const downloadFile = vi.fn(async (..._a: unknown[]) => new Uint8Array([1, 2, 3]));
vi.mock("../../lib/storage", async (importOriginal) => ({
    // Keep filename policy real while replacing every storage I/O operation.
    normalizeDownloadFilename: (await importOriginal<typeof import("../../lib/storage")>()).normalizeDownloadFilename,
    assertStorageConfigured: vi.fn(),
    uploadFile: (key: string, content: ArrayBuffer, contentType: string) =>
        uploadFile(key, content, contentType),
    deleteFile: (key: string) => deleteFile(key),
    listFiles: (prefix: string) => listFiles(prefix),
    downloadFile: (...a: unknown[]) => downloadFile(...a),
    downloadFileIfAvailable: (...a: unknown[]) => downloadFile(...a),
}));

import {
    handleChatTurnAudit,
    handleAccountDelete,
    handleStorageCleanup,
    handleExportBuild,
    MAX_ZIP_EXPORT_DOCUMENTS,
} from "../registry";
import { NonRetryableJobError } from "../../lib/dbq/runner";
import type { DbJob } from "../../lib/dbq/types";

const JOB = (kind: string, payload: Record<string, unknown>): DbJob => ({
    id: "job-1",
    kind,
    payload,
    status: "running",
    attempts: 1,
    max_attempts: 3,
    run_at: "",
    claimed_at: null,
    finished_at: null,
    last_error: null,
    dedupe_key: null,
    result: null,
    created_at: "",
});

// Minimal db double for the handlers' own db_jobs queries.
function makeDb(selectData: unknown[] = []) {
    const deletes: Record<string, unknown>[] = [];
    // Every requested column list, so a test can assert that a handler asked
    // for the columns its own access check needs.
    const selects: string[] = [];
    // Ordered log of everything the handler did, so a test can assert not just
    // WHAT happened but in what order (erasure ordering is the invariant).
    const trace: string[] = [];
    // The return type is widened by hand: inferred from this body alone it is
    // `{ error: null }`, and the tests that drive the retry path override it
    // with a GoTrue error.
    const authDeleteUser = vi.fn(
        async (): Promise<{ error: { message: string } | null }> => {
            trace.push("auth.deleteUser");
            return { error: null };
        },
    );
    function from() {
        const state: { op: string; filters: Record<string, unknown> } = {
            op: "select",
            filters: {},
        };
        const b: Record<string, unknown> = {
            select(columns?: string) {
                if (typeof columns === "string") selects.push(columns);
                return b;
            },
            delete() {
                state.op = "delete";
                return b;
            },
            eq(c: string, v: unknown) {
                state.filters[c] = v;
                return b;
            },
            neq(c: string, v: unknown) {
                state.filters[`neq:${c}`] = v;
                return b;
            },
            in(c: string, v: unknown) {
                state.filters[`in:${c}`] = v;
                return b;
            },
            filter(c: string, _op: string, v: unknown) {
                state.filters[c] = v;
                return b;
            },
            // The export build's own job row, read as it ends: not canceled.
            async maybeSingle() {
                return { data: { payload: {} }, error: null };
            },
            then(onF: (v: unknown) => unknown) {
                // The account deletion's look at unfinished exports: none
                // here (accountDelete.exports.test.ts has them).
                const unfinished = "status" in state.filters || "in:status" in state.filters;
                if (state.op === "delete" && !unfinished) {
                    deletes.push({ ...state.filters });
                    trace.push("db.delete");
                }
                return Promise.resolve({
                    data: state.op === "select" ? (unfinished ? [] : selectData) : null,
                    error: null,
                }).then(onF);
            },
        };
        return b;
    }
    return {
        deletes,
        selects,
        trace,
        from,
        auth: { deleteUser: authDeleteUser },
    };
}

beforeEach(() => {
    insertAuditEvent.mockReset().mockResolvedValue(undefined);
    recordAudit.mockReset().mockResolvedValue(undefined);
    deleteUserAccountData.mockReset().mockResolvedValue(undefined);
    buildUserAccountExport.mockReset().mockResolvedValue({ hello: "world" });
    uploadFile.mockReset().mockResolvedValue(undefined);
    deleteFile.mockReset().mockResolvedValue(undefined);
    listFiles.mockReset().mockResolvedValue([]);
    downloadFile.mockReset().mockResolvedValue(new Uint8Array([1, 2, 3]));
    buildAuditCsv
        .mockReset()
        .mockResolvedValue("created_at,user\n2026-01-01,a@b.test");
    buildMemoryArchive.mockReset().mockResolvedValue(Buffer.from("memory-zip"));
    ensureDocAccess.mockReset().mockResolvedValue({ ok: true });
    attachActiveVersionPaths.mockClear();
});

describe("handleChatTurnAudit", () => {
    it("fans out the turn's mapped rows via THROWING inserts (retry signal)", async () => {
        const db = makeDb();
        await handleChatTurnAudit(
            db as never,
            JOB("audit.chat_turn", {
                base: { userId: "u1", chatId: "c1" },
                events: [
                    { type: "doc_created", filename: "a.docx", document_id: "d1" },
                ],
            }),
        );
        // chat.message + document.generated
        expect(insertAuditEvent).toHaveBeenCalledTimes(2);
        const actions = insertAuditEvent.mock.calls.map((c) => c[1].action);
        expect(actions).toEqual(["chat.message", "document.generated"]);
    });

    it("propagates insert failures so the job retries", async () => {
        insertAuditEvent.mockRejectedValueOnce(new Error("db hiccup"));
        await expect(
            handleChatTurnAudit(
                makeDb() as never,
                JOB("audit.chat_turn", {
                    base: { userId: "u1", chatId: null },
                    events: [],
                }),
            ),
        ).rejects.toThrow(/db hiccup/);
    });

    it("ignores a malformed payload instead of retrying it forever", async () => {
        await handleChatTurnAudit(
            makeDb() as never,
            JOB("audit.chat_turn", {}),
        );
        expect(insertAuditEvent).not.toHaveBeenCalled();
    });
});

describe("handleAccountDelete", () => {
    it("refuses, terminally, before destroying anything when an org blocks it", async () => {
        // The route answers 409 for this account, but an org can gain a
        // member between the request and the job, and old rows can be
        // requeued. Ask BEFORE the first delete — and throw the
        // non-retryable error, because no number of retries will give the
        // organization a second admin.
        const db = makeDb([]);
        listOrgsBlockingAccountDeletion.mockResolvedValueOnce([
            { org_id: "o1", name: "Org A", reason: "members" },
        ]);

        await expect(
            handleAccountDelete(
                db as never,
                JOB("account.delete", { userId: "u1", userEmail: "u@x.test" }),
                db.auth as never,
            ),
        ).rejects.toThrow(NonRetryableJobError);

        expect(deleteUserAccountData).not.toHaveBeenCalled();
        expect(db.auth.deleteUser).not.toHaveBeenCalled();
        expect(db.deletes).toHaveLength(0);
    });

    // With the built-in sign-in the queue can be written by a login that may not
    // delete accounts, so the row alone authorizes nothing.
    it("touches nothing for a job the account did not ask for, where requests are on record", async () => {
        const db = makeDb([]);
        const verify = vi.fn(async () => null);
        const auth = { ...db.auth, deletionRequests: { verify, record: vi.fn() } };

        await expect(
            handleAccountDelete(
                db as never,
                JOB("account.delete", { userId: "u1", userEmail: "u@x.test" }),
                auth as never,
            ),
        ).rejects.toThrow(NonRetryableJobError);

        expect(verify).toHaveBeenCalledWith({ userId: "u1", jobId: "job-1" });
        expect(listOrgsBlockingAccountDeletion).not.toHaveBeenCalled();
        expect(deleteUserAccountData).not.toHaveBeenCalled();
        expect(db.auth.deleteUser).not.toHaveBeenCalled();
        expect(db.deletes).toHaveLength(0);
    });

    it("retries, touching nothing, when the request cannot be looked up", async () => {
        const db = makeDb([]);
        const verify = vi.fn(async () => {
            throw new Error("accounts login unavailable");
        });
        const failure = await handleAccountDelete(
            db as never,
            JOB("account.delete", { userId: "u1" }),
            { ...db.auth, deletionRequests: { verify, record: vi.fn() } } as never,
        ).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(Error);
        expect(failure).not.toBeInstanceOf(NonRetryableJobError);
        expect(deleteUserAccountData).not.toHaveBeenCalled();
        expect(db.auth.deleteUser).not.toHaveBeenCalled();
    });

    it("runs a requested deletion, again if it has to", async () => {
        const db = makeDb([]);
        const verify = vi.fn(async () => ({ email: null }));
        const auth = { ...db.auth, deletionRequests: { verify, record: vi.fn() } };
        db.auth.deleteUser.mockResolvedValueOnce({ error: { message: "database unavailable" } });
        const run = () =>
            handleAccountDelete(db as never, JOB("account.delete", { userId: "u1" }), auth as never);

        await expect(run()).rejects.toThrow(/database unavailable/);
        await expect(run()).resolves.toBeUndefined();
        expect(verify).toHaveBeenCalledTimes(2);
        expect(db.auth.deleteUser).toHaveBeenCalledTimes(2);
    });

    // Shares go by address, and the row can say any: written by somebody else,
    // or left from an account that is gone and whose address has a new owner.
    it("takes the shares of the address on record, and none once the account is gone", async () => {
        const db = makeDb([]);
        const verify = vi.fn()
            .mockResolvedValueOnce({ email: "u@x.test" })
            .mockResolvedValueOnce({ email: null });
        const auth = { ...db.auth, deletionRequests: { verify, record: vi.fn() } };
        const run = () =>
            handleAccountDelete(
                db as never,
                JOB("account.delete", { userId: "u1", userEmail: "somebody.else@x.test" }),
                auth as never,
            );

        await run();
        expect(deleteUserAccountData).toHaveBeenLastCalledWith(db, "u1", "u@x.test");
        db.auth.deleteUser.mockResolvedValueOnce({ error: { message: "User not found" } });
        await run();
        expect(deleteUserAccountData).toHaveBeenLastCalledWith(db, "u1", null);
    });

    it("runs the cascade and purges the user's other queue rows (not itself)", async () => {
        const db = makeDb([]);
        await handleAccountDelete(
            db as never,
            JOB("account.delete", { userId: "u1", userEmail: "u@x.test" }),
            db.auth as never,
        );
        expect(deleteUserAccountData).toHaveBeenCalledWith(db, "u1", "u@x.test");
        // Three purge deletes (direct user, audit base, and memory actor),
        // all excluding the running job's own row.
        expect(db.deletes).toHaveLength(3);
        for (const d of db.deletes) expect(d["neq:id"]).toBe("job-1");
        expect(db.deletes).toContainEqual(
            expect.objectContaining({
                kind: "memory.consolidate",
                "payload->>actorUserId": "u1",
            }),
        );
    });

    // documents.user_id references auth.users ON DELETE SET NULL, so deleting
    // the auth user first would not erase this account's rows — it would
    // anonymise them, past the reach of every `eq("user_id", userId)` delete
    // in the cascade, with their storage objects left behind forever.
    it("deletes the auth user LAST, after the data cascade", async () => {
        const db = makeDb([]);
        deleteUserAccountData.mockImplementation(async () => {
            db.trace.push("cascade");
        });

        await handleAccountDelete(
            db as never,
            JOB("account.delete", { userId: "u1", userEmail: "u@x.test" }),
            db.auth as never,
        );

        expect(db.auth.deleteUser).toHaveBeenCalledWith("u1");
        expect(db.trace[0]).toBe("cascade");
        expect(db.trace.at(-1)).toBe("auth.deleteUser");
    });

    it("treats an already-deleted auth user as success (a retry got this far)", async () => {
        const db = makeDb([]);
        db.auth.deleteUser.mockResolvedValue({
            error: { message: "User not found" },
        });

        await expect(
            handleAccountDelete(
                db as never,
                JOB("account.delete", { userId: "u1" }),
                db.auth as never,
            ),
        ).resolves.toBeUndefined();
    });

    it("throws when the auth user cannot be deleted, so the job retries", async () => {
        const db = makeDb([]);
        db.auth.deleteUser.mockResolvedValue({
            error: { message: "gotrue unavailable" },
        });

        await expect(
            handleAccountDelete(
                db as never,
                JOB("account.delete", { userId: "u1" }),
                db.auth as never,
            ),
        ).rejects.toThrow(/gotrue unavailable/);
    });

    it("removes export artifacts the user still had parked in storage", async () => {
        const db = makeDb([
            { id: "e1", result: { storage_path: "exports/u1/e1.json" } },
        ]);
        await handleAccountDelete(
            db as never,
            JOB("account.delete", { userId: "u1" }),
            db.auth as never,
        );
        expect(deleteFile).toHaveBeenCalledWith("exports/u1/e1.json");
    });

    // result.storage_path on the export rows is the ONLY record of where
    // those artifacts live — each one a full copy of the account's data.
    // Swallowing a storage failure and purging the rows anyway orphans the
    // artifact forever: nothing is left anywhere to retry the delete.
    it("throws when an export artifact delete fails — the pointer rows must survive for the retry", async () => {
        const db = makeDb([
            { id: "e1", result: { storage_path: "exports/u1/e1.json" } },
        ]);
        deleteFile.mockRejectedValue(new Error("storage down"));

        await expect(
            handleAccountDelete(
                db as never,
                JOB("account.delete", { userId: "u1" }),
                db.auth as never,
            ),
        ).rejects.toThrow(/export artifact/);

        // No db_jobs purge ran (rows keep pointing at the surviving file)
        // and the auth user survives, so the job stays retryable.
        expect(db.deletes).toHaveLength(0);
        expect(db.auth.deleteUser).not.toHaveBeenCalled();
    });

    it("deletes export artifacts BEFORE the row purge that erases their pointers", async () => {
        const db = makeDb([
            { id: "e1", result: { storage_path: "exports/u1/e1.json" } },
        ]);
        deleteFile.mockImplementation(async (...a: unknown[]) => {
            db.trace.push(`file:${a[0]}`);
        });

        await handleAccountDelete(
            db as never,
            JOB("account.delete", { userId: "u1" }),
            db.auth as never,
        );

        const fileAt = db.trace.indexOf("file:exports/u1/e1.json");
        const purgeAt = db.trace.indexOf("db.delete");
        expect(fileAt).toBeGreaterThanOrEqual(0);
        expect(purgeAt).toBeGreaterThan(fileAt);
    });
});

describe("handleStorageCleanup", () => {
    it("deletes explicit keys plus everything under the given prefixes", async () => {
        listFiles.mockResolvedValueOnce(["p/1.pdf", "p/2.pdf"]);
        await handleStorageCleanup(
            makeDb() as never,
            JOB("storage.cleanup", { keys: ["a.pdf"], prefixes: ["p/"] }),
        );
        const deleted = deleteFile.mock.calls.map((c) => c[0]);
        expect(deleted.sort()).toEqual(["a.pdf", "p/1.pdf", "p/2.pdf"]);
    });

    it("deletes what it can and throws so the retry re-runs the remainder", async () => {
        deleteFile
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error("storage down"));
        await expect(
            handleStorageCleanup(
                makeDb() as never,
                JOB("storage.cleanup", { keys: ["a.pdf", "b.pdf"] }),
            ),
        ).rejects.toThrow(/1\/2 deletes failed/);
    });
});

describe("handleExportBuild", () => {
    it("builds, uploads under the user's exports/ prefix, and returns the signed link", async () => {
        const out = await handleExportBuild(
            makeDb() as never,
            JOB("export.build", { userId: "u1", type: "account" }),
        );
        expect(buildUserAccountExport).toHaveBeenCalled();
        const [path, , contentType] = uploadFile.mock.calls[0];
        expect(path).toMatch(/^exports\/u1\/job-1-/);
        expect(contentType).toBe("application/json");
        expect(out.storage_path).toBe(path);
        expect(out.filename).toMatch(/\.json$/);
        // Completion writes the same audit action the old sync route wrote.
        expect(recordAudit).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ action: "export.account" }),
        );
    });

    it.each([
        ["projects", "export.projects"],
        ["library", "export.library"],
        ["playbooks", "export.playbooks"],
        ["skills", "export.skills"],
    ])("builds and audits the %s export as JSON", async (type, action) => {
        // The real builder, over empty tables (and the job's own row).
        const out = await handleExportBuild(
            makeExportDb({ db_jobs: [{ id: "job-1", payload: {} }] }).db,
            JOB("export.build", { userId: "u1", type }),
        );
        const [path, body, contentType] = uploadFile.mock.calls[0];
        expect(path).toMatch(new RegExp(`^exports/u1/job-1-mike-${type}-export-`));
        expect(contentType).toBe("application/json");
        const parsed = JSON.parse(Buffer.from(body as ArrayBuffer).toString("utf8"));
        expect(parsed.workspace).toEqual({ personal: true });
        expect(out.filename).toMatch(new RegExp(`^mike-${type}-export-.*\\.json$`));
        expect(recordAudit).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ action }),
        );
    });

    it("rejects malformed payloads (bad type) instead of building garbage", async () => {
        await expect(
            handleExportBuild(
                makeDb() as never,
                JOB("export.build", { userId: "u1", type: "everything" }),
            ),
        ).rejects.toThrow(/malformed payload/);
    });

    it("builds and audits the memory ZIP", async () => {
        const db = makeDb();
        const out = await handleExportBuild(
            db as never,
            JOB("export.build", {
                userId: "u1",
                userEmail: "u@x.test",
                type: "memory-zip",
            }),
        );

        // No workspace in the payload is Personal, never every workspace.
        expect(buildMemoryArchive).toHaveBeenCalledWith(
            db,
            "u1",
            "u@x.test",
            null,
        );
        const [path, , contentType] = uploadFile.mock.calls[0];
        expect(path).toBe(
            "exports/u1/job-1-mike-memory-export.zip",
        );
        expect(contentType).toBe("application/zip");
        expect(out.filename).toBe("mike-memory-export.zip");
        expect(recordAudit).toHaveBeenCalledWith(
            db,
            expect.objectContaining({ action: "export.memory" }),
        );
    });

    it("builds an organization's export when its owners still allow it", async () => {
        memberDataActionAllowed.mockResolvedValueOnce(true);
        const db = makeDb();
        const out = await handleExportBuild(
            db as never,
            JOB("export.build", {
                userId: "u1",
                userEmail: "u@x.test",
                type: "memory-zip",
                orgId: "org-1",
            }),
        );

        expect(memberDataActionAllowed).toHaveBeenCalledWith(db, "u1", "org-1", "export");
        expect(buildMemoryArchive).toHaveBeenCalledWith(db, "u1", "u@x.test", "org-1");
        expect(out.filename).toBe("mike-memory-export-org-1.zip");
        // Activity history files the export under the organization exported.
        expect(recordAudit).toHaveBeenCalledWith(
            db,
            expect.objectContaining({ action: "export.memory", orgId: "org-1" }),
        );
    });

    it("fails an organization's export, without retrying, once its owners turn exports off", async () => {
        memberDataActionAllowed.mockResolvedValueOnce(false);
        buildUserAccountExport.mockClear();

        await expect(
            handleExportBuild(
                makeDb() as never,
                JOB("export.build", { userId: "u1", type: "account", orgId: "org-1" }),
            ),
        ).rejects.toMatchObject({ name: "NonRetryableJobError" });
        expect(buildUserAccountExport).not.toHaveBeenCalled();
        expect(uploadFile).not.toHaveBeenCalled();
    });

    it("builds the My Activity CSV from the job's stored filters", async () => {
        const query = { sortBy: "created_at", sortDirection: "desc", page: 3, limit: 2000 };
        const out = await handleExportBuild(
            makeDb() as never,
            JOB("export.build", {
                userId: "u1",
                userEmail: "u@x.test",
                type: "audit-csv",
                query,
            }),
        );
        expect(buildAuditCsv).toHaveBeenCalledWith(
            expect.anything(),
            "u1",
            "u@x.test",
            query,
        );
        const [path, , contentType] = uploadFile.mock.calls[0];
        expect(path).toBe("exports/u1/job-1-my-activity.csv");
        expect(contentType).toMatch(/^text\/csv/);
        expect(out.filename).toBe("my-activity.csv");
        expect(out.content_type).toMatch(/^text\/csv/);
        // Exporting history does not itself record an audit row.
        expect(recordAudit).not.toHaveBeenCalled();
    });

    it("rejects an audit-csv job with no validated query", async () => {
        await expect(
            handleExportBuild(
                makeDb() as never,
                JOB("export.build", { userId: "u1", type: "audit-csv" }),
            ),
        ).rejects.toThrow(/malformed payload/);
    });

    it("re-verifies access at build time and skips docs the user lost", async () => {
        const db = makeDb([
            { id: "d1", user_id: "u1", project_id: null },
            { id: "d2", user_id: "someone-else", project_id: "p1" },
        ]);
        ensureDocAccess.mockImplementation(
            async (doc: unknown) =>
                ({ ok: (doc as { id: string }).id === "d1" }) as { ok: boolean },
        );

        const out = await handleExportBuild(
            db as never,
            JOB("export.build", {
                userId: "u1",
                userEmail: "u@x.test",
                type: "documents-zip",
                document_ids: ["d1", "d2"],
            }),
        );

        expect(ensureDocAccess).toHaveBeenCalledTimes(2);
        expect(
            attachActiveVersionPaths.mock.calls.map(([, docs]) => docs.map((doc) => doc.id)),
        ).toEqual([["d1"]]);
        const [path, , contentType] = uploadFile.mock.calls[0];
        expect(path).toBe("exports/u1/job-1-documents.zip");
        expect(contentType).toBe("application/zip");
        expect(out.filename).toBe("documents.zip");
        expect(out.content_type).toBe("application/zip");
    });

    // ensureDocAccess resolves a skill asset through its skill and an
    // org document through its org. Selecting only user_id/project_id made
    // both branches unreachable, so an org colleague's document and every
    // detached document were silently dropped from the zip — the async
    // export quietly returned less than the synchronous one.
    it("selects the columns its own access check needs", async () => {
        const db = makeDb([
            {
                id: "d1",
                user_id: null,
                project_id: null,
                org_id: "o1",
                skill_id: "w1",
            },
        ]);

        await handleExportBuild(
            db as never,
            JOB("export.build", {
                userId: "u1",
                userEmail: "u@x.test",
                type: "documents-zip",
                document_ids: ["d1"],
            }),
        );

        const documentSelect = db.selects.find((columns) =>
            columns.includes("current_version_id"),
        );
        expect(documentSelect).toContain("org_id");
        expect(documentSelect).toContain("skill_id");
        expect(ensureDocAccess).toHaveBeenCalledWith(
            expect.objectContaining({ org_id: "o1", skill_id: "w1" }),
            "u1",
            "u@x.test",
            db,
        );
    });

    it("fails a documents-zip job whose documents are all inaccessible", async () => {
        ensureDocAccess.mockResolvedValue({ ok: false });
        await expect(
            handleExportBuild(
                makeDb([{ id: "d1", user_id: "u2", project_id: null }]) as never,
                JOB("export.build", {
                    userId: "u1",
                    type: "documents-zip",
                    document_ids: ["d1"],
                }),
            ),
        ).rejects.toThrow(/no accessible documents/);
    });

    it("rejects empty and oversized documents-zip selections", async () => {
        for (const document_ids of [
            [],
            Array.from({ length: MAX_ZIP_EXPORT_DOCUMENTS + 1 }, (_, i) => `d${i}`),
            ["d1", 42],
        ]) {
            await expect(
                handleExportBuild(
                    makeDb() as never,
                    JOB("export.build", {
                        userId: "u1",
                        type: "documents-zip",
                        document_ids,
                    }),
                ),
            ).rejects.toThrow(/malformed payload/);
        }
        expect(uploadFile).not.toHaveBeenCalled();
    });
});
