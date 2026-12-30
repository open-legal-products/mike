import { createHmac, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    createRlsStack,
    GATE_HEADER,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
    type StackClient,
} from "../helpers/rlsStack";

// Regression tests for the fixes in migration 20261216_21_authz_review_fixes:
// each block is a hole the adversarial review of 20261216_01.._20 opened, sent
// as a real request by a signed-in user through the backend's path (`db`:
// publishable key, the user's token, the gate header). Every block also has
// a positive control, so a refusal cannot pass because the seeding was wrong.
//
//   1. extraction.extract  the worker reads a row's sources with the secret
//                          key, so a review editor must not queue a row whose
//                          source documents they cannot all read (a row that
//                          is hidden from them), nor keep doing so once their
//                          access to a source is revoked.
//   2. playbook.review     a review carrying expectedVersion writes a new
//                          version of the document: only for an editor of it,
//                          never for someone who can only view it.
//   3. audit.chat_turn     the worker writes these events with the secret key,
//                          so the payload is held to record_audit_event's own
//                          limits: no event naming a document the caller cannot
//                          read, a real surface name, bounded flags, uuids.
//   4. step-up in the DB   the functions behind requireMfaIfEnrolled routes
//                          refuse a first-factor (aal1) session of an account
//                          with a verified factor, even when "require two-factor
//                          at sign-in" is off and the request skips the backend.
//   5. org audit events    administration events come only from owners and
//                          admins; a pending invitee records only the answer to
//                          the invitation, and only around answering it.
//   6. schema authz        the anonymous role has no usage on it.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

type RpcError = { code?: string; message: string };
type Rpc = { data: unknown; error: RpcError | null };

const jwtSecret = process.env.SUPABASE_TEST_JWT_SECRET;

/** The same session, re-signed as one that has used its second factor. */
function asAal2(token: string): string | null {
    const [header, payload] = token.split(".");
    const alg = JSON.parse(Buffer.from(header, "base64url").toString()).alg;
    if (!jwtSecret || alg !== "HS256") return null;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const body = Buffer.from(
        JSON.stringify({
            ...claims,
            aal: "aal2",
            amr: [...(claims.amr ?? []), { method: "totp", timestamp: claims.iat }],
        }),
    ).toString("base64url");
    const signature = createHmac("sha256", jwtSecret)
        .update(`${header}.${body}`)
        .digest("base64url");
    return `${header}.${body}.${signature}`;
}

/** A client that acts the way the backend does, for a given token. */
function gatedClient(token: string): StackClient {
    return createClient(process.env.SUPABASE_TEST_URL!, process.env.SUPABASE_TEST_ANON_KEY!, {
        accessToken: async () => token,
        global: { headers: { [GATE_HEADER]: process.env.SUPABASE_TEST_GATE_SECRET! } },
        auth: { persistSession: false, autoRefreshToken: false },
    }) as unknown as StackClient;
}

const enqueue = (
    db: StackClient,
    kind: string,
    payload: unknown,
    opts: { dedupe?: string | null; max?: number | null } = {},
) =>
    db.rpc("enqueue_job", {
        p_kind: kind,
        p_payload: payload,
        p_dedupe_key: opts.dedupe ?? null,
        p_max_attempts: opts.max ?? null,
        p_run_at: null,
    }) as unknown as Promise<Rpc>;

const jobOf = (r: Rpc) => (r.data as { job_id: string; deduped: boolean }[])[0];

const jobRow = (id: string) =>
    JSON.parse(sql(`select row_to_json(j) from public.db_jobs j where j.id = '${id}'`) || "null") as
        | Record<string, unknown>
        | null;

const jobCount = (userId: string, kind: string) =>
    sql(`select count(*) from public.db_jobs where requested_by = '${userId}' and kind = '${kind}'`);

maybeDescribe("authz review fixes (migration 20261216_21)", () => {
    let stack: RlsStack;
    const users: RlsUser[] = [];
    const projects: string[] = [];
    const orgs: string[] = [];
    const playbooks: string[] = [];
    const documents: string[] = [];

    const newUser = async (label: string) => {
        const user = await stack.createUser(`fix-${label}`);
        users.push(user);
        // The profile row exists once the session-state call has run.
        expect((await user.db.rpc("auth_session_state")).error).toBeNull();
        return user;
    };

    beforeAll(() => {
        stack = createRlsStack();
    });

    afterAll(async () => {
        const ids = users.map((u) => `'${u.id}'`).join(",");
        const list = (values: string[]) => values.map((v) => `'${v}'`).join(",");
        if (ids) {
            sql(`delete from public.db_jobs where requested_by in (${ids})
                   or payload->>'userId' in (${ids})
                   or payload->'base'->>'userId' in (${ids})`);
            sql(`delete from auth.mfa_factors where user_id in (${ids})`);
        }
        if (playbooks.length) sql(`delete from public.playbooks where id in (${list(playbooks)})`);
        if (projects.length) sql(`delete from public.projects where id in (${list(projects)})`);
        if (documents.length) sql(`delete from public.documents where id in (${list(documents)})`);
        if (orgs.length) {
            sql(`delete from public.chats where org_id in (${list(orgs)})`);
            sql(`delete from public.organizations where id in (${list(orgs)})`);
        }
        // Deleting documents queues cleanup of their versions' files.
        if (documents.length) {
            sql(`delete from public.db_jobs where kind = 'document.cleanup'
                   and payload->>'documentId' in (${list(documents)})`);
        }
        await stack.cleanup();
    }, 120_000);

    // -----------------------------------------------------------------------
    // 1. extraction.extract on rows whose sources the caller cannot read
    // -----------------------------------------------------------------------

    describe("extraction.extract: only rows whose sources the caller can read", () => {
        let alice: RlsUser; // owns projects P, X and Y and the review in P
        let bob: RlsUser; // editor of P (so of the review), viewer of Y
        let carl: RlsUser; // co-editor of P, owns a private standalone document
        const P = randomUUID();
        const X = randomUUID();
        const Y = randomUUID();
        const review = randomUUID();
        const docP = randomUUID();
        const docX = randomUUID();
        const docY = randomUUID();
        const docCarl = randomUUID();
        const rowP = randomUUID(); // sources: docP (readable by bob)
        const rowMixed = randomUUID(); // folder row: docP + docX (bob cannot read docX)
        const rowY = randomUUID(); // sources: docY (readable by bob until revoked)
        let rowCarl: string; // added by carl from his private document

        const extract = (user: RlsUser, rowId: string, column = 0) =>
            enqueue(user.db, "extraction.extract",
                { reviewId: review, userId: user.id, rowId, columnIndex: column },
                { dedupe: `extract_${review}_${rowId}_${column}`, max: 3 });

        beforeAll(async () => {
            alice = await newUser("ex-alice");
            bob = await newUser("ex-bob");
            carl = await newUser("ex-carl");
            projects.push(P, X, Y);
            documents.push(docCarl);
            sql(`
              insert into public.projects (id, user_id, name) values
                ('${P}', '${alice.id}', 'P'), ('${X}', '${alice.id}', 'X secret'), ('${Y}', '${alice.id}', 'Y');
              insert into public.project_access_grants (project_id, email, role) values
                ('${P}', '${bob.email}', 'editor'),
                ('${P}', '${carl.email}', 'editor'),
                ('${Y}', '${bob.email}', 'viewer');
              insert into public.documents (id, user_id, project_id, status) values
                ('${docP}', '${alice.id}', '${P}', 'ready'),
                ('${docX}', '${alice.id}', '${X}', 'ready'),
                ('${docY}', '${alice.id}', '${Y}', 'ready'),
                ('${docCarl}', '${carl.id}', null, 'ready');
              insert into public.tabular_reviews (id, user_id, project_id, title) values
                ('${review}', '${alice.id}', '${P}', 'Review');
              insert into public.tabular_review_rows (id, review_id, label, row_type, document_id, sort_index) values
                ('${rowP}', '${review}', 'P', 'document', '${docP}', 0),
                ('${rowMixed}', '${review}', 'Folder with X', 'folder', null, 1),
                ('${rowY}', '${review}', 'Y', 'document', '${docY}', 2);
              insert into public.tabular_review_row_sources (row_id, document_id, sort_index) values
                ('${rowP}', '${docP}', 0),
                ('${rowMixed}', '${docP}', 0), ('${rowMixed}', '${docX}', 1),
                ('${rowY}', '${docY}', 0);
            `);
            // Carl adds a row from his own private document, as the app lets a
            // review editor do; bob cannot read that document.
            const added = await carl.db
                .from("tabular_review_rows")
                .insert({ review_id: review, label: "carl's file", row_type: "document", document_id: docCarl, sort_index: 3 })
                .select("id")
                .single();
            expect(added.error).toBeNull();
            rowCarl = (added.data as { id: string }).id;
            const source = await carl.db
                .from("tabular_review_row_sources")
                .insert({ row_id: rowCarl, document_id: docCarl, sort_index: 0 });
            expect(source.error).toBeNull();
        }, 60_000);

        it("lets an editor queue a row whose sources they can all read (control)", async () => {
            const r = await extract(bob, rowP);
            expect(r.error).toBeNull();
            expect(jobRow(jobOf(r).job_id)).toMatchObject({
                kind: "extraction.extract",
                requested_by: bob.id,
                payload: { userId: bob.id, reviewId: review, rowId: rowP },
            });
            // Bob can read the row he queued, and cannot read the others.
            const visible = await bob.db.from("tabular_review_rows").select("id").eq("review_id", review);
            expect((visible.data ?? []).map((r) => r.id).sort()).toEqual([rowP, rowY].sort());
        });

        it("refuses a folder row that mixes a readable and an unreadable document", async () => {
            const r = await extract(bob, rowMixed);
            expect(r.error?.code).toBe("42501");
            expect(r.error?.message).toBe("job not allowed: rowId");
            // The owner, who can read both, may queue it.
            expect((await extract(alice, rowMixed)).error).toBeNull();
        });

        it("refuses a row a co-editor added from their private document", async () => {
            const r = await extract(bob, rowCarl);
            expect(r.error?.code).toBe("42501");
            expect(r.error?.message).toBe("job not allowed: rowId");
            // The co-editor who owns that document may queue it.
            expect((await extract(carl, rowCarl)).error).toBeNull();
        });

        it("refuses a row once access to one of its sources is revoked", async () => {
            const before = await extract(bob, rowY, 1);
            expect(before.error).toBeNull();
            sql(`delete from public.project_access_grants where project_id = '${Y}' and email = '${bob.email}'`);
            const after = await extract(bob, rowY, 2);
            expect(after.error?.code).toBe("42501");
            expect(after.error?.message).toBe("job not allowed: rowId");
            expect(sql(`select count(*) from public.db_jobs where requested_by = '${bob.id}'
                          and kind = 'extraction.extract' and payload->>'rowId' = '${rowY}'`)).toBe("1");
        });

        it("queued nothing for bob on the hidden rows", () => {
            expect(sql(`select count(*) from public.db_jobs where requested_by = '${bob.id}'
                          and payload->>'rowId' in ('${rowMixed}', '${rowCarl}')`)).toBe("0");
        });
    });

    // -----------------------------------------------------------------------
    // 2. playbook.review with expectedVersion on a document the caller only views
    // -----------------------------------------------------------------------

    describe("playbook.review: a new version only for an editor", () => {
        let owner: RlsUser;
        let viewer: RlsUser; // viewer of the project
        let editor: RlsUser; // editor of the project
        const P = randomUUID();
        const doc = randomUUID();
        const version = randomUUID();
        const viewerBook = randomUUID();
        const editorBook = randomUUID();
        const viewerRun = randomUUID();
        const editorRun = randomUUID();
        let key: string;

        const runRow = (id: string, playbook: string, userId: string) => ({
            id, playbook_id: playbook, content_json: {}, user_id: userId, model: "m",
            document_id: doc, status: "running", review_mode: "strict",
            started_at: new Date().toISOString(),
        });
        const review = (user: RlsUser, runId: string, withVersion: boolean) =>
            enqueue(user.db, "playbook.review", {
                runId, userId: user.id, documentText: "text",
                ...(withVersion ? { expectedVersion: { id: version, storagePath: key } } : {}),
            }, { dedupe: `playbook.review:${runId}`, max: 3 });

        beforeAll(async () => {
            owner = await newUser("pb-owner");
            viewer = await newUser("pb-viewer");
            editor = await newUser("pb-editor");
            key = `documents/${owner.id}/${doc}/source.docx`;
            projects.push(P);
            playbooks.push(viewerBook, editorBook);
            sql(`
              insert into public.projects (id, user_id, name) values ('${P}', '${owner.id}', 'P');
              insert into public.project_access_grants (project_id, email, role) values
                ('${P}', '${viewer.email}', 'viewer'), ('${P}', '${editor.email}', 'editor');
              insert into public.documents (id, user_id, project_id, status) values
                ('${doc}', '${owner.id}', '${P}', 'ready');
              insert into public.document_versions (id, document_id, storage_path, file_type, filename, version_number, source) values
                ('${version}', '${doc}', '${key}', 'docx', 'c.docx', 1, 'upload');
              update public.documents set current_version_id = '${version}' where id = '${doc}';
              insert into public.playbooks (id, user_id, name, content_json) values
                ('${viewerBook}', '${viewer.id}', 'viewer book', '{}'),
                ('${editorBook}', '${editor.id}', 'editor book', '{}');
            `);
        }, 60_000);

        it("lets a viewer start a run on a document they can view (the run itself is allowed)", async () => {
            // Policy allows this, so the refusal below is the job validator's.
            const insert = await viewer.db.from("playbook_runs").insert(runRow(viewerRun, viewerBook, viewer.id));
            expect(insert.error).toBeNull();
            const ins = await editor.db.from("playbook_runs").insert(runRow(editorRun, editorBook, editor.id));
            expect(ins.error).toBeNull();
        });

        it("refuses a viewer's review that would write a new version", async () => {
            const r = await review(viewer, viewerRun, true);
            expect(r.error?.code).toBe("42501");
            expect(r.error?.message).toBe("job not allowed: document is not editable");
            expect(jobCount(viewer.id, "playbook.review")).toBe("0");
        });

        it("still lets the viewer queue a review that writes no version (control)", async () => {
            const r = await review(viewer, viewerRun, false);
            expect(r.error).toBeNull();
            expect(jobRow(jobOf(r).job_id)).toMatchObject({ requested_by: viewer.id, payload: { runId: viewerRun } });
            expect((jobRow(jobOf(r).job_id)!.payload as Record<string, unknown>).expectedVersion).toBeUndefined();
        });

        it("accepts an editor's review with expectedVersion (control)", async () => {
            const r = await review(editor, editorRun, true);
            expect(r.error).toBeNull();
            expect(jobRow(jobOf(r).job_id)).toMatchObject({
                requested_by: editor.id,
                payload: { runId: editorRun, expectedVersion: { id: version, storagePath: key } },
            });
        });
    });

    // -----------------------------------------------------------------------
    // 3. audit.chat_turn held to record_audit_event's limits
    // -----------------------------------------------------------------------

    describe("audit.chat_turn: the events record_audit_event would accept", () => {
        let ann: RlsUser;
        let victim: RlsUser;
        const ownDoc = randomUUID();
        const victimDoc = randomUUID();

        const turn = (base: Record<string, unknown> = {}, events?: unknown[]) => ({
            base: { userId: ann.id, surface: "chat", title: "t", model: "m", ...base },
            events: events ?? [{ type: "doc_created", document_id: ownDoc, filename: "mine.docx" }],
        });

        beforeAll(async () => {
            ann = await newUser("au-ann");
            victim = await newUser("au-victim");
            documents.push(ownDoc, victimDoc);
            sql(`insert into public.documents (id, user_id, status) values
                   ('${ownDoc}', '${ann.id}', 'ready'), ('${victimDoc}', '${victim.id}', 'ready')`);
        });

        it("accepts a well-formed turn naming the caller's own document (control)", async () => {
            const r = await enqueue(ann.db, "audit.chat_turn", turn({ flags: { web: true } }));
            expect(r.error).toBeNull();
            expect(jobRow(jobOf(r).job_id)).toMatchObject({
                kind: "audit.chat_turn",
                requested_by: ann.id,
                payload: { base: { userId: ann.id, surface: "chat" }, events: [{ document_id: ownDoc }] },
            });
        });

        it.each([
            ["an event naming a document the caller cannot read",
                () => turn({}, [{ type: "doc_created", document_id: victimDoc, filename: "Victim's merger agreement" }]),
                "42501", "job not allowed: events document_id"],
            ["a surface that is not a surface name",
                () => turn({ surface: "Not A Surface!!" }),
                "22023", "invalid job payload: base.surface is not a surface name"],
            ["flags over 16 KB",
                () => turn({ flags: { anything: "x".repeat(17_000) } }),
                "22023", "invalid job payload: base.flags is too large"],
            ["an event document_id that is not a uuid",
                () => turn({}, [{ type: "doc_created", document_id: "not-a-uuid" }]),
                "22023", "invalid job payload: events document_id must be a uuid"],
        ])("refuses %s", async (_name, payload, code, message) => {
            const before = jobCount(ann.id, "audit.chat_turn");
            const r = await enqueue(ann.db, "audit.chat_turn", payload());
            expect(r.error?.code).toBe(code);
            expect(r.error?.message).toBe(message);
            expect(jobCount(ann.id, "audit.chat_turn")).toBe(before);
        });
    });

    // -----------------------------------------------------------------------
    // 4. Step-up second factor in the functions behind step-up routes
    // -----------------------------------------------------------------------

    describe("step-up: a first-factor session of an enrolled account", () => {
        let stu: RlsUser; // owner of the team org, verified factor, mfa_on_login off
        const org = randomUUID();
        const orgChat = randomUUID();
        const archivedChat = randomUUID();
        const archive = randomUUID();
        const accountExport = () => ({
            payload: { userId: stu.id, userEmail: null, type: "account", orgId: null },
            opts: { dedupe: `export:${stu.id}:account:personal`, max: 3 },
        });

        // Each call as the routes make it; the PATCH is the member-data-policy write.
        const calls: [string, (db: StackClient) => PromiseLike<Rpc>][] = [
            ["save_org_api_key", (db) => db.rpc("save_org_api_key", {
                p_org_id: org, p_provider: "claude", p_encrypted_key: "NEW-KEY", p_iv: "iv2",
                p_auth_tag: "tag2", p_settings: null, p_saved_by: stu.id })],
            ["update_org_api_key_settings", (db) => db.rpc("update_org_api_key_settings", {
                p_org_id: org, p_provider: "claude", p_settings: { baseUrl: "https://example.test" } })],
            ["set_org_api_key_enabled", (db) => db.rpc("set_org_api_key_enabled", {
                p_org_id: org, p_provider: "claude", p_enabled: false })],
            ["delete_org_api_key", (db) => db.rpc("delete_org_api_key", { p_org_id: org, p_provider: "claude" })],
            ["replace_org_router_models", (db) => db.rpc("replace_org_router_models", {
                target_org_id: org, target_router: "openrouter", target_model_ids: ["m1", "m2"] })],
            ["PATCH organizations allow_member_exports", (db) =>
                db.from("organizations").update({ allow_member_exports: true }).eq("id", org).select("id") as unknown as PromiseLike<Rpc>],
            ["resolve_org_departure_archive (delete)", (db) => db.rpc("resolve_org_departure_archive", {
                p_org_id: org, p_archive_id: archive, p_actor_id: stu.id, p_successor_id: null, p_delete: true })],
            ["purge_org_chats", (db) => db.rpc("purge_org_chats", { p_org_id: org, p_actor_id: stu.id })],
            ["wipe_org_memories", (db) => db.rpc("wipe_org_memories", { p_org_id: org, p_actor_id: stu.id })],
            ["purge_org_playbooks", (db) => db.rpc("purge_org_playbooks", { p_org_id: org, p_user_id: stu.id })],
            ["delete_user_private_memories", (db) => db.rpc("delete_user_private_memories", { p_user_id: stu.id, p_org_id: null })],
            ["enqueue_job export.build (account)", (db) =>
                enqueue(db, "export.build", accountExport().payload, accountExport().opts)],
            ["soft_delete_organization", (db) => db.rpc("soft_delete_organization", { p_org_id: org, p_actor_id: stu.id })],
            ["restore_organization", (db) => db.rpc("restore_organization", { p_org_id: org, p_actor_id: stu.id })],
        ];

        const state = () => ({
            key: sql(`select encrypted_key || '|' || enabled || '|' || coalesce(settings::text, '-') from public.org_api_keys where org_id = '${org}'`),
            models: sql(`select count(*) from public.org_router_models where org_id = '${org}'`),
            org: sql(`select allow_member_exports || '|' || (deleted_at is null) from public.organizations where id = '${org}'`),
            chats: sql(`select count(*) from public.chats where org_id = '${org}'`),
            archive: sql(`select count(*) from public.org_departure_archives where id = '${archive}'`),
            exports: jobCount(stu.id, "export.build"),
        });

        beforeAll(async () => {
            stu = await newUser("mfa-stu");
            orgs.push(org);
            sql(`
              insert into public.organizations (id, name, kind, created_by) values ('${org}', 'Step-up firm', 'team', '${stu.id}');
              insert into public.org_members (org_id, user_id, role) values ('${org}', '${stu.id}', 'owner');
              insert into public.org_api_keys (org_id, provider, encrypted_key, iv, auth_tag, enabled)
                values ('${org}', 'claude', 'ORIGINAL', 'iv', 'tag', true);
              insert into public.chats (id, user_id, org_id, title) values
                ('${orgChat}', '${stu.id}', '${org}', 'org chat'),
                ('${archivedChat}', '${stu.id}', '${org}', 'archived chat');
              update public.chats set archived_at = now() where id = '${archivedChat}';
              insert into public.org_departure_archives (id, org_id, kind, item_id, former_user_id, title)
                values ('${archive}', '${org}', 'chat', '${archivedChat}', null, 'archived chat');
              insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
                values ('${randomUUID()}', '${stu.id}', 'step-up', 'totp', 'verified', now(), now(), 'JBSWY3DPEHPK3PXP');
            `);
            expect(sql(`select mfa_on_login from public.user_profiles where user_id = '${stu.id}'`)).toBe("f");
            expect(JSON.parse(Buffer.from(stu.token.split(".")[1], "base64url").toString()).aal).toBe("aal1");
        }, 60_000);

        it("still serves an ordinary read at aal1 (control)", async () => {
            const read = await stu.db.from("organizations").select("id").eq("id", org);
            expect(read.error).toBeNull();
            expect(read.data).toEqual([{ id: org }]);
        });

        it("refuses every step-up call at aal1 with mfa_verification_required, changing nothing", async () => {
            const before = state();
            const outcomes: Record<string, string | null> = {};
            for (const [name, call] of calls) {
                const r = await call(stu.db);
                outcomes[name] = r.error ? `${r.error.code}:${r.error.message}` : null;
            }
            expect(outcomes).toEqual(
                Object.fromEntries(calls.map(([name]) => [name, "42501:mfa_verification_required"])),
            );
            expect(state()).toEqual(before);
            expect(before).toMatchObject({ key: "ORIGINAL|true|-", models: "0", org: "false|true", chats: "2", archive: "1", exports: "0" });
        });

        it("lets the same calls through for the same account once the second factor is used (control)", async () => {
            const upgraded = asAal2(stu.token);
            // Without the stack's signing key, the account without a factor is
            // the control: the check only binds enrolled accounts.
            if (!upgraded) sql(`delete from auth.mfa_factors where user_id = '${stu.id}'`);
            const db = upgraded ? gatedClient(upgraded) : stu.db;
            const outcomes: Record<string, string | null> = {};
            for (const [name, call] of calls) {
                const r = await call(db);
                outcomes[name] = r.error ? `${r.error.code}:${r.error.message}` : null;
            }
            expect(outcomes).toEqual(Object.fromEntries(calls.map(([name]) => [name, null])));
            expect(state()).toMatchObject({
                key: "", // saved, edited, disabled, then deleted
                models: "2",
                org: "true|true", // soft-deleted, then restored
                chats: "0", // archived chat deleted, then the rest purged
                archive: "0",
                exports: "1",
            });
        });

        it("lets an account without a factor through at aal1 (control)", async () => {
            sql(`delete from auth.mfa_factors where user_id = '${stu.id}'`);
            const r = await calls[0][1](stu.db);
            expect(r.error).toBeNull();
            expect(state().key).toBe("NEW-KEY|true|-");
        });
    });

    // -----------------------------------------------------------------------
    // 5. Organization audit events
    // -----------------------------------------------------------------------

    describe("record_audit_event: organization administration and invitations", () => {
        let owner: RlsUser;
        let member: RlsUser;
        let invitee: RlsUser; // pending invitation, then declines
        let joiner: RlsUser; // pending invitation, then accepts
        const org = randomUUID();
        const memberChat = randomUUID();
        let invitation: string;
        let joinerInvitation: string;

        const record = (user: RlsUser, action: string, extra: Record<string, unknown> = {}) =>
            user.db.rpc("record_audit_event", {
                p_user_id: user.id, p_user_email: user.email, p_action: action, p_org_id: org, ...extra,
            }) as unknown as Promise<Rpc>;
        // The invitation events, as lib/orgs.ts records them: the org id in detail.
        const recordInvite = (user: RlsUser, action: string, invitationId: string) =>
            user.db.rpc("record_audit_event", {
                p_user_id: user.id, p_user_email: user.email, p_action: action, p_title: user.email,
                p_detail: { org_id: org, invitation_id: invitationId },
            }) as unknown as Promise<Rpc>;
        const recorded = (userId: string, action: string) =>
            sql(`select count(*) from public.audit_events where user_id = '${userId}' and action = '${action}'
                   and (org_id = '${org}' or detail->>'org_id' = '${org}')`);

        const ADMIN_ACTIONS = [
            "org.api_key.saved",
            "org.member.role_changed",
            "org.member.removed",
            "org.invite.created",
            "org.router_models.updated",
            "org.data.deleted",
        ];

        beforeAll(async () => {
            owner = await newUser("au-owner");
            member = await newUser("au-member");
            invitee = await newUser("au-invitee");
            joiner = await newUser("au-joiner");
            orgs.push(org);
            sql(`
              insert into public.organizations (id, name, kind, created_by) values ('${org}', 'Audit firm', 'team', '${owner.id}');
              insert into public.org_members (org_id, user_id, role) values
                ('${org}', '${owner.id}', 'owner'), ('${org}', '${member.id}', 'member');
              insert into public.chats (id, user_id, org_id, title) values ('${memberChat}', '${member.id}', '${org}', 'member chat');
            `);
            invitation = sql(`insert into public.org_invitations (org_id, email, role, invited_by)
                                values ('${org}', '${invitee.email}', 'member', '${owner.id}') returning id`).split("\n")[0];
            joinerInvitation = sql(`insert into public.org_invitations (org_id, email, role, invited_by)
                                      values ('${org}', '${joiner.email}', 'member', '${owner.id}') returning id`).split("\n")[0];
        }, 60_000);

        it.each(ADMIN_ACTIONS)("refuses %s from a plain member", async (action) => {
            const r = await record(member, action, { p_title: "forged" });
            expect(r.error?.code).toBe("42501");
            expect(r.error?.message).toBe("This event is recorded by an organization admin");
            expect(recorded(member.id, action)).toBe("0");
        });

        it("refuses org.data.deleted from a member when the org id is only in detail, as the app sends it", async () => {
            const r = await member.db.rpc("record_audit_event", {
                p_user_id: member.id, p_user_email: member.email, p_action: "org.data.deleted",
                p_detail: { org_id: org, kind: "chats" },
            }) as unknown as Rpc;
            expect(r.error?.code).toBe("42501");
            expect(r.error?.message).toBe("This event is recorded by an organization admin");
        });

        it.each(ADMIN_ACTIONS)("records %s from the owner (control)", async (action) => {
            const r = await record(owner, action);
            expect(r.error).toBeNull();
            expect(recorded(owner.id, action)).toBe("1");
        });

        it("still records an ordinary member event about the organization (control)", async () => {
            const r = await record(member, "chat.message", { p_chat_id: memberChat, p_surface: "chat" });
            expect(r.error).toBeNull();
            expect(recorded(member.id, "chat.message")).toBe("1");
        });

        it("lets a pending invitee record only the answer to their invitation", async () => {
            for (const action of ["org.logo.updated", "org.member.left", "chat.message"]) {
                const r = await record(invitee, action);
                expect(r.error?.code, action).toBe("42501");
                expect(r.error?.message, action).toBe("Not a member of this organization");
            }
            const admin = await record(invitee, "org.api_key.saved");
            expect(admin.error?.code).toBe("42501");
            expect(admin.error?.message).toBe("This event is recorded by an organization admin");

            // Declining, the way the app does it: answer, then record.
            const answer = await invitee.db.rpc("answer_org_invitation", {
                p_invitation_id: invitation, p_user_id: invitee.id, p_user_email: invitee.email, p_accept: false,
            });
            expect(answer.error).toBeNull();
            expect((answer.data as { outcome: string }[])[0].outcome).toBe("declined");
            const declined = await recordInvite(invitee, "org.invite.declined", invitation);
            expect(declined.error).toBeNull();
            expect(recorded(invitee.id, "org.invite.declined")).toBe("1");

            // Having answered, still nothing else.
            const logo = await record(invitee, "org.logo.updated");
            expect(logo.error?.message).toBe("Not a member of this organization");
        });

        it("refuses the answer events once the answer is long past", async () => {
            sql(`update public.org_invitations set declined_at = now() - interval '1 hour' where id = '${invitation}'`);
            const r = await recordInvite(invitee, "org.invite.declined", invitation);
            expect(r.error?.code).toBe("42501");
            expect(r.error?.message).toBe("Not a member of this organization");
            const accepted = await recordInvite(invitee, "org.invite.accepted", invitation);
            expect(accepted.error?.message).toBe("Not a member of this organization");
            expect(recorded(invitee.id, "org.invite.declined")).toBe("1");
        });

        it("records org.invite.accepted for someone who just accepted (control)", async () => {
            const answer = await joiner.db.rpc("answer_org_invitation", {
                p_invitation_id: joinerInvitation, p_user_id: joiner.id, p_user_email: joiner.email, p_accept: true,
            });
            expect(answer.error).toBeNull();
            expect((answer.data as { outcome: string }[])[0].outcome).toBe("accepted");
            const r = await recordInvite(joiner, "org.invite.accepted", joinerInvitation);
            expect(r.error).toBeNull();
            expect(recorded(joiner.id, "org.invite.accepted")).toBe("1");
        });
    });

    // -----------------------------------------------------------------------
    // 6. Schema authz and the anonymous role
    // -----------------------------------------------------------------------

    it("gives anon no usage on schema authz, while authenticated keeps it (control)", () => {
        expect(sql(`select has_schema_privilege('anon', 'authz', 'usage')`)).toBe("f");
        expect(sql(`select has_schema_privilege('authenticated', 'authz', 'usage')`)).toBe("t");
    });
});
