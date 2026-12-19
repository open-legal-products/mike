import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    createRlsStack,
    outcome,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
} from "../helpers/rlsStack";
import type { Db } from "../../lib/supabase";
import { enqueueDbJob, liveDbJobDedupeKeys } from "../../lib/dbq/enqueue";
import { getExportJob } from "../../lib/dbq/exportJob";
import { startUserExport } from "../../application/exports/requestExport";
import { conversionJobId, enqueueConversion } from "../../lib/queue/conversionQueue";
import {
    enqueueExtraction,
    extractionJobId,
    removeQueuedExtractionJobs,
} from "../../lib/queue/extractionQueue";

// The background job queue under user-scoped access (migration
// 20261216_03_jobs_enqueue.sql). db_jobs is closed: the worker holds the
// secret key and acts on whatever a row says, so a signed-in user reaches the
// queue only through enqueue_job and the narrow read functions, and only for
// work and jobs that are theirs. Runs against a real stack; see
// scripts/test-stack.sh.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

type Rpc = { data: unknown; error: { code?: string; message: string } | null };

const ALL_KINDS = [
    "audit.chat_turn",
    "account.delete",
    "storage.cleanup",
    "document.cleanup",
    "export.build",
    "conversion.convert",
    "extraction.extract",
    "mcp.refresh_token",
    "document.precompute_text",
    "document.extract_text",
    "memory.consolidate",
    "playbook.review",
    "playbook.import",
];

maybeDescribe("db_jobs: closed queue, enqueue_job and job reads", () => {
    let stack: RlsStack;
    let alice: RlsUser; // owns the project, the review, the chat, the team org
    let bob: RlsUser; // editor of alice's project by grant
    let vic: RlsUser; // viewer of alice's project by grant
    let sam: RlsUser; // a stranger with objects of his own
    let uma: RlsUser; // unconfirmed address holding an editor grant
    let mem: RlsUser; // plain member of alice's team org
    let adm: RlsUser; // admin of alice's team org

    const ids = {
        project: randomUUID(),
        archivedProject: randomUUID(),
        samProject: randomUUID(),
        doc: randomUUID(),
        version: randomUUID(),
        archivedDoc: randomUUID(),
        archivedVersion: randomUUID(),
        samDoc: randomUUID(),
        samVersion: randomUUID(),
        review: randomUUID(),
        row: randomUUID(),
        generation: randomUUID(),
        samReview: randomUUID(),
        samRow: randomUUID(),
        chat: randomUUID(),
        samChat: randomUUID(),
        org: randomUUID(),
        deletedOrg: randomUUID(),
        samOrg: randomUUID(),
        playbook: randomUUID(),
        samPlaybook: randomUUID(),
        run: randomUUID(),
        samRun: randomUUID(),
        attempt: randomUUID(),
        samAttempt: randomUUID(),
    };
    const path = () => `documents/${alice.id}/${ids.doc}/source.doc`;
    const STARTED = "2026-12-16T10:00:00.000Z";
    let createdHelper = false;
    /** Rows the secret key queued that name no test user. */
    const trash: string[] = [];

    const enqueue = (
        user: RlsUser | { db: Db },
        kind: string,
        payload: unknown,
        opts: { dedupe?: string | null; max?: number | null; runAt?: string | null } = {},
    ) =>
        (user.db as Db).rpc("enqueue_job", {
            p_kind: kind,
            p_payload: payload,
            p_dedupe_key: opts.dedupe ?? null,
            p_max_attempts: opts.max ?? null,
            p_run_at: opts.runAt ?? null,
        }) as unknown as Promise<Rpc>;

    const jobId = (r: Rpc) => (r.data as { job_id: string; deduped: boolean }[])[0];

    const jobRow = (id: string) =>
        JSON.parse(
            sql(
                `select row_to_json(j) from public.db_jobs j where j.id = '${id}'`,
            ) || "null",
        ) as Record<string, unknown> | null;

    // Valid payloads for each allowlisted kind, as alice.
    const audit = (over: Record<string, unknown> = {}) => ({
        base: {
            userId: alice.id,
            orgId: ids.org,
            userEmail: alice.email,
            chatId: ids.chat,
            projectId: ids.project,
            title: "t",
            model: "m",
            ...over,
        },
        events: [{ type: "doc_created", document_id: ids.doc }],
    });
    const conversion = (user: RlsUser, over: Record<string, unknown> = {}) => ({
        documentId: ids.doc,
        versionId: ids.version,
        userId: user.id,
        storagePath: path(),
        fileType: "doc",
        pdfKey: `converted-pdfs/${user.id}/${ids.doc}/${"a".repeat(32)}.pdf`,
        finalizeDocumentStatus: false,
        ...over,
    });
    const extraction = (user: RlsUser, over: Record<string, unknown> = {}) => ({
        reviewId: ids.review,
        userId: user.id,
        rowId: ids.row,
        generationId: ids.generation,
        ...over,
    });
    const precompute = (over: Record<string, unknown> = {}) => ({
        versionId: ids.version,
        storagePath: path(),
        fileType: "doc",
        ...over,
    });
    const review = (over: Record<string, unknown> = {}) => ({
        runId: ids.run,
        userId: alice.id,
        documentText: "text",
        instructions: null,
        userEmail: alice.email,
        expectedVersion: { id: ids.version, storagePath: path() },
        ...over,
    });
    const importPayload = (over: Record<string, unknown> = {}) => ({
        attemptId: ids.attempt,
        userId: alice.id,
        userEmail: alice.email,
        filename: "book.docx",
        name: null,
        model: "m",
        orgId: null,
        replacePlaybookId: null,
        targetUpdatedAt: null,
        newPlaybookId: randomUUID(),
        startedAt: STARTED,
        storageKey: `playbooks/${alice.id}/imports/${randomUUID()}.docx`,
        ...over,
    });

    beforeAll(async () => {
        stack = createRlsStack();
        [alice, bob, vic, sam, mem, adm] = await Promise.all([
            stack.createUser("jobs-alice"),
            stack.createUser("jobs-bob"),
            stack.createUser("jobs-vic"),
            stack.createUser("jobs-sam"),
            stack.createUser("jobs-mem"),
            stack.createUser("jobs-adm"),
        ]);
        uma = await stack.createUser("jobs-uma", { confirmed: false });

        sql(`
          insert into public.organizations (id, name, kind, created_by) values
            ('${ids.org}', 'Jobs firm', 'team', '${alice.id}'),
            ('${ids.samOrg}', 'Sam firm', 'team', '${sam.id}'),
            ('${ids.deletedOrg}', 'Gone firm', 'team', '${alice.id}');
          insert into public.org_members (org_id, user_id, role) values
            ('${ids.org}', '${alice.id}', 'owner'),
            ('${ids.org}', '${mem.id}', 'member'),
            ('${ids.org}', '${adm.id}', 'admin'),
            ('${ids.samOrg}', '${sam.id}', 'owner'),
            ('${ids.deletedOrg}', '${alice.id}', 'owner');
          update public.organizations set deleted_at = now(), purge_after = now() + interval '30 days'
           where id = '${ids.deletedOrg}';

          insert into public.projects (id, user_id, name, visibility) values
            ('${ids.project}', '${alice.id}', 'Jobs project', 'private'),
            ('${ids.archivedProject}', '${alice.id}', 'Archived project', 'private'),
            ('${ids.samProject}', '${sam.id}', 'Sam project', 'private');
          update public.projects set archived_at = now() where id = '${ids.archivedProject}';
          insert into public.project_access_grants (project_id, email, role) values
            ('${ids.project}', '${bob.email}', 'editor'),
            ('${ids.project}', '${vic.email}', 'viewer'),
            ('${ids.project}', '${uma.email}', 'editor');

          insert into public.documents (id, user_id, project_id, status) values
            ('${ids.doc}', '${alice.id}', '${ids.project}', 'ready'),
            ('${ids.archivedDoc}', '${alice.id}', '${ids.archivedProject}', 'ready'),
            ('${ids.samDoc}', '${sam.id}', '${ids.samProject}', 'ready');
          insert into public.document_versions (id, document_id, storage_path, file_type, filename, version_number) values
            ('${ids.version}', '${ids.doc}', 'documents/${alice.id}/${ids.doc}/source.doc', 'doc', 'a.doc', 1),
            ('${ids.archivedVersion}', '${ids.archivedDoc}', 'documents/${alice.id}/${ids.archivedDoc}/source.doc', 'doc', 'b.doc', 1),
            ('${ids.samVersion}', '${ids.samDoc}', 'documents/${sam.id}/${ids.samDoc}/source.doc', 'doc', 's.doc', 1);
          update public.documents set current_version_id = '${ids.version}' where id = '${ids.doc}';
          update public.documents set current_version_id = '${ids.archivedVersion}' where id = '${ids.archivedDoc}';
          update public.documents set current_version_id = '${ids.samVersion}' where id = '${ids.samDoc}';

          insert into public.tabular_reviews (id, user_id, project_id, title, active_generation_id, generation_lease_expires_at) values
            ('${ids.review}', '${alice.id}', '${ids.project}', 'Review', '${ids.generation}', now() + interval '5 minutes'),
            ('${ids.samReview}', '${sam.id}', '${ids.samProject}', 'Sam review', null, null);
          insert into public.tabular_review_rows (id, review_id, label, row_type, document_id) values
            ('${ids.row}', '${ids.review}', 'Row', 'document', '${ids.doc}'),
            ('${ids.samRow}', '${ids.samReview}', 'Row', 'document', '${ids.samDoc}');

          insert into public.chats (id, user_id, project_id, title) values
            ('${ids.chat}', '${alice.id}', '${ids.project}', 'Chat'),
            ('${ids.samChat}', '${sam.id}', '${ids.samProject}', 'Sam chat');

          insert into public.playbooks (id, user_id, name, content_json) values
            ('${ids.playbook}', '${alice.id}', 'Book', '{}'),
            ('${ids.samPlaybook}', '${sam.id}', 'Sam book', '{}');
          insert into public.playbook_runs (id, playbook_id, content_json, user_id, model, review_mode, status, started_at, document_id) values
            ('${ids.run}', '${ids.playbook}', '{}', '${alice.id}', 'm', 'strict', 'running', now(), '${ids.doc}'),
            ('${ids.samRun}', '${ids.samPlaybook}', '{}', '${sam.id}', 'm', 'strict', 'running', now(), '${ids.samDoc}');
          insert into public.playbook_imports (id, user_id, filename, model, status, stage, started_at) values
            ('${ids.attempt}', '${alice.id}', 'book.docx', 'm', 'running', 'checking_model', '${STARTED}'),
            ('${ids.samAttempt}', '${sam.id}', 'book.docx', 'm', 'running', 'checking_model', '${STARTED}');
        `);
    }, 60_000);

    afterAll(async () => {
        const users = [alice, bob, vic, sam, uma, mem, adm].filter(Boolean).map((u) => `'${u.id}'`).join(",");
        if (users) {
            sql(`delete from public.db_jobs where requested_by in (${users})
                   or payload->>'userId' in (${users})
                   or payload->'base'->>'userId' in (${users})
                   or payload->>'reviewId' in ('${ids.review}', '${ids.samReview}')
                   or payload->>'versionId' in ('${ids.version}', '${ids.samVersion}', '${ids.archivedVersion}')`);
            sql(`delete from public.projects where id in ('${ids.project}', '${ids.archivedProject}', '${ids.samProject}')`);
            sql(`delete from public.playbooks where id in ('${ids.playbook}', '${ids.samPlaybook}')`);
            sql(`delete from public.organizations where id in ('${ids.org}', '${ids.samOrg}', '${ids.deletedOrg}')`);
            // Deleting the projects queued cleanup of their versions' files.
            sql(`delete from public.db_jobs where kind = 'document.cleanup'
                   and payload->>'versionId' in ('${ids.version}', '${ids.samVersion}', '${ids.archivedVersion}')`);
            if (trash.length) sql(`delete from public.db_jobs where id in (${trash.map((id) => `'${id}'`).join(",")})`);
        }
        if (createdHelper) sql(`drop function if exists authz.playbook_role(uuid)`);
        await stack.cleanup();
    }, 60_000);

    // -----------------------------------------------------------------------
    // The table itself
    // -----------------------------------------------------------------------

    describe("db_jobs is closed to signed-in users", () => {
        let existing: string;
        beforeAll(async () => {
            existing = jobId(
                await enqueue({ db: stack.admin as unknown as Db }, "stack.test", { userId: alice.id }),
            ).job_id;
        });

        it("refuses select, insert, update and delete, and the row is unchanged", async () => {
            for (const user of [alice, sam]) {
                const read = await outcome(user.db.from("db_jobs").select("*"));
                expect(read.rows).toBe(0);
                expect(read.errorCode).toBe("42501");
                expect((await outcome(user.db.from("db_jobs").select("id").eq("id", existing))).errorCode).toBe("42501");
                const insert = await outcome(
                    user.db.from("db_jobs").insert({ kind: "account.delete", payload: { userId: bob.id } }).select("id"),
                );
                expect(insert.errorCode).toBe("42501");
                const update = await outcome(
                    user.db.from("db_jobs").update({ payload: { userId: bob.id }, status: "pending" }).eq("id", existing).select("id"),
                );
                expect(update.errorCode).toBe("42501");
                const del = await outcome(user.db.from("db_jobs").delete().eq("id", existing).select("id"));
                expect(del.errorCode).toBe("42501");
            }
            expect(jobRow(existing)).toMatchObject({
                kind: "stack.test",
                payload: { userId: alice.id },
                status: "pending",
            });
            expect(sql(`select count(*) from public.db_jobs where kind = 'account.delete' and payload->>'userId' = '${bob.id}'`)).toBe("0");
        });

        it("refuses the worker's queue functions", async () => {
            for (const [fn, args] of [
                ["claim_db_jobs", { p_limit: 5, p_stale_seconds: 600 }],
                ["claim_db_job", { p_id: existing, p_stale_seconds: 600 }],
                ["cancel_db_jobs", { p_dedupe_keys: ["x"] }],
                ["document_cache_writer_active", { p_version_ids: [ids.version] }],
            ] as const) {
                const r = (await alice.db.rpc(fn, args)) as Rpc;
                expect(r.error?.code, fn).toBe("42501");
            }
            expect(jobRow(existing)).toMatchObject({ status: "pending", attempts: 0 });
        });

        it("refuses a user who bypasses the gate, for the table and for enqueue_job", async () => {
            expect((await outcome(alice.direct.from("db_jobs").select("id"))).errorCode).toBe("42501");
            const r = (await alice.direct.rpc("enqueue_job", {
                p_kind: "audit.chat_turn",
                p_payload: audit(),
            })) as Rpc;
            expect(r.error?.code).toBe("42501");
            expect((await alice.direct.rpc("live_db_job_keys", { p_dedupe_keys: ["x"] }) as Rpc).error?.code).toBe("42501");
        });

        it("keeps the payload validators out of the API", async () => {
            for (const fn of ["job_conversion_convert", "job_check_keys", "job_optional_role"]) {
                const r = (await alice.db.rpc(fn, { p_payload: {} })) as Rpc;
                expect(r.error, fn).not.toBeNull();
            }
        });
    });

    // -----------------------------------------------------------------------
    // Kinds a user may not queue at all
    // -----------------------------------------------------------------------

    it.each([
        ["storage.cleanup", { keys: ["documents/victim/secret.pdf"], prefixes: [] }],
        ["document.cleanup", { versionId: randomUUID(), keys: ["documents/victim/secret.pdf"] }],
        ["account.delete", { userId: "SELF", userEmail: null }],
        ["mcp.refresh_token", { connectorId: randomUUID() }],
        ["memory.consolidate", { actorUserId: "SELF" }],
        ["document.extract_text", { versionId: randomUUID(), revision: randomUUID() }],
        ["stack.unknown_kind", {}],
    ])("refuses %s for a signed-in user, even about themselves", async (kind, raw) => {
        const payload = JSON.parse(JSON.stringify(raw).replaceAll("SELF", alice.id));
        const r = await enqueue(alice, kind, payload);
        expect(r.error?.code).toBe("42501");
        expect(sql(`select count(*) from public.db_jobs where kind = '${kind}' and requested_by = '${alice.id}'`)).toBe("0");
    });

    // -----------------------------------------------------------------------
    // The secret key queues anything, as before
    // -----------------------------------------------------------------------

    it("lets the secret key queue every kind, unstamped, with its own options", async () => {
        const admin = { db: stack.admin as unknown as Db };
        const runAt = new Date(Date.now() + 3_600_000).toISOString();
        for (const kind of [...ALL_KINDS, "stack.test"]) {
            const r = await enqueue(admin, kind, { probe: kind, userId: sam.id }, { max: 7, runAt });
            expect(r.error, kind).toBeNull();
            const row = jobRow(jobId(r).job_id)!;
            expect(row).toMatchObject({
                kind,
                payload: { probe: kind, userId: sam.id },
                max_attempts: 7,
                requested_by: null,
                status: "pending",
            });
            expect(Date.parse(row.run_at as string)).toBe(Date.parse(runAt));
        }
    });

    it("dedupes the secret key's enqueue onto the live job, exactly as the insert did", async () => {
        const admin = { db: stack.admin as unknown as Db };
        const key = `stack.dedupe:${randomUUID()}`;
        const first = jobId(await enqueue(admin, "stack.test", {}, { dedupe: key }));
        trash.push(first.job_id);
        const second = jobId(await enqueue(admin, "stack.test", { other: true }, { dedupe: key }));
        expect(first.deduped).toBe(false);
        expect(second).toEqual({ job_id: first.job_id, deduped: true });
        expect(sql(`select count(*) from public.db_jobs where dedupe_key = '${key}'`)).toBe("1");
        // A finished job frees its key.
        sql(`update public.db_jobs set status = 'done' where id = '${first.job_id}'`);
        const third = jobId(await enqueue(admin, "stack.test", {}, { dedupe: key }));
        trash.push(third.job_id);
        expect(third.deduped).toBe(false);
        expect(third.job_id).not.toBe(first.job_id);
    });

    it("works through the backend's own enqueueDbJob with the secret key", async () => {
        const out = await enqueueDbJob(stack.admin as unknown as Db, {
            kind: "storage.cleanup",
            payload: { keys: ["k"], prefixes: [] },
            maxAttempts: 8,
        });
        trash.push(out.id!);
        expect(out.deduped).toBe(false);
        expect(jobRow(out.id!)).toMatchObject({ kind: "storage.cleanup", max_attempts: 8, requested_by: null });
    });

    // -----------------------------------------------------------------------
    // Rules every allowlisted kind shares
    // -----------------------------------------------------------------------

    describe("common rules for a user's enqueue", () => {
        it("refuses a chosen dedupe key, a changed attempt budget and a schedule", async () => {
            const bad = await enqueue(alice, "export.build",
                { userId: alice.id, userEmail: null, type: "account", orgId: null },
                { dedupe: `account.delete:${sam.id}`, max: 3 });
            expect(bad.error?.code).toBe("42501");
            const max = await enqueue(alice, "conversion.convert", conversion(alice),
                { dedupe: conversionJobId(ids.version, path()), max: 1000 });
            expect(max.error?.code).toBe("22023");
            const runAt = await enqueue(alice, "audit.chat_turn", audit(), { runAt: new Date(Date.now() + 86_400_000).toISOString() });
            expect(runAt.error?.code).toBe("22023");
        });

        it("refuses a payload that is not an object", async () => {
            expect((await enqueue(alice, "audit.chat_turn", [audit()])).error?.code).toBe("22023");
            expect((await enqueue(alice, "audit.chat_turn", "x")).error?.code).toBe("22023");
        });
    });

    // -----------------------------------------------------------------------
    // audit.chat_turn
    // -----------------------------------------------------------------------

    describe("audit.chat_turn", () => {
        it("queues the caller's own turn, stamped, with the confirmed address", async () => {
            const r = await enqueue(alice, "audit.chat_turn", audit({ userEmail: "someone-else@evil.test" }));
            expect(r.error).toBeNull();
            const row = jobRow(jobId(r).job_id)!;
            expect(row).toMatchObject({
                kind: "audit.chat_turn",
                requested_by: alice.id,
                max_attempts: 5,
                payload: { base: { userId: alice.id, userEmail: alice.email, orgId: ids.org, chatId: ids.chat } },
            });
        });

        it.each([
            ["another user's id", () => audit({ userId: sam.id })],
            ["an organization the caller is not in", () => audit({ orgId: ids.samOrg })],
            ["a deleted organization", () => audit({ orgId: ids.deletedOrg })],
            ["another user's chat", () => audit({ chatId: ids.samChat })],
            ["another user's project", () => audit({ projectId: ids.samProject })],
        ])("refuses %s with 42501", async (_name, payload) => {
            const before = sql(`select count(*) from public.db_jobs where kind = 'audit.chat_turn'`);
            const r = await enqueue(alice, "audit.chat_turn", payload());
            expect(r.error?.code).toBe("42501");
            expect(sql(`select count(*) from public.db_jobs where kind = 'audit.chat_turn'`)).toBe(before);
        });

        it("refuses unknown keys, a storage key and wrong types", async () => {
            expect((await enqueue(alice, "audit.chat_turn", { ...audit(), storageKey: "documents/x" })).error?.code).toBe("22023");
            expect((await enqueue(alice, "audit.chat_turn", audit({ storagePath: "documents/x" }))).error?.code).toBe("22023");
            expect((await enqueue(alice, "audit.chat_turn", audit({ status: "hacked" }))).error?.code).toBe("22023");
            expect((await enqueue(alice, "audit.chat_turn", audit({ chatId: "not-a-uuid" }))).error?.code).toBe("22023");
            expect((await enqueue(alice, "audit.chat_turn", { ...audit(), events: "x" })).error?.code).toBe("22023");
        });

        it("works through enqueueDbJob with the user's client", async () => {
            const out = await enqueueDbJob(alice.db as Db, {
                kind: "audit.chat_turn",
                payload: audit({ orgId: null, chatId: null, projectId: null, surface: "word" }),
            });
            expect(jobRow(out.id!)).toMatchObject({ requested_by: alice.id });
        });

        it("lets a viewer audit a turn in a chat they can open, never as someone else", async () => {
            // Not a viewer of alice's chat? chat_role follows the project.
            const own = await enqueue(vic, "audit.chat_turn", audit({ userId: vic.id, orgId: null, userEmail: null }));
            expect(own.error).toBeNull();
            const forged = await enqueue(vic, "audit.chat_turn", audit({ userId: alice.id, orgId: null }));
            expect(forged.error?.code).toBe("42501");
        });
    });

    // -----------------------------------------------------------------------
    // export.build
    // -----------------------------------------------------------------------

    describe("export.build", () => {
        const accountKey = () => `export:${alice.id}:account:personal`;

        it("queues the caller's own account export, deduped per (user, type, workspace)", async () => {
            const payload = { userId: alice.id, userEmail: "spoof@evil.test", type: "account", orgId: null };
            const first = await enqueue(alice, "export.build", payload, { dedupe: accountKey(), max: 3 });
            expect(first.error).toBeNull();
            const second = await enqueue(alice, "export.build", payload, { dedupe: accountKey(), max: 3 });
            expect(jobId(second)).toEqual({ job_id: jobId(first).job_id, deduped: true });
            expect(jobRow(jobId(first).job_id)).toMatchObject({
                requested_by: alice.id,
                dedupe_key: accountKey(),
                max_attempts: 3,
                payload: { userId: alice.id, userEmail: alice.email, type: "account" },
            });
        });

        it("refuses another user's export and an organization the caller may not export from", async () => {
            const other = await enqueue(alice, "export.build",
                { userId: sam.id, userEmail: null, type: "account", orgId: null },
                { dedupe: `export:${sam.id}:account:personal`, max: 3 });
            expect(other.error?.code).toBe("42501");
            const foreignOrg = await enqueue(alice, "export.build",
                { userId: alice.id, userEmail: null, type: "chats", orgId: ids.samOrg },
                { dedupe: `export:${alice.id}:chats:${ids.samOrg}`, max: 3 });
            expect(foreignOrg.error?.code).toBe("42501");
            expect(sql(`select count(*) from public.db_jobs where kind = 'export.build' and requested_by = '${alice.id}' and payload->>'userId' = '${sam.id}'`)).toBe("0");
        });

        it("lets a member export an organization workspace only once its owners allow it", async () => {
            const payload = { userId: mem.id, userEmail: null, type: "chats", orgId: ids.org };
            const opts = { dedupe: `export:${mem.id}:chats:${ids.org}`, max: 3 };
            expect((await enqueue(mem, "export.build", payload, opts)).error?.code).toBe("42501");
            sql(`update public.organizations set allow_member_exports = true where id = '${ids.org}'`);
            try {
                expect((await enqueue(mem, "export.build", payload, opts)).error).toBeNull();
            } finally {
                sql(`update public.organizations set allow_member_exports = false where id = '${ids.org}'`);
            }
            // Owners are never held back.
            const owner = await enqueue(alice, "export.build",
                { userId: alice.id, userEmail: null, type: "memory-zip", orgId: ids.org },
                { dedupe: `export:${alice.id}:memory-zip:${ids.org}`, max: 3 });
            expect(owner.error).toBeNull();
        });

        it("lets only an organization's owners and admins export its audit log", async () => {
            const query = { orgId: ids.org, sortBy: "created_at", sortDirection: "desc", page: 1, limit: 2000 };
            for (const [user, code] of [[alice, null], [adm, null], [mem, "42501"], [sam, "42501"]] as const) {
                const r = await enqueue(user, "export.build",
                    { userId: user.id, userEmail: null, type: "audit-csv", query }, { max: 3 });
                expect(r.error?.code ?? null, user.email).toBe(code);
            }
            const tooMany = await enqueue(alice, "export.build",
                { userId: alice.id, type: "audit-csv", query: { ...query, limit: 10_000 } }, { max: 3 });
            expect(tooMany.error?.code).toBe("22023");
        });

        it("authorises every document of a zip export", async () => {
            const own = await enqueue(vic, "export.build",
                { userId: vic.id, userEmail: null, type: "documents-zip", document_ids: [ids.doc] }, { max: 3 });
            expect(own.error).toBeNull();
            const mixed = await enqueue(alice, "export.build",
                { userId: alice.id, userEmail: null, type: "documents-zip", document_ids: [ids.doc, ids.samDoc] }, { max: 3 });
            expect(mixed.error?.code).toBe("42501");
            const stranger = await enqueue(sam, "export.build",
                { userId: sam.id, userEmail: null, type: "documents-zip", document_ids: [ids.doc] }, { max: 3 });
            expect(stranger.error?.code).toBe("42501");
            const unconfirmed = await enqueue(uma, "export.build",
                { userId: uma.id, userEmail: uma.email, type: "documents-zip", document_ids: [ids.doc] }, { max: 3 });
            expect(unconfirmed.error?.code).toBe("42501");
        });

        it("refuses unknown keys and a storage key", async () => {
            const base = { userId: alice.id, userEmail: null, type: "account", orgId: null };
            const opts = { dedupe: `export:${alice.id}:account:personal`, max: 3 };
            expect((await enqueue(alice, "export.build", { ...base, storagePath: `exports/${sam.id}/x` }, opts)).error?.code).toBe("22023");
            expect((await enqueue(alice, "export.build", { ...base, document_ids: [ids.doc] }, opts)).error?.code).toBe("22023");
            expect((await enqueue(alice, "export.build", { ...base, type: "everything" }, opts)).error?.code).toBe("22023");
        });

        it("stores no address for an unconfirmed account", async () => {
            const r = await enqueue(uma, "export.build",
                { userId: uma.id, userEmail: uma.email, type: "account", orgId: null },
                { dedupe: `export:${uma.id}:account:personal`, max: 3 });
            expect(r.error).toBeNull();
            expect(jobRow(jobId(r).job_id)).toMatchObject({ payload: { userEmail: null }, requested_by: uma.id });
        });

        it("shows an export's state only to its owner", async () => {
            const id = jobId(await enqueue(alice, "export.build",
                { userId: alice.id, userEmail: null, type: "account", orgId: null },
                { dedupe: accountKey(), max: 3 })).job_id;
            sql(`update public.db_jobs set status = 'done', result = '{"storage_path":"exports/${alice.id}/x.json","filename":"x.json"}' where id = '${id}'`);
            try {
                expect(await getExportJob(alice.db as Db, id, alice.id)).toMatchObject({
                    id, status: "done", result: { filename: "x.json" },
                });
                expect(await getExportJob(sam.db as Db, id, sam.id)).toBeNull();
                await expect(getExportJob(sam.db as Db, id, alice.id)).rejects.toMatchObject({ code: "42501" });
                // The secret key reads it for the user it names.
                expect(await getExportJob(stack.admin as unknown as Db, id, alice.id)).toMatchObject({ id });
                expect(await getExportJob(stack.admin as unknown as Db, id, sam.id)).toBeNull();
                expect(await getExportJob(alice.db as Db, "not-a-uuid", alice.id)).toBeNull();
            } finally {
                sql(`update public.db_jobs set status = 'failed', finished_at = now() where id = '${id}'`);
            }
        });

        it("queues a selected-document ZIP and an audit CSV through startUserExport", async () => {
            const zip = { userId: alice.id, userEmail: alice.email, type: "documents-zip", document_ids: [ids.doc] };
            const query = { orgId: ids.org, sortBy: "created_at", sortDirection: "desc", page: 1, limit: 2000 };
            const audit = { userId: alice.id, userEmail: alice.email, type: "audit-csv", query };
            const results = [
                await startUserExport(alice.db as Db, { userId: alice.id, type: "documents-zip", payload: zip }),
                await startUserExport(alice.db as Db, { userId: alice.id, type: "documents-zip", payload: { ...zip } }),
                await startUserExport(alice.db as Db, { userId: alice.id, type: "audit-csv", payload: audit }),
            ];
            const jobs = results.flatMap((r) => (r.ok ? [r.exportId] : []));
            try {
                for (const r of results) expect(r.ok ? null : r.detail).toBeNull();
                // No dedupe key: a repeat builds again.
                expect(new Set(jobs).size).toBe(3);
            } finally {
                for (const id of jobs)
                    sql(`update public.db_jobs set status = 'failed', finished_at = now() where id = '${id}'`);
            }
        });

        it("withdraws an audit export from someone who is no longer an admin", async () => {
            const query = { orgId: ids.org, sortBy: "created_at", sortDirection: "desc", page: 1, limit: 2000 };
            const id = jobId(await enqueue(adm, "export.build",
                { userId: adm.id, userEmail: null, type: "audit-csv", query }, { max: 3 })).job_id;
            expect(await getExportJob(adm.db as Db, id, adm.id)).toMatchObject({ id, auditOrgId: ids.org });
            sql(`update public.org_members set role = 'member' where org_id = '${ids.org}' and user_id = '${adm.id}'`);
            try {
                expect(await getExportJob(adm.db as Db, id, adm.id)).toBeNull();
            } finally {
                sql(`update public.org_members set role = 'admin' where org_id = '${ids.org}' and user_id = '${adm.id}'`);
            }
        });
    });

    // -----------------------------------------------------------------------
    // conversion.convert
    // -----------------------------------------------------------------------

    describe("conversion.convert", () => {
        const key = () => conversionJobId(ids.version, path());

        it("lets an editor queue a conversion of the version's own file, with the key the backend computes", async () => {
            const out = await enqueueConversion(conversion(bob) as never, bob.db as Db);
            expect(out.deduped).toBe(false);
            expect(jobRow(out.id!)).toMatchObject({
                kind: "conversion.convert",
                requested_by: bob.id,
                dedupe_key: key(),
                max_attempts: 3,
                payload: { userId: bob.id, storagePath: path(), documentId: ids.doc },
            });
            // The owner's identical request collapses into it.
            const again = await enqueue(alice, "conversion.convert", conversion(alice), { dedupe: key(), max: 3 });
            expect(jobId(again)).toEqual({ job_id: out.id, deduped: true });
        });

        it.each([
            ["a viewer", () => vic, () => conversion(vic)],
            ["a stranger", () => sam, () => conversion(sam)],
            ["an unconfirmed grantee", () => uma, () => conversion(uma)],
            ["someone naming another user", () => bob, () => conversion(bob, { userId: alice.id })],
            ["another user's document", () => alice, () => conversion(alice, {
                documentId: ids.samDoc, versionId: ids.samVersion, storagePath: `documents/${sam.id}/${ids.samDoc}/source.doc`,
                pdfKey: `converted-pdfs/${alice.id}/${ids.samDoc}.pdf`,
            })],
            ["a version of another document", () => alice, () => conversion(alice, { versionId: ids.samVersion })],
            ["an archived project's document", () => alice, () => conversion(alice, {
                documentId: ids.archivedDoc, versionId: ids.archivedVersion,
                storagePath: `documents/${alice.id}/${ids.archivedDoc}/source.doc`,
                pdfKey: `converted-pdfs/${alice.id}/${ids.archivedDoc}.pdf`,
            })],
            ["a storage key that is not the version's file", () => alice, () => conversion(alice, {
                storagePath: `documents/${sam.id}/${ids.samDoc}/source.doc`,
            })],
            ["a rendition key outside the caller's namespace", () => alice, () => conversion(alice, {
                pdfKey: `converted-pdfs/${sam.id}/${ids.samDoc}.pdf`,
            })],
            ["a rendition key that escapes its folder", () => alice, () => conversion(alice, {
                pdfKey: `converted-pdfs/${alice.id}/${ids.doc}/../../../documents/${sam.id}/x.pdf`,
            })],
        ])("refuses %s with 42501", async (_name, user, payload) => {
            const p = payload() as { versionId: string; storagePath: string };
            const count = () => sql(`select count(*) from public.db_jobs where kind = 'conversion.convert'`);
            const before = count();
            const r = await enqueue(user(), "conversion.convert", p, {
                dedupe: conversionJobId(p.versionId, p.storagePath), max: 3,
            });
            expect(r.error?.code).toBe("42501");
            expect(count()).toBe(before);
        });

        it("refuses unknown keys", async () => {
            const r = await enqueue(bob, "conversion.convert", { ...conversion(bob), keys: ["x"] }, { dedupe: key(), max: 3 });
            expect(r.error?.code).toBe("22023");
        });

        it("refuses a removed collaborator at once", async () => {
            sql(`update public.db_jobs set status = 'done' where dedupe_key = '${key()}'`);
            sql(`delete from public.project_access_grants where project_id = '${ids.project}' and email = '${bob.email}'`);
            try {
                const r = await enqueue(bob, "conversion.convert", conversion(bob), { dedupe: key(), max: 3 });
                expect(r.error?.code).toBe("42501");
            } finally {
                sql(`insert into public.project_access_grants (project_id, email, role) values ('${ids.project}', '${bob.email}', 'editor')`);
            }
        });
    });

    // -----------------------------------------------------------------------
    // extraction.extract
    // -----------------------------------------------------------------------

    describe("extraction.extract", () => {
        it("lets an editor queue a row of a review they can edit", async () => {
            const out = await enqueueExtraction(extraction(bob) as never, bob.db as Db);
            expect(jobRow(out.id!)).toMatchObject({
                kind: "extraction.extract",
                requested_by: bob.id,
                dedupe_key: extractionJobId(ids.review, ids.row, undefined, ids.generation),
                payload: { userId: bob.id, reviewId: ids.review, rowId: ids.row },
            });
            const cell = await enqueueExtraction({ ...extraction(alice), columnIndex: 2 } as never, alice.db as Db);
            expect(jobRow(cell.id!)).toMatchObject({ dedupe_key: extractionJobId(ids.review, ids.row, 2) });
        });

        it.each([
            ["a viewer", () => vic, () => extraction(vic)],
            ["a stranger", () => sam, () => extraction(sam)],
            ["someone naming another user (whose API keys would pay)", () => bob, () => extraction(bob, { userId: alice.id })],
            ["another user's review", () => alice, () => extraction(alice, { reviewId: ids.samReview, rowId: ids.samRow, generationId: undefined })],
            ["a row of another review", () => alice, () => extraction(alice, { rowId: ids.samRow })],
            ["a generation that is not the review's", () => alice, () => extraction(alice, { generationId: randomUUID() })],
        ])("refuses %s with 42501", async (_name, user, payload) => {
            const p = payload() as { reviewId: string; rowId: string; generationId?: string };
            const r = await enqueue(user(), "extraction.extract", p, {
                dedupe: extractionJobId(p.reviewId, p.rowId, undefined, p.generationId), max: 3,
            });
            expect(r.error?.code).toBe("42501");
        });

        it("refuses a canceled marker, unknown keys and a storage key", async () => {
            const k = extractionJobId(ids.review, ids.row, undefined, ids.generation);
            for (const extra of [{ canceled: true }, { storagePath: "documents/x" }, { model: "m" }]) {
                const r = await enqueue(alice, "extraction.extract", { ...extraction(alice), ...extra }, { dedupe: k, max: 3 });
                expect(r.error?.code).toBe("22023");
            }
        });

        it("cancels only the review's own extraction jobs, and only for an editor", async () => {
            const admin = { db: stack.admin as unknown as Db };
            const rowKey = extractionJobId(ids.review, ids.row, 5);
            const job = jobId(await enqueue(alice, "extraction.extract",
                { ...extraction(alice), columnIndex: 5 }, { dedupe: rowKey, max: 3 })).job_id;
            // Another kind under the same key is not the review's extraction job.
            const decoy = jobId(await enqueue(admin, "stack.test", { reviewId: ids.review }, { dedupe: `decoy_${rowKey}` })).job_id;
            for (const user of [vic, sam]) {
                await expect(
                    removeQueuedExtractionJobs(ids.review, [ids.row], [5], null, user.db as Db),
                ).rejects.toThrow();
            }
            expect(jobRow(job)).not.toBeNull();
            // Sam's review id with alice's keys touches nothing of alice's.
            const samCancel = (await sam.db.rpc("cancel_extraction_jobs", {
                p_review_id: ids.samReview, p_dedupe_keys: [rowKey],
            })) as Rpc;
            expect(samCancel.data).toBe(0);
            expect(jobRow(job)).not.toBeNull();

            const out = await removeQueuedExtractionJobs(ids.review, [ids.row], [5], null, bob.db as Db);
            expect(out.removed).toBe(1);
            expect(jobRow(job)).toBeNull();
            expect(jobRow(decoy)).not.toBeNull();
        });

        it("marks a running job canceled instead of removing it", async () => {
            const rowKey = extractionJobId(ids.review, ids.row, 6);
            const job = jobId(await enqueue(alice, "extraction.extract",
                { ...extraction(alice), columnIndex: 6 }, { dedupe: rowKey, max: 3 })).job_id;
            sql(`update public.db_jobs set status = 'running', claimed_at = now() where id = '${job}'`);
            await removeQueuedExtractionJobs(ids.review, [ids.row], [6], null, alice.db as Db);
            expect(jobRow(job)).toMatchObject({ status: "running", payload: { canceled: true } });
            sql(`update public.db_jobs set status = 'done' where id = '${job}'`);
        });
    });

    // -----------------------------------------------------------------------
    // document.precompute_text
    // -----------------------------------------------------------------------

    describe("document.precompute_text", () => {
        it("lets anyone who can read the version warm its cache", async () => {
            const r = await enqueue(vic, "document.precompute_text", precompute(), { dedupe: `precompute:${ids.version}`, max: 3 });
            expect(r.error).toBeNull();
            expect(jobRow(jobId(r).job_id)).toMatchObject({ requested_by: vic.id, payload: { storagePath: path() } });
        });

        it.each([
            ["a stranger", () => sam, () => precompute()],
            ["another user's version", () => alice, () => precompute({ versionId: ids.samVersion, storagePath: `documents/${sam.id}/${ids.samDoc}/source.doc` })],
            ["a storage key that is not the version's", () => alice, () => precompute({ storagePath: `documents/${sam.id}/${ids.samDoc}/source.doc` })],
            ["an unconfirmed grantee", () => uma, () => precompute()],
        ])("refuses %s with 42501", async (_name, user, payload) => {
            const p = payload() as { versionId: string };
            const r = await enqueue(user(), "document.precompute_text", p, { dedupe: `precompute:${p.versionId}`, max: 3 });
            expect(r.error?.code).toBe("42501");
        });

        it("refuses unknown keys", async () => {
            const r = await enqueue(alice, "document.precompute_text", { ...precompute(), keys: ["x"] }, { dedupe: `precompute:${ids.version}`, max: 3 });
            expect(r.error?.code).toBe("22023");
        });
    });

    // -----------------------------------------------------------------------
    // playbook.review and playbook.import
    // -----------------------------------------------------------------------

    describe("playbooks", () => {
        it("refuses a review while authz.playbook_role does not exist, then authorises with it", async () => {
            const missing = sql(`select to_regprocedure('authz.playbook_role(uuid)') is null`) === "t";
            if (missing) {
                const r = await enqueue(alice, "playbook.review", review(), { dedupe: `playbook.review:${ids.run}`, max: 3 });
                expect(r.error?.code).toBe("42501");
                // A stand-in for the playbooks migration's helper: the owner
                // of a playbook may run it. Dropped after the suite.
                sql(`create function authz.playbook_role(p_playbook_id uuid) returns text
                       language sql stable security definer set search_path = '' as $$
                       select case when exists (select 1 from public.playbooks b
                         where b.id = p_playbook_id and b.user_id = auth.uid()) then 'owner' end $$;
                     revoke all on function authz.playbook_role(uuid) from public;`);
                createdHelper = true;
            }
            const r = await enqueue(alice, "playbook.review", review({ userEmail: "x@evil.test" }), { dedupe: `playbook.review:${ids.run}`, max: 3 });
            expect(r.error).toBeNull();
            expect(jobRow(jobId(r).job_id)).toMatchObject({
                requested_by: alice.id,
                payload: { runId: ids.run, userId: alice.id, userEmail: alice.email },
            });
        });

        it.each([
            ["another user's run", () => alice, () => review({ runId: ids.samRun })],
            ["a run while naming another user", () => sam, () => review({ runId: ids.samRun, userId: alice.id })],
            ["alice's run as a stranger", () => sam, () => review({ userId: sam.id })],
            ["an expected version of another document", () => alice, () => review({
                expectedVersion: { id: ids.samVersion, storagePath: `documents/${sam.id}/${ids.samDoc}/source.doc` },
            })],
            ["an expected version with another storage key", () => alice, () => review({
                expectedVersion: { id: ids.version, storagePath: `documents/${sam.id}/${ids.samDoc}/source.doc` },
            })],
        ])("refuses %s with 42501", async (_name, user, payload) => {
            sql(`update public.db_jobs set status = 'done' where dedupe_key like 'playbook.review:%' and requested_by is not null`);
            const p = payload() as { runId: string };
            const r = await enqueue(user(), "playbook.review", p, { dedupe: `playbook.review:${p.runId}`, max: 3 });
            expect(r.error?.code).toBe("42501");
        });

        it("refuses unknown review keys", async () => {
            const r = await enqueue(alice, "playbook.review", { ...review(), playbookId: ids.samPlaybook }, { dedupe: `playbook.review:${ids.run}`, max: 3 });
            expect(r.error?.code).toBe("22023");
        });

        it("queues the caller's recorded import from their own staged upload", async () => {
            const r = await enqueue(alice, "playbook.import", importPayload(), { dedupe: `playbook.import:${ids.attempt}`, max: 3 });
            expect(r.error).toBeNull();
            expect(jobRow(jobId(r).job_id)).toMatchObject({ requested_by: alice.id, payload: { attemptId: ids.attempt } });
            sql(`update public.db_jobs set status = 'done' where id = '${jobId(r).job_id}'`);
        });

        it.each([
            ["another user's import", () => importPayload({ attemptId: ids.samAttempt })],
            ["a staged key in another user's folder", () => importPayload({ storageKey: `playbooks/${sam.id}/imports/${randomUUID()}.docx` })],
            ["a staged key that escapes its folder", () => importPayload({ storageKey: `playbooks/${alice.id}/imports/../../../documents/${sam.id}/x.docx` })],
            ["an arbitrary storage key", () => importPayload({ storageKey: `documents/${sam.id}/${ids.samDoc}/source.doc` })],
            ["a new playbook id that already exists", () => importPayload({ newPlaybookId: ids.samPlaybook })],
            ["a replace target the row did not record", () => importPayload({ replacePlaybookId: ids.samPlaybook })],
            ["another user's document as the source", () => importPayload({ storageKey: undefined, documentId: ids.samDoc })],
            ["a model the row did not record", () => importPayload({ model: "expensive" })],
            ["another user's id", () => importPayload({ userId: sam.id })],
        ])("refuses %s with 42501", async (_name, payload) => {
            const p = JSON.parse(JSON.stringify(payload())) as { attemptId: string };
            const r = await enqueue(alice, "playbook.import", p, { dedupe: `playbook.import:${p.attemptId}`, max: 3 });
            expect(r.error?.code).toBe("42501");
        });

        it("refuses unknown import keys", async () => {
            const r = await enqueue(alice, "playbook.import", { ...importPayload(), keys: ["x"] }, { dedupe: `playbook.import:${ids.attempt}`, max: 3 });
            expect(r.error?.code).toBe("22023");
        });
    });

    // -----------------------------------------------------------------------
    // What a request may learn about jobs
    // -----------------------------------------------------------------------

    describe("job liveness", () => {
        it("tells a user about their own live jobs only", async () => {
            const key = `export:${alice.id}:tabular-reviews:personal`;
            await enqueue(alice, "export.build",
                { userId: alice.id, userEmail: null, type: "tabular-reviews", orgId: null }, { dedupe: key, max: 3 });
            expect([...(await liveDbJobDedupeKeys(alice.db as Db, [key, "nope"]))]).toEqual([key]);
            expect([...(await liveDbJobDedupeKeys(sam.db as Db, [key]))]).toEqual([]);
            expect([...(await liveDbJobDedupeKeys(bob.db as Db, [key]))]).toEqual([]);
            expect([...(await liveDbJobDedupeKeys(stack.admin as unknown as Db, [key]))]).toEqual([key]);
        });

        it("recognises a job queued before requested_by by the user it names", async () => {
            const key = `stack.legacy:${randomUUID()}`;
            sql(`insert into public.db_jobs (kind, payload, dedupe_key) values ('stack.test', '{"userId":"${alice.id}"}', '${key}')`);
            expect([...(await liveDbJobDedupeKeys(alice.db as Db, [key]))]).toEqual([key]);
            expect([...(await liveDbJobDedupeKeys(sam.db as Db, [key]))]).toEqual([]);
        });

        it("hands a user only the cleanup rows their own request queued", async () => {
            const mine = sql(`insert into public.db_jobs (kind, payload, requested_by) values ('document.cleanup', '{"keys":[]}', '${alice.id}') returning id`);
            const theirs = sql(`insert into public.db_jobs (kind, payload, requested_by) values ('document.cleanup', '{"keys":[]}', '${sam.id}') returning id`);
            const unowned = sql(`insert into public.db_jobs (kind, payload) values ('document.cleanup', '{"keys":[]}') returning id`);
            try {
                const asAlice = (await alice.db.rpc("pending_document_cleanup_job_ids", { p_limit: 50 })) as Rpc;
                expect(asAlice.error).toBeNull();
                expect(asAlice.data).toContain(mine);
                expect(asAlice.data).not.toContain(theirs);
                expect(asAlice.data).not.toContain(unowned);
                const asAdmin = (await stack.admin.rpc("pending_document_cleanup_job_ids", { p_limit: 50 })) as Rpc;
                expect(asAdmin.data).toEqual(expect.arrayContaining([mine, theirs, unowned]));
            } finally {
                sql(`delete from public.db_jobs where id in ('${mine}', '${theirs}', '${unowned}')`);
            }
        });

        it("stamps a row inserted during a user's request with that user, and the secret key's with nobody", () => {
            // The column default covers inserts a definer trigger makes while
            // a user's request runs (document cleanup, playbook cleanup).
            const asUser = sql(`
              begin;
              select set_config('request.jwt.claims', '{"sub":"${alice.id}","role":"authenticated"}', true);
              insert into public.db_jobs (kind, payload) values ('stack.default', '{}');
              select requested_by from public.db_jobs where kind = 'stack.default';
              rollback;`).split("\n").pop();
            expect(asUser).toBe(alice.id);
            const asService = sql(`
              with ins as (insert into public.db_jobs (kind, payload) values ('stack.default', '{}') returning requested_by)
              select coalesce(requested_by::text, 'null') from ins`);
            expect(asService).toBe("null");
            sql(`delete from public.db_jobs where kind = 'stack.default'`);
        });
    });

    // -----------------------------------------------------------------------
    // Catalog
    // -----------------------------------------------------------------------

    it("keeps the catalog exactly as designed", () => {
        expect(sql(`select count(*) from information_schema.role_table_grants
                     where table_schema = 'public' and table_name = 'db_jobs'
                       and grantee in ('authenticated', 'anon', 'PUBLIC')`)).toBe("0");
        expect(sql(`select count(*) from information_schema.column_privileges
                     where table_schema = 'public' and table_name = 'db_jobs'
                       and grantee in ('authenticated', 'anon', 'PUBLIC')`)).toBe("0");
        expect(sql(`select relrowsecurity from pg_class where oid = 'public.db_jobs'::regclass`)).toBe("t");
        expect(sql(`select count(*) from pg_policies where schemaname = 'public' and tablename = 'db_jobs'`)).toBe("0");

        const exec = (fn: string, role: string) =>
            sql(`select has_function_privilege('${role}', '${fn}', 'execute')`);
        for (const fn of [
            "public.enqueue_job(text,jsonb,text,integer,timestamptz)",
            "public.live_db_job_keys(text[])",
            "public.pending_document_cleanup_job_ids(integer)",
            "public.get_export_job(uuid,uuid)",
            "public.cancel_extraction_jobs(uuid,text[])",
        ]) {
            expect(exec(fn, "authenticated"), fn).toBe("t");
            expect(exec(fn, "service_role"), fn).toBe("t");
            expect(exec(fn, "anon"), fn).toBe("f");
            expect(sql(`select prosecdef from pg_proc where oid = '${fn}'::regprocedure`), fn).toBe("t");
            expect(sql(`select proconfig::text from pg_proc where oid = '${fn}'::regprocedure`), fn).toBe('{"search_path=\\"\\""}');
        }
        for (const fn of [
            "public.claim_db_jobs(integer,integer,text)",
            "public.claim_db_job(uuid,integer)",
            "public.cancel_db_jobs(text[])",
            "public.document_cache_writer_active(text[])",
        ]) {
            expect(exec(fn, "authenticated"), fn).toBe("f");
            expect(exec(fn, "anon"), fn).toBe("f");
            expect(exec(fn, "service_role"), fn).toBe("t");
        }
        // The validators: nobody but the owner (enqueue_job runs as it).
        expect(sql(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                     where n.nspname = 'authz' and p.proname like 'job\\_%'
                       and (has_function_privilege('authenticated', p.oid, 'execute')
                         or has_function_privilege('anon', p.oid, 'execute')
                         or has_function_privilege('service_role', p.oid, 'execute'))`)).toBe("0");
        // No function in public that writes db_jobs is executable by a user
        // without being one of the guarded entry points above.
        const open = sql(`select string_agg(p.oid::regprocedure::text, ';' order by 1) from pg_proc p
                     join pg_namespace n on n.oid = p.pronamespace
                     where n.nspname = 'public' and p.prosrc ilike '%db_jobs%'
                       and has_function_privilege('authenticated', p.oid, 'execute')`);
        // The other domains' entries each bind their actor to the caller and
        // build the job from rows the caller is authorised for: memory turns
        // (rlsChats), account deletion (rlsAccounts), a playbook's running
        // replacement (rlsPlaybooks), a document's orphaned keys
        // (rlsDocuments), and Privacy & Data's export deletes and playbook
        // work cancels, and the organization playbook purge
        // (rlsPrivacyData). A new name here needs the same proof.
        expect(open.split(";").sort()).toEqual([
            "begin_memory_conversation_turn(text,uuid,uuid,uuid,integer,integer)",
            "cancel_extraction_jobs(uuid,text[])",
            "cancel_playbook_work(uuid,uuid[],uuid[],uuid[])",
            "delete_own_exports(uuid,uuid,text[])",
            "enqueue_job(text,jsonb,text,integer,timestamp with time zone)",
            "get_export_job(uuid,uuid)",
            "live_db_job_keys(text[])",
            "pending_document_cleanup_job_ids(integer)",
            "playbook_running_replacements(uuid,uuid,text)",
            "purge_org_playbooks(uuid,uuid)",
            "queue_document_orphan_cleanup(uuid,text[])",
            "release_memory_conversation_turn(text,uuid,uuid,integer)",
            "request_account_deletion(uuid,text)",
            "schedule_memory_consolidation(text,uuid,uuid,uuid,uuid,uuid,integer)",
        ]);
    });
});
