import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The storage adapter is chosen when lib/storage loads, so the driver is set
// before any import: documents and export artifacts go to a scratch folder.
const previousStorage = vi.hoisted(() => {
    const previous = [process.env.STORAGE_DRIVER, process.env.STORAGE_FS_ROOT];
    process.env.STORAGE_DRIVER = "fs";
    process.env.STORAGE_FS_ROOT = `${process.env.TMPDIR ?? "/tmp"}/export-scope-${process.pid}-${Date.now()}`;
    return previous;
});
import type { Db } from "../../lib/supabase";
import {
    buildUserAccountExport,
    buildUserChatsExport,
    buildUserLibraryExport,
    buildUserPlaybooksExport,
    buildUserProjectsExport,
    buildUserSkillsExport,
    buildUserTabularReviewsExport,
} from "../../application/exports/buildJsonExport";
import { buildExport } from "../../application/exports/buildExport";
import {
    getUserExportStatus,
    loadUserExportArtifact,
    startUserExport,
} from "../../application/exports/requestExport";
import { buildMemoryArchive } from "../../lib/memory/archive";
import { downloadFile, uploadFile } from "../../lib/storage";

// Can any Settings export carry data that is not the exporter's? Alice
// exports every type, in Personal and in the firm, while Bob (a colleague in
// the firm) and Carol (another organization) keep private work of every
// kind, and Bob has shared one project and one skill with Alice and revoked
// a third share. Each export is searched for Bob's private markers and ids,
// Carol's, and every secret value. Every query runs on the secret key, as the
// export worker's do. Runs against a real stack; see scripts/test-stack.sh.
const url = process.env.SUPABASE_TEST_URL;
const serviceKey = process.env.SUPABASE_TEST_SERVICE_ROLE_KEY;
const dbUrl = process.env.SUPABASE_TEST_DB_URL;
const maybeDescribe = url && serviceKey && dbUrl ? describe : describe.skip;

/** Run SQL as the database owner, for what the secret key may not write. */
function sql(statement: string) {
    execFileSync("psql", [dbUrl!, "-XAtq", "--set", "ON_ERROR_STOP=1", "-c", statement], {
        stdio: ["ignore", "pipe", "pipe"],
    });
}

type RlsUser = { id: string; email: string };

const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

const content = { name: "Rules", rules: [], topics: [] };
const SECRET = "SECRETVALUE";

maybeDescribe("exports carry only the exporter's data", () => {
    let stack: { admin: SupabaseClient };
    let alice: RlsUser;
    let bob: RlsUser;
    let carol: RlsUser;
    const firm = randomUUID(); // alice + bob
    const other = randomUUID(); // carol only; alice left it

    /** Text and ids that must never leave in Alice's exports. */
    const forbidden = new Set<string>();
    /** Bob's ids/markers Alice may see because Bob shares the item now. */
    const sharedNow = new Set<string>();
    const id = () => randomUUID();
    const mark = (owner: string, kind: string) => {
        const value = `LEAK-${owner}-${kind}-${randomUUID().slice(0, 6)}`;
        forbidden.add(value);
        return value;
    };
    const forbid = (...ids: string[]) => ids.forEach((value) => forbidden.add(value));

    const admin = () => stack.admin as unknown as Db;
    async function seed(table: string, rows: Record<string, unknown>[]) {
        // One at a time: a bulk insert sends null for a key another row
        // names and this one leaves to its default.
        for (const row of rows) {
            const { error } = await stack.admin.from(table).insert(row);
            if (error) throw new Error(`${table}: ${error.message}`);
        }
    }

    // Ids the cases below refer to.
    const ids = {
        aliceProject: id(),
        aliceOrgProject: id(),
        aliceDoc: id(),
        aliceDocVersion: id(),
        bobDocInAliceProject: id(),
        bobPrivateProject: id(),
        bobPrivateDoc: id(),
        bobSharedProject: id(),
        bobDocInSharedProject: id(),
        bobRevokedProject: id(),
        aliceChatInRevoked: id(),
        aliceReviewInRevoked: id(),
        bobOrgPrivateProject: id(),
        bobOrgPrivateDoc: id(),
        bobSkill: id(),
        bobSharedSkill: id(),
        bobPlaybook: id(),
        bobRevokedPlaybook: id(),
        aliceRunOnRevoked: id(),
        aliceReview: id(),
        carolDoc: id(),
        aliceFormerOrgChat: id(),
        aliceFormerOrgProject: id(),
    };

    async function seedPrivateWork(
        owner: RlsUser,
        label: string,
        orgId: string | null,
    ) {
        const p = id(), d = id(), v = id(), chat = id(), msg = id(), review = id(),
            row = id(), cell = id(), rchat = id(), book = id(), run = id(), src = id(),
            skill = id(), asset = id(), folder = id(), lib = id(), libv = id(),
            conn = id(), wdoc = id(), wchat = id(), sub = id();
        forbid(p, d, v, chat, msg, review, row, cell, rchat, book, run, src, skill,
            asset, folder, lib, libv, conn, wdoc, wchat, sub);
        await seed("projects", [{ id: p, user_id: owner.id, org_id: orgId, name: mark(label, "project"), visibility: "private" }]);
        await seed("documents", [
            { id: d, user_id: owner.id, org_id: orgId, project_id: p, status: "ready" },
            { id: asset, user_id: owner.id, org_id: orgId, status: "ready" },
            { id: lib, user_id: owner.id, org_id: orgId, status: "ready", library_kind: "file" },
        ]);
        await seed("skills", [{ id: skill, user_id: owner.id, org_id: orgId, title: mark(label, "skill"), type: "assistant", prompt_md: mark(label, "skillprompt"), visibility: "private" }]);
        sql(`update public.documents set skill_id = '${skill}', library_kind = 'skill_asset' where id = '${asset}'`);
        await seed("document_versions", [
            { id: v, document_id: d, filename: mark(label, "docname"), storage_path: `documents/${d}/v1`, version_number: 1, source: "upload" },
            { id: libv, document_id: lib, filename: mark(label, "libname"), storage_path: `documents/${lib}/v1`, version_number: 1, source: "upload" },
        ]);
        sql(`update public.documents set current_version_id = '${v}' where id = '${d}'`);
        // Bytes a documents ZIP would carry if it let this document through.
        await uploadFile(`documents/${d}/v1`, bytes(mark(label, "docbytes")), "text/plain");
        await seed("document_edits", [{ document_id: d, version_id: v, change_id: "c1", deleted_text: mark(label, "editdel"), inserted_text: mark(label, "editins") }]);
        await seed("library_folders", [{ id: folder, user_id: owner.id, org_id: orgId, name: mark(label, "libfolder") }]);
        await seed("chats", [{ id: chat, user_id: owner.id, org_id: orgId, title: mark(label, "chat") }]);
        await seed("chat_messages", [{ id: msg, chat_id: chat, role: "user", content: mark(label, "chatmsg") }]);
        await seed("chat_subagent_runs", [{ id: sub, chat_id: chat, message_id: msg, delegation_id: "d1", user_id: owner.id, status: "completed", transcript: { text: mark(label, "subagent") } }]);
        await seed("tabular_reviews", [{ id: review, user_id: owner.id, org_id: orgId, title: mark(label, "review") }]);
        await seed("tabular_review_rows", [{ id: row, review_id: review, label: mark(label, "rowlabel"), row_type: "document", document_id: d }]);
        await seed("tabular_review_row_sources", [{ row_id: row, document_id: d }]);
        await seed("tabular_cells", [{ id: cell, review_id: review, row_id: row, document_id: d, column_index: 0, content: mark(label, "cell") }]);
        await seed("tabular_review_chats", [{ id: rchat, review_id: review, user_id: owner.id, title: mark(label, "reviewchat") }]);
        await seed("tabular_review_chat_messages", [{ chat_id: rchat, role: "user", author_user_id: owner.id, content: mark(label, "reviewchatmsg") }]);
        await seed("playbooks", [{ id: book, user_id: owner.id, org_id: orgId, visibility: "private", name: mark(label, "playbook"), description: "", content_json: { ...content, name: mark(label, "pbcontent") } }]);
        await seed("playbook_sources", [{ id: src, playbook_id: book, filename: mark(label, "pbsource"), file_type: "pdf", size_bytes: 1, storage_key: `playbooks/${book}/s` }]);
        await seed("playbook_runs", [{ id: run, playbook_id: book, user_id: owner.id, content_json: content, model: "m", review_mode: "strict", status: "completed", started_at: new Date().toISOString(), summary: mark(label, "pbrun") }]);
        await seed("user_mcp_connectors", [{ id: conn, user_id: owner.id, org_id: orgId, name: mark(label, "connector"), server_url: `https://${label}.example/mcp`, encrypted_auth_config: SECRET, auth_config_iv: SECRET, auth_config_tag: SECRET }]);
        await seed("word_documents", [{ id: wdoc, user_id: owner.id, client_document_id: id() }]);
        await seed("word_chats", [{ id: wchat, word_document_id: wdoc, user_id: owner.id, org_id: orgId, title: mark(label, "wordchat") }]);
        await seed("audit_events", [{ user_id: owner.id, user_email: owner.email, action: "chat.create", title: mark(label, "audit"), ...(orgId ? { org_id: orgId } : {}) }]);
        // Only the database owner writes usage rows; the secret key may only read them.
        const literal = (value: string | null) => (value === null ? "null" : `'${value.replaceAll("'", "''")}'`);
        sql(
            `insert into public.api_key_usage_daily (user_id, org_id, day, model, provider, key_source, surface) values (${literal(owner.id)}, ${literal(orgId)}, '2026-12-01', ${literal(mark(label, "usage"))}, 'p', 'env', 'chat')`,
        );
        if (!orgId) {
            await seed("user_api_keys", [{ user_id: owner.id, provider: "openai", encrypted_key: SECRET, iv: SECRET, auth_tag: SECRET }]);
            await seed("user_courtlistener_connections", [{ user_id: owner.id, encrypted_key: SECRET, iv: SECRET, auth_tag: SECRET }]);
        }
        // Memory: the user's file for this workspace and the project's.
        const userMemory = mark(label, "usermemory");
        const projectMemory = mark(label, "projectmemory");
        sql(`insert into public.memory_files (scope, user_id, org_id, content)
             values ('user', '${owner.id}', ${orgId ? `'${orgId}'` : "null"}, '${userMemory}')
             on conflict do nothing`);
        sql(`update public.memory_files set content = '${userMemory}' where scope = 'user' and user_id = '${owner.id}' and org_id ${orgId ? `= '${orgId}'` : "is null"}`);
        sql(`insert into public.memory_files (scope, project_id, content) values ('project', '${p}', '${projectMemory}') on conflict do nothing`);
        sql(`update public.memory_files set content = '${projectMemory}' where scope = 'project' and project_id = '${p}'`);
        return { project: p, document: d, skill, chat };
    }

    beforeAll(async () => {
        stack = {
            admin: createClient(url!, serviceKey!, {
                auth: { persistSession: false, autoRefreshToken: false },
            }),
        };
        [alice, bob, carol] = await Promise.all(
            ["alice", "bob", "carol"].map(async (label) => {
                const email = `export-scope-${label}-${randomUUID()}@test.local`;
                const created = await stack.admin.auth.admin.createUser({ email, email_confirm: true });
                if (created.error || !created.data.user) throw created.error ?? new Error(`No ${label}`);
                return { id: created.data.user.id, email };
            }),
        );
        // Bob's id is a column of rows Alice may see (a colleague's upload into
        // her project, a share he made her), so his items are tracked by their own ids.
        forbid(carol.id, bob.email, carol.email);
        await seed("organizations", [
            { id: firm, name: "Firm", created_by: bob.id, kind: "team", allow_member_exports: true },
            { id: other, name: mark("carol", "orgname"), created_by: carol.id, kind: "team", allow_member_exports: true },
        ]);
        await seed("org_members", [
            { org_id: firm, user_id: bob.id, role: "owner" },
            { org_id: firm, user_id: alice.id, role: "member" },
            { org_id: other, user_id: carol.id, role: "owner" },
        ]);
        forbid(other);

        // Bob's and Carol's private work of every kind.
        const bobPersonal = await seedPrivateWork(bob, "bob", null);
        const bobFirm = await seedPrivateWork(bob, "bobfirm", firm);
        const carolWork = await seedPrivateWork(carol, "carol", other);
        ids.bobPrivateDoc = bobPersonal.document;
        ids.bobOrgPrivateDoc = bobFirm.document;
        ids.carolDoc = carolWork.document;

        // Alice's own work.
        await seed("projects", [
            { id: ids.aliceProject, user_id: alice.id, name: "alice project", visibility: "private" },
            { id: ids.aliceOrgProject, user_id: alice.id, org_id: firm, name: "alice firm project", visibility: "private" },
        ]);
        await seed("project_access_grants", [{ project_id: ids.aliceProject, email: bob.email, role: "editor" }]);
        await seed("documents", [
            { id: ids.aliceDoc, user_id: alice.id, project_id: ids.aliceProject, status: "ready" },
            // Bob uploaded this into Alice's project; she owns the project.
            { id: ids.bobDocInAliceProject, user_id: bob.id, project_id: ids.aliceProject, status: "ready" },
        ]);
        await seed("document_versions", [{ id: ids.aliceDocVersion, document_id: ids.aliceDoc, filename: "alice.docx", storage_path: `documents/${ids.aliceDoc}/v1`, version_number: 1, source: "upload" }]);
        sql(`update public.documents set current_version_id = '${ids.aliceDocVersion}' where id = '${ids.aliceDoc}'`);
        await uploadFile(`documents/${ids.aliceDoc}/v1`, bytes("alice bytes"), "text/plain");

        // Alice's review: one row from her document, one from Bob's private one.
        const okRow = id(), leakRow = id();
        forbid(leakRow);
        await seed("tabular_reviews", [{ id: ids.aliceReview, user_id: alice.id, title: "alice review" }]);
        await seed("tabular_review_rows", [
            { id: okRow, review_id: ids.aliceReview, label: "alice row", row_type: "document", document_id: ids.aliceDoc },
            { id: leakRow, review_id: ids.aliceReview, label: mark("bob", "rowInAliceReview"), row_type: "document", document_id: ids.bobPrivateDoc },
        ]);
        await seed("tabular_review_row_sources", [
            { row_id: okRow, document_id: ids.aliceDoc },
            { row_id: leakRow, document_id: ids.bobPrivateDoc },
        ]);
        await seed("tabular_cells", [
            { review_id: ids.aliceReview, row_id: okRow, document_id: ids.aliceDoc, column_index: 0, content: "alice cell" },
            { review_id: ids.aliceReview, row_id: leakRow, document_id: ids.bobPrivateDoc, column_index: 0, content: mark("bob", "cellInAliceReview") },
        ]);

        // Bob shares a project and a skill with Alice now...
        await seed("projects", [{ id: ids.bobSharedProject, user_id: bob.id, name: "bob shared project", visibility: "private" }]);
        sharedNow.add(ids.bobSharedProject);
        await seed("project_access_grants", [{ project_id: ids.bobSharedProject, email: alice.email, role: "viewer" }]);
        await seed("documents", [{ id: ids.bobDocInSharedProject, user_id: bob.id, project_id: ids.bobSharedProject, status: "ready" }]);
        await seed("skills", [{ id: ids.bobSharedSkill, user_id: bob.id, title: "bob shared skill", type: "assistant", visibility: "private" }]);
        sharedNow.add(ids.bobSharedSkill);
        await seed("skill_shares", [{ skill_id: ids.bobSharedSkill, shared_by_user_id: bob.id, shared_with_email: alice.email, role: "viewer" }]);
        // ...and revoked a project share Alice had worked in, and a playbook.
        await seed("projects", [{ id: ids.bobRevokedProject, user_id: bob.id, name: mark("bob", "revokedproject"), visibility: "private" }]);
        forbid(ids.bobRevokedProject, ids.aliceChatInRevoked, ids.aliceReviewInRevoked, ids.bobRevokedPlaybook, ids.aliceRunOnRevoked);
        await seed("chats", [{ id: ids.aliceChatInRevoked, user_id: alice.id, project_id: ids.bobRevokedProject, title: mark("bob", "chatInRevoked") }]);
        await seed("chat_messages", [{ chat_id: ids.aliceChatInRevoked, role: "assistant", content: mark("bob", "answerInRevoked") }]);
        await seed("tabular_reviews", [{ id: ids.aliceReviewInRevoked, user_id: alice.id, project_id: ids.bobRevokedProject, title: mark("bob", "reviewInRevoked") }]);
        await seed("playbooks", [{ id: ids.bobRevokedPlaybook, user_id: bob.id, visibility: "private", name: mark("bob", "revokedbook"), description: "", content_json: content }]);
        await seed("playbook_runs", [{ id: ids.aliceRunOnRevoked, playbook_id: ids.bobRevokedPlaybook, user_id: alice.id, content_json: { ...content, name: mark("bob", "runRules") }, model: "m", review_mode: "strict", status: "completed", started_at: new Date().toISOString() }]);
        // (No grant rows remain: that is what revoking leaves.)

        // Alice's work in an organization she has since left.
        await seed("projects", [{ id: ids.aliceFormerOrgProject, user_id: alice.id, org_id: other, name: mark("carol", "aliceFormerProject"), visibility: "private" }]);
        await seed("chats", [{ id: ids.aliceFormerOrgChat, user_id: alice.id, org_id: other, title: mark("carol", "aliceFormerChat") }]);
        forbid(ids.aliceFormerOrgProject, ids.aliceFormerOrgChat);

        // Alice's own secrets.
        await seed("user_api_keys", [{ user_id: alice.id, provider: "openai", encrypted_key: SECRET, iv: SECRET, auth_tag: SECRET }]);
        await seed("user_mcp_connectors", [{ user_id: alice.id, name: "alice connector", server_url: "https://alice.example/mcp", encrypted_auth_config: SECRET, auth_config_iv: SECRET, auth_config_tag: SECRET }]);
    }, 180_000);

    afterAll(async () => {
        [process.env.STORAGE_DRIVER, process.env.STORAGE_FS_ROOT] = previousStorage;
        if (alice) sql(`delete from public.db_jobs where payload->>'userId' in ('${alice.id}', '${bob.id}', '${carol.id}')`);
        await stack?.admin.from("organizations").delete().in("id", [firm, other]);
        for (const user of [alice, bob, carol]) if (user) await stack.admin.auth.admin.deleteUser(user.id);
    });

    /** Forbidden values found in `text`, minus what is shared with Alice now. */
    function leaks(text: string): string[] {
        return [...forbidden].filter((value) => text.includes(value) && !sharedNow.has(value)).sort();
    }

    const BUILDERS = {
        account: buildUserAccountExport,
        chats: buildUserChatsExport,
        "tabular-reviews": buildUserTabularReviewsExport,
        projects: buildUserProjectsExport,
        library: buildUserLibraryExport,
        playbooks: buildUserPlaybooksExport,
        skills: buildUserSkillsExport,
    } as const;

    describe("every export", () => {
        describe.each([["Personal", null], ["the firm", "firm"]] as const)("in %s", (_label, workspace) => {
            const orgId = () => (workspace ? firm : null);

            it.each(Object.keys(BUILDERS) as (keyof typeof BUILDERS)[])("the %s export", async (type) => {
                const data = await BUILDERS[type](admin(), alice.id, alice.email, orgId());
                const text = JSON.stringify(data);
                // Bob's email appears only as the grantee Alice herself named.
                const bobEmailAllowed = type === "account" || type === "projects";
                const found = leaks(text).filter((value) => !(bobEmailAllowed && value === bob.email));
                expect(found).toEqual([]);
                expect(text).not.toContain(SECRET);
                if (bobEmailAllowed && text.includes(bob.email)) {
                    const grants = (data as { project_access_grants?: { email: string; project_id: string }[] }).project_access_grants ?? [];
                    const occurrences = text.split(bob.email).length - 1;
                    expect(occurrences).toBe(grants.filter((grant) => grant.email === bob.email && grant.project_id === ids.aliceProject).length);
                }
            });

            it("the Export all archive, every part and every file in it", async () => {
                const built = await buildExport(admin(), {
                    id: randomUUID(),
                    payload: { userId: alice.id, userEmail: alice.email, type: "everything-zip", orgId: orgId() },
                });
                const parts = built.parts as { storage_path: string }[];
                expect(parts.length).toBeGreaterThan(0);
                const JSZip = (await import("jszip")).default;
                const texts: string[] = [];
                for (const part of parts) {
                    const zip = await JSZip.loadAsync(Buffer.from((await downloadFile(part.storage_path))!));
                    for (const name of Object.keys(zip.files)) {
                        texts.push(name, await zip.files[name].async("string"));
                    }
                }
                const text = texts.join("\n");
                expect(text).toContain("manifest");
                if (!workspace) {
                    // Her own document's bytes are in the archive, as a file.
                    expect(text).toContain("alice bytes");
                    expect(text).toContain(ids.aliceReview);
                }
                // Bob's email appears only as the grantee Alice named on her project.
                expect(leaks(text).filter((value) => value !== bob.email)).toEqual([]);
                expect(text).not.toContain(SECRET);
            });

            it("the memory archive", async () => {
                const JSZip = (await import("jszip")).default;
                const zip = await JSZip.loadAsync(await buildMemoryArchive(admin(), alice.id, alice.email, orgId()));
                const names = Object.keys(zip.files);
                const bodies = await Promise.all(names.map((name) => zip.files[name].async("string")));
                expect(leaks([...names, ...bodies].join("\n"))).toEqual([]);
            });
        });

        it("control: the search finds Bob's markers in Bob's own export, and Alice's export has her work", async () => {
            const bobs = JSON.stringify(await buildUserAccountExport(admin(), bob.id, bob.email, null));
            expect(leaks(bobs).length).toBeGreaterThan(20);
            const own = await buildUserAccountExport(admin(), alice.id, alice.email, null);
            const text = JSON.stringify(own);
            expect(text).toContain(ids.aliceDoc);
            expect(text).toContain(ids.aliceReview);
            expect(text).toContain("alice cell");
            expect(text).toContain("alice connector");
            // Shared with her now: listed as metadata, its documents not.
            expect(JSON.stringify(own.shared_access.projects)).toContain(ids.bobSharedProject);
            expect(text).not.toContain(ids.bobDocInSharedProject);
            // By design: a colleague's upload into a project Alice owns is
            // hers to read, so it leaves with her projects.
            expect(text).toContain(ids.bobDocInAliceProject);
        });

        it("refuses an organization Alice is not in", async () => {
            const payload = { userId: alice.id, userEmail: alice.email, type: "account", orgId: other };
            await expect(buildExport(admin(), { id: randomUUID(), payload })).rejects.toThrow(/not allowed/);
        });

        it.each([
            ["Bob's private document", () => ids.bobPrivateDoc],
            ["Bob's private document in the firm", () => ids.bobOrgPrivateDoc],
            ["Carol's document", () => ids.carolDoc],
            ["a document in the project Bob stopped sharing", () => ids.bobDocInSharedProject],
        ])("a documents zip leaves out %s", async (label, docId) => {
            if (label.startsWith("a document in the project Bob stopped")) {
                // Readable while shared; checked again after revoking.
                sql(`delete from public.project_access_grants where project_id = '${ids.bobSharedProject}' and email = '${alice.email}'`);
            }
            try {
                const payload = { userId: alice.id, userEmail: alice.email, type: "documents-zip", document_ids: [ids.aliceDoc, docId()] };
                // The build skips what Alice cannot read now and zips the rest.
                const built = await buildExport(admin(), { id: randomUUID(), payload });
                const JSZip = (await import("jszip")).default;
                const raw = await downloadFile(built.storage_path as string);
                const zip = await JSZip.loadAsync(Buffer.from(raw!));
                const names = Object.keys(zip.files);
                expect(names).toEqual(["alice.docx"]);
                expect(await zip.files[names[0]].async("string")).toBe("alice bytes");
            } finally {
                if (label.startsWith("a document in the project Bob stopped"))
                    await seed("project_access_grants", [{ project_id: ids.bobSharedProject, email: alice.email, role: "viewer" }]);
            }
        });

        it("Alice cannot read Bob's export by id", async () => {
            const queued = await startUserExport(admin(), {
                userId: bob.id,
                type: "account",
                payload: { userId: bob.id, userEmail: bob.email, type: "account" },
            });
            expect(queued.ok).toBe(true);
            if (!queued.ok) return;
            sql(`update public.db_jobs set status = 'done', finished_at = now(),
                 result = '{"storage_path":"exports/${bob.id}/x.json","filename":"x.json"}'::jsonb
                 where id = '${queued.exportId}'`);
            const db = admin();
            expect(await getUserExportStatus(db, queued.exportId, alice.id)).toEqual({ ok: false, kind: "not_found" });
            expect(await loadUserExportArtifact(db, queued.exportId, alice.id)).toEqual({ ok: false, kind: "not_found" });
            sql(`delete from public.db_jobs where id = '${queued.exportId}'`);
        });
    });
});
