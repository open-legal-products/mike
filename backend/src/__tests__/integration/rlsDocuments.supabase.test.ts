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

// Documents, the library and uploads as the signed-in user (migration
// 20261229_16_rls_documents.sql).
//
// Every case acts through `user.db`, the client the backend uses in
// DB_ACCESS_MODE=user, and reads the outcome back with the secret key. The
// cast: a personal project shared by email at each role, an organization
// with an owner, an admin allowed to open private content, two members, a
// published skill, a member's standalone document the admin opened on the
// record, an archived project, a deleted organization, a revoked grant, a
// stranger, and an account whose address matches a grant but is not
// confirmed.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

type Row = Record<string, unknown>;

const hex32 = () => randomUUID().replace(/-/g, "");

maybeDescribe("documents, library and uploads under row-level security", () => {
    let stack: RlsStack;
    const u: Record<string, RlsUser> = {};
    const p: Record<string, string> = {};
    const d: Record<string, string> = {};
    const v: Record<string, string> = {};
    const lf: Record<string, string> = {};
    let orgId = "";
    let deadOrgId = "";
    let skillId = "";
    let editId = "";

    const admin = () => stack.admin;
    const must = async <T>(
        query: PromiseLike<{ data: T; error: { message?: string } | null }>,
    ): Promise<T> => {
        const { data, error } = await query;
        if (error) throw new Error(error.message ?? JSON.stringify(error));
        return data;
    };
    const adminRow = async (table: string, id: string, key = "id") =>
        (await must(admin().from(table).select("*").eq(key, id).maybeSingle())) as Row | null;
    const visible = async (user: RlsUser, table: string, column = "id") => {
        const { data, error } = await user.db.from(table).select(column);
        expect(error).toBeNull();
        return ((data ?? []) as unknown as Row[]).map((row) => row[column] as string).sort();
    };
    const sorted = (ids: string[]) => [...ids].sort();

    /** Evaluate an expression in SQL as the user, the way PostgREST runs it. */
    const asUser = (user: RlsUser, expression: string) =>
        sql(
            `begin; select set_config('request.jwt.claims', '{"sub":"${user.id}","role":"authenticated"}', true); set local role authenticated; select '[' || coalesce((${expression})::text, '<null>') || ']'; rollback;`,
        ).split("\n").pop()!.slice(1, -1);

    const key = (user: RlsUser, documentId: string, rest = "source.pdf") =>
        `documents/${user.id}/${documentId}/${rest}`;

    const version = (
        documentId: string,
        storagePath: string,
        extra: Record<string, unknown> = {},
    ) => ({
        document_id: documentId,
        storage_path: storagePath,
        pdf_storage_path: null,
        source: "upload",
        filename: "file.pdf",
        file_type: "pdf",
        size_bytes: 10,
        ...extra,
    });

    beforeAll(async () => {
        stack = createRlsStack();
        const names = [
            "alice", "viewerG", "editorG", "editor2", "ownerG", "revokedG", "stranger",
            "orgOwner", "orgAdmin", "member1", "member2", "deadUser",
        ];
        for (const name of names) u[name] = await stack.createUser(name.toLowerCase());
        u.unconfirmed = await stack.createUser("unconfirmed", { confirmed: false });

        const orgs = (await must(
            admin().from("organizations").insert([
                { name: "RLS Docs Firm", kind: "team", created_by: u.orgOwner.id },
                { name: "RLS Docs Gone", kind: "team", created_by: u.deadUser.id },
            ]).select("id"),
        )) as { id: string }[];
        orgId = orgs[0].id;
        deadOrgId = orgs[1].id;
        await must(admin().from("org_members").insert([
            { org_id: orgId, user_id: u.orgOwner.id, role: "owner", can_access_private_content: false },
            { org_id: orgId, user_id: u.orgAdmin.id, role: "admin", can_access_private_content: true },
            { org_id: orgId, user_id: u.member1.id, role: "member", can_access_private_content: false },
            { org_id: orgId, user_id: u.member2.id, role: "member", can_access_private_content: false },
            { org_id: deadOrgId, user_id: u.deadUser.id, role: "owner", can_access_private_content: false },
        ]));

        const projects = (await must(
            admin().from("projects").insert([
                { user_id: u.alice.id, org_id: null, name: "Shared matter", visibility: "private" },
                { user_id: u.alice.id, org_id: null, name: "Archived matter", visibility: "private" },
                { user_id: u.alice.id, org_id: null, name: "Revoked matter", visibility: "private" },
                { user_id: u.member1.id, org_id: orgId, name: "Firm matter", visibility: "organization" },
            ]).select("id, name"),
        )) as { id: string; name: string }[];
        const byName = (name: string) => projects.find((row) => row.name === name)!.id;
        p.shared = byName("Shared matter");
        p.archived = byName("Archived matter");
        p.revoked = byName("Revoked matter");
        p.firm = byName("Firm matter");
        await must(admin().from("project_access_grants").insert([
            { project_id: p.shared, email: u.viewerG.email, role: "viewer", created_by: u.alice.id },
            { project_id: p.shared, email: u.editorG.email, role: "editor", created_by: u.alice.id },
            { project_id: p.shared, email: u.editor2.email, role: "editor", created_by: u.alice.id },
            { project_id: p.shared, email: u.ownerG.email, role: "owner", created_by: u.alice.id },
            { project_id: p.shared, email: u.unconfirmed.email, role: "owner", created_by: u.alice.id },
            { project_id: p.revoked, email: u.revokedG.email, role: "editor", created_by: u.alice.id },
        ]));
        const subfolders = (await must(
            admin().from("project_subfolders").insert([
                { project_id: p.shared, user_id: u.alice.id, name: "Pleadings" },
                { project_id: p.firm, user_id: u.member1.id, name: "Firm folder" },
            ]).select("id, name"),
        )) as { id: string; name: string }[];
        p.sharedFolder = subfolders.find((row) => row.name === "Pleadings")!.id;
        p.firmFolder = subfolders.find((row) => row.name === "Firm folder")!.id;

        const skill = (await must(
            admin().from("skills").insert({
                user_id: u.member1.id, org_id: orgId, title: "Firm skill", type: "assistant",
                visibility: "organization",
            }).select("id").single(),
        )) as { id: string };
        skillId = skill.id;

        const folders = (await must(
            admin().from("library_folders").insert([
                { user_id: u.alice.id, library_kind: "file", name: "Alice files", org_id: null },
                { user_id: u.alice.id, library_kind: "template", name: "Alice templates", org_id: null },
                { user_id: u.member1.id, library_kind: "file", name: "Member files", org_id: orgId },
                { user_id: u.stranger.id, library_kind: "file", name: "Stranger files", org_id: null },
            ]).select("id, name"),
        )) as { id: string; name: string }[];
        lf.alice = folders.find((row) => row.name === "Alice files")!.id;
        lf.aliceTemplates = folders.find((row) => row.name === "Alice templates")!.id;
        lf.member = folders.find((row) => row.name === "Member files")!.id;
        lf.stranger = folders.find((row) => row.name === "Stranger files")!.id;

        const docs: [string, Row][] = [
            ["shared", { project_id: p.shared, user_id: u.alice.id, folder_id: p.sharedFolder }],
            ["sharedByEditor", { project_id: p.shared, user_id: u.editorG.id }],
            ["archived", { project_id: p.archived, user_id: u.alice.id }],
            ["revoked", { project_id: p.revoked, user_id: u.alice.id }],
            ["firm", { project_id: p.firm, user_id: u.member1.id }],
            ["aliceLib", { user_id: u.alice.id, library_kind: "file", library_folder_id: lf.alice }],
            ["aliceTemplate", { user_id: u.alice.id, library_kind: "template" }],
            ["aliceMovable", { user_id: u.alice.id, library_kind: "file" }],
            ["memberLib", { user_id: u.member1.id, org_id: orgId, library_kind: "file" }],
            ["memberLib2", { user_id: u.member1.id, org_id: orgId, library_kind: "file" }],
            ["skill", { user_id: u.member1.id, skill_id: skillId, library_kind: "skill_asset" }],
            ["dead", { user_id: u.deadUser.id, org_id: deadOrgId, library_kind: "file" }],
            ["stranger", { user_id: u.stranger.id, library_kind: "file" }],
        ];
        for (const [name, row] of docs) {
            const inserted = (await must(
                admin().from("documents").insert({ status: "ready", ...row }).select("id").single(),
            )) as { id: string };
            d[name] = inserted.id;
        }
        const owners: Record<string, RlsUser> = {
            shared: u.alice, sharedByEditor: u.editorG, archived: u.alice, revoked: u.alice,
            firm: u.member1, aliceLib: u.alice, aliceTemplate: u.alice, aliceMovable: u.alice,
            memberLib: u.member1, memberLib2: u.member1, skill: u.member1, dead: u.deadUser,
            stranger: u.stranger,
        };
        for (const name of Object.keys(owners)) {
            const created = (await must(
                admin().rpc("create_document_version", {
                    p_document_id: d[name],
                    p_version: version(d[name], key(owners[name], d[name]), { version_number: 1 }),
                    p_activate: true,
                }),
            )) as { id: string };
            v[name] = created.id;
            await must(admin().from("document_version_texts").upsert({
                version_id: v[name],
                source_revision: ((await adminRow("document_versions", v[name])) as Row).text_revision,
                extractor_version: 1,
                status: "ready",
                text_content: `confidential text of ${name} indemnity clause`,
            }));
        }
        // A second live version on the shared document, for delete tests.
        const second = (await must(
            admin().rpc("create_document_version", {
                p_document_id: d.shared,
                p_version: version(d.shared, key(u.alice, d.shared, `versions/${hex32()}.pdf`)),
                p_activate: true,
            }),
        )) as { id: string };
        v.shared2 = second.id;
        const edit = (await must(
            admin().from("document_edits").insert({
                document_id: d.shared, version_id: v.shared, change_id: "c1",
                deleted_text: "a", inserted_text: "b", status: "pending",
            }).select("id").single(),
        )) as { id: string };
        editId = edit.id;

        // The admin opened one member document on the record.
        await must(admin().from("org_private_content_access").insert({
            org_id: orgId, user_id: u.orgAdmin.id, kind: "document", item_id: d.memberLib,
        }));
        await must(admin().from("projects").update({ archived_at: new Date().toISOString() }).eq("id", p.archived));
        sql(`update public.organizations set deleted_at = now(), purge_after = now() + interval '30 days' where id = '${deadOrgId}'`);
    });

    afterAll(async () => {
        if (!stack) return;
        await admin().from("organizations").delete().in("id", [orgId, deadOrgId]);
        await stack.cleanup();
    });

    // -----------------------------------------------------------------
    // The access rule
    // -----------------------------------------------------------------

    it("authz.document_role matches ensureDocAccess, case by case", () => {
        // [user, document, role ensureDocAccess gives (lib/access.ts)]
        const cases: [string, string, string | null][] = [
            // A project document follows the project role.
            ["alice", "shared", "owner"],
            ["viewerG", "shared", "viewer"],
            ["editorG", "shared", "editor"],
            ["ownerG", "shared", "owner"],
            ["unconfirmed", "shared", null],
            ["stranger", "shared", null],
            ["member1", "shared", null],
            ["alice", "archived", null],
            ["revokedG", "revoked", "editor"],
            ["member2", "firm", "editor"],
            ["orgOwner", "firm", "owner"],
            ["stranger", "firm", null],
            // A skill document: viewer on a published skill unless creator or admin.
            ["member1", "skill", "owner"],
            ["member2", "skill", "viewer"],
            ["orgAdmin", "skill", "editor"],
            ["orgOwner", "skill", "owner"],
            ["stranger", "skill", null],
            // A standalone document is its uploader's, plus opened private access.
            ["alice", "aliceLib", "owner"],
            ["viewerG", "aliceLib", null],
            ["member1", "memberLib", "owner"],
            ["orgAdmin", "memberLib", "viewer"],
            ["orgAdmin", "memberLib2", null],
            ["orgOwner", "memberLib", null],
            ["member2", "memberLib", null],
            ["deadUser", "dead", null],
        ];
        const mismatches = cases
            .map(([user, doc, expected]) => {
                const got = asUser(u[user], `authz.document_role('${d[doc]}')`);
                return { user, doc, expected: expected ?? "<null>", got };
            })
            .filter((row) => row.expected !== row.got);
        expect(mismatches).toEqual([]);
    });

    it("lets each caller read exactly the documents the rule allows", async () => {
        const expected: Record<string, string[]> = {
            alice: ["shared", "sharedByEditor", "revoked", "aliceLib", "aliceTemplate", "aliceMovable"],
            viewerG: ["shared", "sharedByEditor"],
            editorG: ["shared", "sharedByEditor"],
            ownerG: ["shared", "sharedByEditor"],
            revokedG: ["revoked"],
            member1: ["firm", "memberLib", "memberLib2", "skill"],
            member2: ["firm", "skill"],
            orgAdmin: ["firm", "skill", "memberLib"],
            orgOwner: ["firm", "skill"],
            deadUser: [],
            stranger: ["stranger"],
            unconfirmed: [],
        };
        for (const [user, names] of Object.entries(expected)) {
            const ids = sorted(names.map((name) => d[name]));
            expect({ user, ids: await visible(u[user], "documents") }).toEqual({ user, ids });
            // Versions and their text follow the document.
            const versionIds = sorted(names.flatMap((name) => (name === "shared" ? [v.shared, v.shared2] : [v[name]])));
            expect({ user, versions: await visible(u[user], "document_versions") }).toEqual({ user, versions: versionIds });
            // Every version gets a text row (the pending one the insert queues).
            const textIds = versionIds;
            expect({ user, texts: await visible(u[user], "document_version_texts", "version_id") })
                .toEqual({ user, texts: textIds });
        }
        expect(await visible(u.viewerG, "document_edits")).toEqual([editId]);
        expect(await visible(u.stranger, "document_edits")).toEqual([]);
    });

    it("drops a revoked grant's access at once", async () => {
        expect(await visible(u.revokedG, "documents")).toEqual([d.revoked]);
        await must(admin().from("project_access_grants").delete().eq("project_id", p.revoked));
        expect(await visible(u.revokedG, "documents")).toEqual([]);
        expect(await visible(u.revokedG, "document_versions")).toEqual([]);
        const rpc = await u.revokedG.db.rpc("create_document_version", {
            p_document_id: d.revoked,
            p_version: version(d.revoked, key(u.revokedG, d.revoked, `versions/${hex32()}.pdf`)),
        });
        expect(rpc.error?.code).toBe("42501");
    });

    // -----------------------------------------------------------------
    // documents
    // -----------------------------------------------------------------

    it("creates documents only as the caller, where they can edit", async () => {
        // Own standalone document, own library folder.
        const own = await outcome(u.alice.db.from("documents").insert({
            user_id: u.alice.id, status: "pending", library_kind: "file", library_folder_id: lf.alice,
        }).select("id"));
        expect(own).toEqual({ rows: 1, errorCode: null });
        // An editor files a document in the project and its folder.
        const editor = await outcome(u.editorG.db.from("documents").insert({
            project_id: p.shared, user_id: u.editorG.id, status: "pending", folder_id: p.sharedFolder,
        }).select("id"));
        expect(editor).toEqual({ rows: 1, errorCode: null });

        const refused: [RlsUser, Row][] = [
            // Owned by someone else.
            [u.alice, { user_id: u.stranger.id, status: "pending" }],
            // A viewer cannot add to the project.
            [u.viewerG, { project_id: p.shared, user_id: u.viewerG.id, status: "pending" }],
            // Someone else's project.
            [u.stranger, { project_id: p.shared, user_id: u.stranger.id, status: "pending" }],
            // A folder of another project.
            [u.editorG, { project_id: p.shared, user_id: u.editorG.id, folder_id: p.firmFolder }],
            // Another user's library folder.
            [u.alice, { user_id: u.alice.id, library_kind: "file", library_folder_id: lf.stranger }],
            // A library folder of the other kind.
            [u.alice, { user_id: u.alice.id, library_kind: "file", library_folder_id: lf.aliceTemplates }],
            // A workspace the caller is not in.
            [u.alice, { user_id: u.alice.id, org_id: orgId, library_kind: "file" }],
            // A published skill they may only view.
            [u.member2, { user_id: u.member2.id, skill_id: skillId, library_kind: "skill_asset" }],
            // An archived project.
            [u.alice, { project_id: p.archived, user_id: u.alice.id }],
            // An unconfirmed address matching an owner grant.
            [u.unconfirmed, { project_id: p.shared, user_id: u.unconfirmed.id }],
        ];
        for (const [user, row] of refused) {
            const result = await outcome(user.db.from("documents").insert(row).select("id"));
            expect({ row, result }).toEqual({ row, result: { rows: 0, errorCode: "42501" } });
        }
        // A deleted organization: the active-organization trigger refuses first.
        expect((await outcome(u.deadUser.db.from("documents").insert({
            user_id: u.deadUser.id, org_id: deadOrgId, library_kind: "file",
        }).select("id"))).errorCode).toMatch(/^(42501|23514)$/);
        // Server-owned columns are not writable at all.
        for (const column of ["current_version_id", "archived_at", "created_at"]) {
            const result = await outcome(u.alice.db.from("documents").insert({
                user_id: u.alice.id, [column]: column === "current_version_id" ? v.aliceLib : new Date().toISOString(),
            }).select("id"));
            expect({ column, code: result.errorCode }).toEqual({ column, code: "42501" });
        }
    });

    it("updates documents within the caller's role, and never re-owns them", async () => {
        // An editor moves a project document between the project's folders.
        const move = await outcome(u.editorG.db.from("documents").update({ folder_id: null }).eq("id", d.shared).select("id"));
        expect(move).toEqual({ rows: 1, errorCode: null });
        expect((await adminRow("documents", d.shared))?.folder_id).toBeNull();
        // A viewer cannot; neither can a stranger, or an unconfirmed grantee.
        for (const user of [u.viewerG, u.stranger, u.unconfirmed]) {
            const result = await outcome(user.db.from("documents").update({ folder_id: p.sharedFolder }).eq("id", d.shared).select("id"));
            expect(result.rows).toBe(0);
        }
        // Into another project's folder.
        expect((await outcome(u.editorG.db.from("documents").update({ folder_id: p.firmFolder }).eq("id", d.shared).select("id"))).errorCode).toBe("42501");
        // Re-owning, re-pointing the active version, archiving: not granted.
        for (const patch of [
            { user_id: u.editorG.id },
            { current_version_id: v.aliceLib },
            { archived_at: new Date().toISOString() },
            { skill_id: skillId },
        ]) {
            const result = await outcome(u.alice.db.from("documents").update(patch).eq("id", d.aliceLib).select("id"));
            expect({ patch, code: result.errorCode }).toEqual({ patch, code: "42501" });
        }
        // Moving a project document to another project, or out of it.
        for (const patch of [{ project_id: p.firm }, { project_id: null }]) {
            const result = await outcome(u.alice.db.from("documents").update(patch).eq("id", d.shared).select("id"));
            expect(result.errorCode).toBe("42501");
        }
        expect((await adminRow("documents", d.shared))?.project_id).toBe(p.shared);
        // Changing a standalone document's workspace.
        expect((await outcome(u.member1.db.from("documents").update({ org_id: null }).eq("id", d.memberLib2).select("id"))).errorCode).toBe("42501");
        // Someone else's library document, by id.
        expect((await outcome(u.stranger.db.from("documents").update({ status: "error" }).eq("id", d.aliceLib).select("id"))).rows).toBe(0);
        expect((await adminRow("documents", d.aliceLib))?.status).toBe("ready");
    });

    it("assigns one's own standalone document to a project of the same workspace only", async () => {
        // Another user's standalone document.
        expect((await outcome(u.ownerG.db.from("documents").update({ project_id: p.shared }).eq("id", d.aliceMovable).select("id"))).rows).toBe(0);
        // A project in another workspace.
        expect((await outcome(u.alice.db.from("documents").update({ project_id: p.firm }).eq("id", d.aliceMovable).select("id"))).errorCode).toBe("42501");
        // A project where the caller cannot organize: a viewer moving their own document in.
        const viewerDoc = (await must(admin().from("documents").insert({ user_id: u.viewerG.id, status: "ready" }).select("id").single())) as { id: string };
        expect((await outcome(u.viewerG.db.from("documents").update({ project_id: p.shared }).eq("id", viewerDoc.id).select("id"))).errorCode).toBe("42501");
        // The real move.
        const moved = await outcome(u.alice.db.from("documents").update({
            project_id: p.shared, library_folder_id: null, updated_at: new Date().toISOString(),
        }).eq("id", d.aliceMovable).select("id"));
        expect(moved).toEqual({ rows: 1, errorCode: null });
        expect((await adminRow("documents", d.aliceMovable))?.project_id).toBe(p.shared);
    });

    it("deletes documents the way canManageDocument and folder deletes do", async () => {
        const make = async (owner: RlsUser) =>
            ((await must(admin().from("documents").insert({ project_id: p.shared, user_id: owner.id, status: "ready" }).select("id").single())) as { id: string }).id;
        const byEditor = await make(u.editorG);
        // A viewer and another editor cannot delete an editor's document.
        for (const user of [u.viewerG, u.editor2, u.stranger]) {
            expect((await outcome(user.db.from("documents").delete().eq("id", byEditor).select("id"))).rows).toBe(0);
        }
        expect(await adminRow("documents", byEditor)).not.toBeNull();
        // Its creator can.
        expect((await outcome(u.editorG.db.from("documents").delete().eq("id", byEditor).select("id"))).rows).toBe(1);
        // A project owner (by grant) can delete a colleague's document.
        const another = await make(u.editor2);
        expect((await outcome(u.ownerG.db.from("documents").delete().eq("id", another).select("id"))).rows).toBe(1);
        expect(await adminRow("documents", another)).toBeNull();
        // Private-content access is read-only.
        expect((await outcome(u.orgAdmin.db.from("documents").delete().eq("id", d.memberLib).select("id"))).rows).toBe(0);
        // A published skill's viewer cannot delete its files.
        expect((await outcome(u.member2.db.from("documents").delete().eq("id", d.skill).select("id"))).rows).toBe(0);
    });

    // -----------------------------------------------------------------
    // Storage keys
    // -----------------------------------------------------------------

    it("never lets a user write a storage key column", async () => {
        for (const patch of [
            { storage_path: key(u.stranger, d.stranger) },
            { pdf_storage_path: key(u.stranger, d.stranger) },
            { content_sha256: "x" },
            { deleted_at: new Date().toISOString() },
            { document_id: d.aliceLib },
        ]) {
            const result = await outcome(u.alice.db.from("document_versions").update(patch).eq("id", v.shared).select("id"));
            expect({ patch, code: result.errorCode }).toEqual({ patch, code: "42501" });
        }
        const insert = await outcome(u.alice.db.from("document_versions").insert(
            { id: randomUUID(), ...version(d.aliceLib, key(u.stranger, d.stranger)) },
        ).select("id"));
        expect(insert.errorCode).toBe("42501");
        expect((await outcome(u.alice.db.from("document_versions").delete().eq("id", v.shared2).select("id"))).errorCode).toBe("42501");
        expect((await adminRow("document_versions", v.shared))?.storage_path).toBe(key(u.alice, d.shared));
    });

    it("creates a version only with the server's key for the caller and the document", async () => {
        const create = (user: RlsUser, documentId: string, storagePath: string, pdf: string | null = null) =>
            user.db.rpc("create_document_version", {
                p_document_id: documentId,
                p_version: version(documentId, storagePath, { pdf_storage_path: pdf }),
                p_activate: false,
            });
        const forged = [
            // Another user's object, the classic attack.
            key(u.stranger, d.stranger),
            // The document owner's namespace, not the caller's.
            key(u.alice, d.shared, `versions/${hex32()}.pdf`),
            // The caller's namespace, another document.
            key(u.editorG, d.stranger, `versions/${hex32()}.pdf`),
            // Traversal and off-pattern keys.
            `${key(u.editorG, d.shared)}/../../${u.stranger.id}/${d.stranger}/source.pdf`,
            `documents/${u.editorG.id}/${d.shared}/../../../documents/${u.stranger.id}/${d.stranger}/source.pdf`,
            `upload-sessions/${u.editorG.id}/x/y/sealed`,
            `extracted-text/${v.stranger}.txt`,
            `documents/${u.editorG.id}/${d.shared}/source.PDF`,
            "",
        ];
        for (const storagePath of forged) {
            const result = await create(u.editorG, d.shared, storagePath);
            expect({ storagePath, code: result.error?.code }).toEqual({ storagePath, code: "42501" });
        }
        // A forged rendition beside a good source.
        const goodKey = key(u.editorG, d.shared, `versions/${hex32()}.docx`);
        expect((await create(u.editorG, d.shared, goodKey, key(u.stranger, d.stranger))).error?.code).toBe("42501");
        // The server forms work.
        for (const [storagePath, pdf] of [
            [goodKey, `converted-pdfs/${u.editorG.id}/${d.shared}/${hex32()}.pdf`],
            [key(u.editorG, d.shared, `versions/${randomUUID()}.docx`), null],
            [key(u.editorG, d.shared, `edits/${hex32()}.docx`), null],
            [key(u.editorG, d.shared, "source.pdf"), key(u.editorG, d.shared, "source.pdf")],
            [`generated/${u.editorG.id}/${d.shared}/generated.docx`, `converted-pdfs/${u.editorG.id}/${d.shared}.pdf`],
        ] as [string, string | null][]) {
            const result = await create(u.editorG, d.shared, storagePath, pdf);
            expect({ storagePath, error: result.error }).toEqual({ storagePath, error: null });
        }
        // A viewer cannot add versions even with their own key.
        expect((await create(u.viewerG, d.shared, key(u.viewerG, d.shared, `versions/${hex32()}.pdf`))).error?.code).toBe("42501");
        // A batch with one document the caller cannot edit is refused whole.
        const batch = await u.alice.db.rpc("create_document_versions", {
            p_versions: [
                version(d.aliceLib, key(u.alice, d.aliceLib, `versions/${hex32()}.pdf`)),
                version(d.stranger, key(u.alice, d.stranger, `versions/${hex32()}.pdf`)),
            ],
        });
        expect(batch.error?.code).toBe("42501");
        const forgedBatch = await u.alice.db.rpc("create_document_versions", {
            p_versions: [version(d.aliceLib, key(u.stranger, d.stranger))],
        });
        expect(forgedBatch.error?.code).toBe("42501");
        const okBatch = await u.alice.db.rpc("create_document_versions", {
            p_versions: [version(d.aliceLib, key(u.alice, d.aliceLib, `versions/${hex32()}.pdf`))],
        });
        expect(okBatch.error).toBeNull();
        // Nothing the forged calls named was stored.
        const stored = (await must(admin().from("document_versions").select("storage_path").in("document_id", [d.shared, d.aliceLib]))) as Row[];
        expect(stored.filter((row) => String(row.storage_path).includes(u.stranger.id))).toEqual([]);
    });

    it("replaces a version's file only with the caller's key", async () => {
        const replace = (user: RlsUser, patch: Record<string, unknown>, expected?: string) =>
            user.db.rpc("update_document_version_file", {
                p_document_id: d.shared,
                p_version_id: v.shared2,
                p_patch: patch,
                p_expected_storage_path: expected ?? null,
            });
        expect((await replace(u.editorG, { storage_path: key(u.stranger, d.stranger) })).error?.code).toBe("42501");
        expect((await replace(u.editorG, { storage_path: key(u.editorG, d.shared, `edits/${hex32()}.docx`), pdf_storage_path: key(u.stranger, d.stranger) })).error?.code).toBe("42501");
        expect((await replace(u.editorG, { document_id: d.stranger })).error?.code).toBe("22023");
        expect((await replace(u.viewerG, { filename: "x.pdf" })).error?.code).toBe("42501");
        expect((await replace(u.stranger, { filename: "x.pdf" })).error?.code).toBe("42501");
        const next = key(u.editorG, d.shared, `edits/${hex32()}.docx`);
        const before = (await adminRow("document_versions", v.shared2)) as Row;
        // A stale fence matches nothing.
        const stale = await replace(u.editorG, { storage_path: next }, "documents/stale");
        expect(stale.error).toBeNull();
        expect(stale.data).toBeNull();
        const ok = await replace(u.editorG, { storage_path: next, file_type: "docx", pdf_storage_path: null }, before.storage_path as string);
        expect(ok.error).toBeNull();
        expect((ok.data as Row).id).toBe(v.shared2);
        expect((await adminRow("document_versions", v.shared2))?.storage_path).toBe(next);
    });

    it("never replaces a deleted version's file, or a version through another document", async () => {
        const tombstoned = (await must(
            admin().rpc("create_document_version", {
                p_document_id: d.shared,
                p_version: version(d.shared, key(u.alice, d.shared, `versions/${hex32()}.pdf`)),
                p_activate: false,
            }),
        )) as { id: string };
        try {
            await must(admin().from("document_versions").update({ deleted_at: new Date().toISOString() }).eq("id", tombstoned.id).select("id"));
            const kept = (await adminRow("document_versions", tombstoned.id)) as Row;
            const deleted = await u.editorG.db.rpc("update_document_version_file", {
                p_document_id: d.shared,
                p_version_id: tombstoned.id,
                p_patch: { filename: "revived.pdf" },
                p_expected_storage_path: null,
            });
            expect(deleted.error).toBeNull();
            expect(deleted.data).toBeNull();
            expect((await adminRow("document_versions", tombstoned.id))?.filename).toBe(kept.filename);

            // The version belongs to d.shared; naming another document matches
            // nothing, even for the secret key.
            const before = (await adminRow("document_versions", v.shared2)) as Row;
            const elsewhere = await admin().rpc("update_document_version_file", {
                p_document_id: d.aliceLib,
                p_version_id: v.shared2,
                p_patch: { filename: "moved.pdf" },
                p_expected_storage_path: null,
            });
            expect(elsewhere.data ?? null).toBeNull();
            expect((await adminRow("document_versions", v.shared2))?.filename).toBe(before.filename);
        } finally {
            await admin().from("document_versions").delete().eq("id", tombstoned.id);
        }
    });

    it("lets editors rename versions and only managers delete them", async () => {
        expect((await outcome(u.editorG.db.from("document_versions").update({ filename: "Renamed.pdf" }).eq("id", v.shared).select("id"))).rows).toBe(1);
        expect((await outcome(u.viewerG.db.from("document_versions").update({ filename: "Nope.pdf" }).eq("id", v.shared).select("id"))).rows).toBe(0);
        expect((await adminRow("document_versions", v.shared))?.filename).toBe("Renamed.pdf");

        const del = (user: RlsUser, actor: string, documentId = d.shared, versionId = v.shared) =>
            user.db.rpc("delete_document_version", { p_document_id: documentId, p_version_id: versionId, p_actor_id: actor });
        // Another user's id as the actor.
        expect((await del(u.alice, u.editorG.id)).error?.code).toBe("42501");
        // An editor who did not create the document (canManageDocument).
        expect((await del(u.editorG, u.editorG.id)).error?.code).toBe("42501");
        // Someone else's document.
        expect((await del(u.alice, u.alice.id, d.stranger, v.stranger)).error?.code).toBe("42501");
        const ok = await del(u.alice, u.alice.id);
        expect(ok.error).toBeNull();
        expect((ok.data as Row).deleted_version_id).toBe(v.shared);
        expect((await adminRow("document_versions", v.shared))?.storage_path).toBeNull();

        // Activation needs content.edit.
        expect(((await u.viewerG.db.rpc("activate_document_version", { p_document_id: d.shared, p_version_id: v.shared2 })).data)).toBe(false);
        expect(((await u.editorG.db.rpc("activate_document_version", { p_document_id: d.shared, p_version_id: v.shared2 })).data)).toBe(true);
    });

    it("queues orphan cleanup only for the caller's keys on documents they edit", async () => {
        const call = (user: RlsUser, documentId: string, keys: string[]) =>
            user.db.rpc("queue_document_orphan_cleanup", { p_document_id: documentId, p_keys: keys });
        expect((await call(u.editorG, d.shared, [key(u.stranger, d.stranger)])).error?.code).toBe("42501");
        expect((await call(u.viewerG, d.shared, [key(u.viewerG, d.shared, `edits/${hex32()}.docx`)])).error?.code).toBe("42501");
        expect((await call(u.stranger, d.shared, [key(u.stranger, d.shared, `edits/${hex32()}.docx`)])).error?.code).toBe("42501");
        const mine = key(u.editorG, d.shared, `edits/${hex32()}.docx`);
        const ok = await call(u.editorG, d.shared, [mine]);
        expect(ok.error).toBeNull();
        expect(ok.data).toBe(1);
        const jobs = (await must(admin().from("db_jobs").select("payload").eq("kind", "document.cleanup"))) as Row[];
        expect(jobs.filter((job) => ((job.payload as { keys?: string[] }).keys ?? []).includes(mine))).toHaveLength(1);
    });

    // -----------------------------------------------------------------
    // Tracked edits and text
    // -----------------------------------------------------------------

    it("records and resolves tracked edits as an editor only", async () => {
        const edit = (user: RlsUser, row: Row) =>
            outcome(user.db.from("document_edits").insert({
                document_id: d.shared, version_id: v.shared2, change_id: "c2", status: "pending", ...row,
            }).select("id"));
        expect(await edit(u.editorG, {})).toEqual({ rows: 1, errorCode: null });
        expect((await edit(u.viewerG, {})).errorCode).toBe("42501");
        expect((await edit(u.editorG, { status: "accepted" })).errorCode).toBe("42501");
        // A version of another document.
        expect((await edit(u.editorG, { version_id: v.stranger })).errorCode).toBe("42501");
        expect((await edit(u.editorG, { chat_message_id: randomUUID() })).errorCode).toBe("42501");
        expect((await outcome(u.viewerG.db.from("document_edits").update({ status: "accepted" }).eq("id", editId).select("id"))).rows).toBe(0);
        expect((await outcome(u.editorG.db.from("document_edits").update({ inserted_text: "x" }).eq("id", editId).select("id"))).errorCode).toBe("42501");
        expect((await outcome(u.editorG.db.from("document_edits").update({ status: "accepted", resolved_at: new Date().toISOString() }).eq("id", editId).select("id"))).rows).toBe(1);
        expect((await outcome(u.editorG.db.from("document_edits").delete().eq("id", editId).select("id"))).errorCode).toBe("42501");
    });

    it("keeps extracted text read-only and scoped like the document", async () => {
        expect((await outcome(u.alice.db.from("document_version_texts").update({ text_content: "x" }).eq("version_id", v.aliceLib).select("version_id"))).errorCode).toBe("42501");
        expect((await outcome(u.alice.db.from("document_version_texts").insert({ version_id: v.aliceLib, source_revision: randomUUID(), extractor_version: 1, status: "ready" }).select("version_id"))).errorCode).toBe("42501");

        const read = (user: RlsUser, id: string, email: string, documentId: string, versionId: string) =>
            user.db.rpc("read_document_text", { p_user_id: id, p_user_email: email, p_document_id: documentId, p_version_id: versionId });
        expect((await read(u.stranger, u.alice.id, "", d.aliceLib, v.aliceLib)).error?.code).toBe("42501");
        expect((await read(u.stranger, u.stranger.id, u.alice.email, d.aliceLib, v.aliceLib)).error?.code).toBe("42501");
        const none = await read(u.stranger, u.stranger.id, u.stranger.email, d.aliceLib, v.aliceLib);
        expect(none.error).toBeNull();
        expect(none.data).toBeNull();
        const own = await read(u.alice, u.alice.id, u.alice.email, d.aliceLib, v.aliceLib);
        expect((own.data as Row).text).toContain("confidential text of aliceLib");

        const access = await u.stranger.db.rpc("document_text_access", { p_document_id: d.aliceLib, p_user_id: u.alice.id, p_user_email: u.alice.email });
        expect(access.error?.code).toBe("42501");

        const find = (user: RlsUser, id: string, email: string, scope: string, extra: Row = {}) =>
            user.db.rpc("find_document_text", {
                p_user_id: id, p_user_email: email, p_workspace: "personal", p_scope: scope, p_query: "indemnity", ...extra,
            });
        expect((await find(u.stranger, u.alice.id, u.alice.email, "library")).error?.code).toBe("42501");
        const strangerLib = await find(u.stranger, u.stranger.id, u.stranger.email, "library");
        expect(((strangerLib.data as Row).matches as Row[]).map((row) => row.document_id)).toEqual([d.stranger]);
        const strangerDoc = await find(u.stranger, u.stranger.id, u.stranger.email, "document", { p_document_id: d.aliceLib });
        expect((strangerDoc.data as Row).matches).toEqual([]);
        const strangerProject = await find(u.stranger, u.stranger.id, u.stranger.email, "project", { p_project_id: p.shared });
        expect((strangerProject.data as Row).matches).toEqual([]);
        const viewerProject = await find(u.viewerG, u.viewerG.id, u.viewerG.email, "project", { p_project_id: p.shared });
        expect(((viewerProject.data as Row).matches as Row[]).length).toBeGreaterThan(0);
        // An unconfirmed address matching an owner grant finds nothing.
        const unconfirmed = await find(u.unconfirmed, u.unconfirmed.id, "", "project", { p_project_id: p.shared });
        expect((unconfirmed.data as Row).matches).toEqual([]);
        expect((await find(u.unconfirmed, u.unconfirmed.id, u.unconfirmed.email, "project", { p_project_id: p.shared })).error?.code).toBe("42501");
    });

    // -----------------------------------------------------------------
    // Library
    // -----------------------------------------------------------------

    it("lists the library only for the caller", async () => {
        const search = (user: RlsUser, id: string, workspace: string | null = "personal") =>
            user.db.rpc("search_library_documents", {
                p_user_id: id, p_library_kind: "file", p_limit: 50, p_offset: 0, p_workspace: workspace,
            });
        expect((await search(u.stranger, u.alice.id)).error?.code).toBe("42501");
        const own = await search(u.alice, u.alice.id);
        expect(own.error).toBeNull();
        expect(((own.data as Row[]) ?? []).every((row) => row.user_id === u.alice.id)).toBe(true);
        expect(((own.data as Row[]) ?? []).map((row) => row.id)).toContain(d.aliceLib);

        expect((await u.stranger.db.rpc("get_library_filter_options", { p_user_id: u.alice.id, p_library_kind: "file" })).error?.code).toBe("42501");
        expect((await u.alice.db.rpc("get_library_filter_options", { p_user_id: u.alice.id, p_library_kind: "file" })).error).toBeNull();
        expect((await u.stranger.db.rpc("get_library_document_ids", {
            p_user_id: u.alice.id, p_library_kind: "file", p_search_term: null, p_file_type: null, p_limit: 10, p_offset: 0,
        })).error?.code).toBe("42501");
        const ids = await u.alice.db.rpc("get_library_document_ids", {
            p_user_id: u.alice.id, p_library_kind: "file", p_search_term: null, p_file_type: null, p_limit: 10, p_offset: 0,
        });
        expect(ids.error).toBeNull();
    });

    it("keeps library folders their owner's", async () => {
        expect(await visible(u.alice, "library_folders")).toEqual(sorted([lf.alice, lf.aliceTemplates]));
        expect(await visible(u.member1, "library_folders")).toEqual([lf.member]);
        expect(await visible(u.member2, "library_folders")).toEqual([]);

        const insert = (user: RlsUser, row: Row) => outcome(user.db.from("library_folders").insert({ library_kind: "file", name: "N", ...row }).select("id"));
        expect(await insert(u.alice, { user_id: u.alice.id, parent_folder_id: lf.alice })).toEqual({ rows: 1, errorCode: null });
        expect((await insert(u.alice, { user_id: u.stranger.id })).errorCode).toBe("42501");
        expect((await insert(u.alice, { user_id: u.alice.id, parent_folder_id: lf.stranger })).errorCode).toBe("42501");
        expect((await insert(u.alice, { user_id: u.alice.id, parent_folder_id: lf.aliceTemplates })).errorCode).toBe("42501");
        expect((await insert(u.alice, { user_id: u.alice.id, org_id: orgId })).errorCode).toBe("42501");
        expect((await insert(u.deadUser, { user_id: u.deadUser.id, org_id: deadOrgId })).errorCode).toBe("42501");

        expect((await outcome(u.alice.db.from("library_folders").update({ name: "Renamed" }).eq("id", lf.alice).select("id"))).rows).toBe(1);
        expect((await outcome(u.stranger.db.from("library_folders").update({ name: "Stolen" }).eq("id", lf.alice).select("id"))).rows).toBe(0);
        expect((await outcome(u.alice.db.from("library_folders").update({ parent_folder_id: lf.stranger }).eq("id", lf.alice).select("id"))).errorCode).toBe("42501");
        expect((await outcome(u.alice.db.from("library_folders").update({ user_id: u.stranger.id }).eq("id", lf.alice).select("id"))).errorCode).toBe("42501");
        expect((await outcome(u.alice.db.from("library_folders").update({ org_id: orgId }).eq("id", lf.alice).select("id"))).errorCode).toBe("42501");
        expect((await outcome(u.stranger.db.from("library_folders").delete().eq("id", lf.alice).select("id"))).rows).toBe(0);
        expect(await adminRow("library_folders", lf.alice)).not.toBeNull();

        // The path resolver is the caller's only.
        const resolve = (user: RlsUser, id: string, base: string | null = null) =>
            user.db.rpc("resolve_library_folder_path", {
                target_user_id: id, target_library_kind: "file", base_folder_id: base,
                path_segments: ["Imported", "Deep"], conflict_resolution: "reuse",
            });
        expect((await resolve(u.stranger, u.alice.id)).error?.code).toBe("42501");
        // Someone else's folder as the base.
        expect((await resolve(u.alice, u.alice.id, lf.stranger)).error).not.toBeNull();
        const ok = await resolve(u.alice, u.alice.id, lf.alice);
        expect(ok.error).toBeNull();
        const created = ((ok.data as Row).folders as Row[]).map((row) => row.user_id);
        expect(created.every((id) => id === u.alice.id)).toBe(true);
    });

    // -----------------------------------------------------------------
    // Uploads
    // -----------------------------------------------------------------

    const manifest = (user: RlsUser, sessionId: string, fileId = randomUUID(), extra: Row = {}) => ({
        id: fileId,
        resource_id: randomUUID(),
        client_id: "c1",
        filename: "upload.pdf",
        target_folder_id: null,
        file_type: "pdf",
        content_type: "application/pdf",
        expected_size_bytes: 100,
        staging_storage_path: `upload-sessions/${user.id}/${sessionId}/${fileId}/staging`,
        sealed_storage_path: `upload-sessions/${user.id}/${sessionId}/${fileId}/sealed`,
        ...extra,
    });
    const createSession = (
        user: RlsUser,
        options: { actor?: string; destination?: Row; purpose?: string; files?: (sessionId: string) => Row[]; sessionId?: string } = {},
    ) => {
        const sessionId = options.sessionId ?? randomUUID();
        return {
            sessionId,
            call: user.db.rpc("create_upload_session", {
                target_session_id: sessionId,
                target_user_id: options.actor ?? user.id,
                target_purpose: options.purpose ?? "document_create",
                target_destination: options.destination ?? { scope: "standalone", org_id: null },
                target_expires_at: new Date(Date.now() + 25 * 60_000).toISOString(),
                target_files: options.files ? options.files(sessionId) : [manifest(user, sessionId)],
            }),
        };
    };

    it("creates upload sessions only for the caller, with server keys and fresh ids", async () => {
        const ok = createSession(u.alice);
        expect((await ok.call).error).toBeNull();
        expect(await adminRow("upload_sessions", ok.sessionId)).not.toBeNull();

        expect((await createSession(u.alice, { actor: u.stranger.id }).call).error?.code).toBe("42501");
        const forgedKeys: ((user: RlsUser, sessionId: string) => Row)[] = [
            (user, s) => manifest(user, s, randomUUID(), { sealed_storage_path: key(u.stranger, d.stranger) }),
            (user, s) => manifest(user, s, randomUUID(), { staging_storage_path: key(u.stranger, d.stranger) }),
            (_user, s) => manifest(u.stranger, s),
            // A resource id equal to someone else's document: the worker would
            // create the document with that id.
            (user, s) => manifest(user, s, randomUUID(), { resource_id: d.stranger }),
            (user, s) => manifest(user, s, randomUUID(), { resource_id: v.stranger }),
        ];
        for (const forge of forgedKeys) {
            const result = await createSession(u.alice, { files: (s) => [forge(u.alice, s)] }).call;
            expect(result.error?.code).toBe("22023");
        }
        // Destinations the caller cannot write to.
        const denied: [RlsUser, string, Row][] = [
            [u.viewerG, "document_create", { scope: "project", project_id: p.shared }],
            [u.stranger, "document_create", { scope: "project", project_id: p.shared }],
            [u.alice, "document_create", { scope: "library", library_kind: "file", folder_id: lf.stranger }],
            [u.alice, "document_create", { scope: "standalone", org_id: orgId }],
            [u.viewerG, "document_version_create", { document_id: d.shared }],
            [u.editorG, "document_version_replace", { document_id: d.shared, version_id: v.shared2 }],
            [u.member2, "document_create", { scope: "skill", skill_id: skillId }],
            [u.unconfirmed, "document_create", { scope: "project", project_id: p.shared }],
        ];
        for (const [user, purpose, destination] of denied) {
            const result = await createSession(user, { purpose, destination }).call;
            expect({ purpose, destination, code: result.error?.code }).toEqual({ purpose, destination, code: "42501" });
        }
        const editorProject = await createSession(u.editorG, { destination: { scope: "project", project_id: p.shared, folder_id: p.sharedFolder } }).call;
        expect(editorProject.error).toBeNull();
        const adminSkill = await createSession(u.orgAdmin, { destination: { scope: "skill", skill_id: skillId } }).call;
        expect(adminSkill.error).toBeNull();
    });

    it("lets the uploader make only the request path's transitions", async () => {
        const created = createSession(u.alice);
        expect((await created.call).error).toBeNull();
        const sessionId = created.sessionId;
        const file = ((await must(admin().from("upload_session_files").select("id").eq("session_id", sessionId).single())) as { id: string }).id;
        const files = u.alice.db.from("upload_session_files");
        const update = (user: RlsUser, patch: Row, table = "upload_session_files", id = file) =>
            outcome(user.db.from(table).update(patch).eq("id", id).select("id"));

        // Others see and touch nothing.
        expect(await visible(u.stranger, "upload_sessions")).not.toContain(sessionId);
        expect((await update(u.stranger, { status: "verifying" })).rows).toBe(0);
        // Keys, sizes, ids and results are not writable.
        for (const patch of [
            { sealed_storage_path: key(u.stranger, d.stranger) },
            { staging_storage_path: "x" },
            { expected_size_bytes: 1 },
            { resource_id: d.stranger },
            { result: {} },
            { session_id: randomUUID() },
        ]) {
            expect({ patch, code: (await update(u.alice, patch)).errorCode }).toEqual({ patch, code: "42501" });
        }
        // Straight to uploaded, skipping verification.
        expect((await update(u.alice, { status: "uploaded", observed_size_bytes: 100 })).errorCode).toBe("42501");
        expect((await update(u.alice, { status: "verifying" })).rows).toBe(1);
        // A size other than the manifest's.
        expect((await update(u.alice, { status: "uploaded", observed_size_bytes: 99, error_code: null })).errorCode).toBe("42501");
        expect((await update(u.alice, { status: "completed" })).errorCode).toBe("42501");
        expect((await update(u.alice, { status: "uploaded", observed_size_bytes: 100, etag: "e", error_code: null })).rows).toBe(1);
        // Back out of uploaded: refused.
        expect((await update(u.alice, { status: "pending_upload" })).errorCode).toBe("42501");
        void files;

        // Sessions: no completing, no extending by hand, no re-owning.
        for (const patch of [
            { status: "completed" },
            { status: "uploaded" },
            { expires_at: new Date(Date.now() + 86_400_000).toISOString() },
            { user_id: u.stranger.id },
            { destination: { scope: "project", project_id: p.firm } },
        ]) {
            expect({ patch, code: (await update(u.alice, patch, "upload_sessions", sessionId)).errorCode }).toEqual({ patch, code: "42501" });
        }
        // A file is uploaded, so the session cannot be cancelled.
        expect((await update(u.alice, { status: "cancelled" }, "upload_sessions", sessionId)).errorCode).toBe("42501");

        // Functions on another user's session.
        expect((await u.stranger.db.rpc("refresh_upload_session_status", { target_session_id: sessionId })).error?.code).toBe("P0002");
        expect((await u.stranger.db.rpc("extend_upload_session_expiry", { target_session_id: sessionId })).error?.code).toBe("42501");
        expect((await u.stranger.db.rpc("queue_upload_session_file_processing", { target_session_id: sessionId, target_user_id: u.alice.id, target_file_id: file })).error?.code).toBe("42501");
        expect((await u.stranger.db.rpc("queue_upload_session_file_processing", { target_session_id: sessionId, target_user_id: u.stranger.id, target_file_id: file })).error?.code).toBe("P0002");
        // The owner's calls work.
        expect((await u.alice.db.rpc("extend_upload_session_expiry", { target_session_id: sessionId })).error).toBeNull();
        expect((await u.alice.db.rpc("refresh_upload_session_status", { target_session_id: sessionId })).data).toBe("processing");
        const queued = await u.alice.db.rpc("queue_upload_session_file_processing", { target_session_id: sessionId, target_user_id: u.alice.id, target_file_id: file });
        expect(queued.error).toBeNull();
        // The queue and its claim stay closed.
        expect((await outcome(u.alice.db.from("upload_processing_jobs").select("id"))).errorCode).toBe("42501");
        expect((await u.alice.db.rpc("claim_upload_processing_job", { target_worker_id: "w", target_lease_seconds: 60, target_max_running_per_user: 1 })).error).not.toBeNull();

        // A pending session with nothing uploaded can be cancelled, and its
        // cleanup recorded.
        const other = createSession(u.alice);
        expect((await other.call).error).toBeNull();
        expect((await update(u.alice, { status: "cancelled", cancelled_at: new Date().toISOString() }, "upload_sessions", other.sessionId)).rows).toBe(1);
        expect((await update(u.alice, { cleaned_at: new Date().toISOString() }, "upload_sessions", other.sessionId)).rows).toBe(1);
        expect((await update(u.alice, { status: "pending_upload" }, "upload_sessions", other.sessionId)).errorCode).toBe("42501");
        // A live session cannot be marked expired early.
        const third = createSession(u.alice);
        expect((await third.call).error).toBeNull();
        expect((await update(u.alice, { status: "expired" }, "upload_sessions", third.sessionId)).errorCode).toBe("42501");
    });

    it("captures only a confirmed address on the session", async () => {
        const mine = createSession(u.alice);
        expect((await mine.call).error).toBeNull();
        expect((await adminRow("upload_sessions", mine.sessionId))?.user_email).toBe(u.alice.email);
        const id = randomUUID();
        await must(admin().from("upload_sessions").insert({
            id, user_id: u.unconfirmed.id, purpose: "document_create", destination: { scope: "standalone" },
            expected_file_count: 1, expected_total_bytes: 1, expires_at: new Date(Date.now() + 60_000).toISOString(),
        }));
        expect((await adminRow("upload_sessions", id))?.user_email).toBeNull();
    });

    // -----------------------------------------------------------------
    // Closed paths and the catalog
    // -----------------------------------------------------------------

    it("keeps worker functions out of users' reach", async () => {
        const calls: [string, Row][] = [
            ["document_cleanup_referenced_keys", { p_keys: [key(u.stranger, d.stranger)] }],
            ["document_cache_writer_active", { p_version_ids: [v.stranger] }],
            ["queue_document_text", { p_version_id: v.stranger, p_retry_failed: true }],
            ["backfill_document_text", { p_limit: 10, p_retry_failed: true }],
            ["publish_document_text", { p_version_id: v.stranger, p_revision: randomUUID(), p_text: "x", p_sha256: "x", p_textless_pages: 0 }],
            ["document_referencing_items", { p_document_id: d.stranger }],
            ["org_item_document_ids", { p_kind: "project", p_item_id: p.shared }],
            ["document_lifecycle_version", {}],
        ];
        for (const [name, args] of calls) {
            const result = await u.alice.db.rpc(name, args);
            expect({ name, failed: result.error !== null }).toEqual({ name, failed: true });
        }
    });

    it("refuses a direct request on a table and a function", async () => {
        expect((await outcome(u.alice.direct.from("documents").select("id"))).errorCode).toBe("42501");
        expect((await outcome(u.alice.direct.from("upload_sessions").select("id"))).errorCode).toBe("42501");
        const rpc = await u.alice.direct.rpc("search_library_documents", { p_user_id: u.alice.id, p_library_kind: "file", p_limit: 1, p_offset: 0 });
        expect(rpc.error?.code).toBe("42501");
    });

    it("grants exactly the privileges this migration intends", () => {
        const tables = [
            "documents", "document_versions", "document_edits", "document_version_texts",
            "library_folders", "upload_sessions", "upload_session_files", "upload_processing_jobs",
        ];
        const list = tables.map((t) => `'${t}'`).join(",");
        const tableGrants = sql(`
            select table_name || ':' || string_agg(privilege_type, ',' order by privilege_type)
            from information_schema.role_table_grants
            where grantee = 'authenticated' and table_schema = 'public' and table_name in (${list})
            group by table_name order by table_name`).split("\n").filter(Boolean);
        expect(tableGrants).toEqual([
            "document_edits:SELECT",
            "document_version_texts:SELECT",
            "document_versions:SELECT",
            "documents:DELETE,SELECT",
            "library_folders:DELETE,SELECT",
            "upload_session_files:SELECT",
            "upload_sessions:SELECT",
        ]);
        const columnGrants = sql(`
            select table_name || '.' || privilege_type || ':' || string_agg(column_name, ',' order by column_name)
            from information_schema.column_privileges
            where grantee = 'authenticated' and table_schema = 'public' and table_name in (${list})
              and privilege_type in ('INSERT', 'UPDATE')
            group by table_name, privilege_type order by 1`).split("\n").filter(Boolean);
        expect(columnGrants).toEqual([
            "document_edits.INSERT:change_id,context_after,context_before,del_w_id,deleted_text,document_id,id,ins_w_id,inserted_text,status,version_id",
            "document_edits.UPDATE:resolved_at,status",
            "document_versions.UPDATE:filename",
            "documents.INSERT:folder_id,id,library_folder_id,library_kind,org_id,project_id,skill_id,status,user_id",
            "documents.UPDATE:folder_id,library_folder_id,org_id,project_id,status,updated_at",
            "library_folders.INSERT:library_kind,name,org_id,parent_folder_id,user_id",
            "library_folders.UPDATE:name,parent_folder_id,updated_at",
            "upload_session_files.UPDATE:error_code,etag,observed_size_bytes,status,updated_at",
            "upload_sessions.UPDATE:cancelled_at,cleaned_at,status,updated_at",
        ]);
        expect(sql(`
            select count(*) from information_schema.role_table_grants
            where grantee in ('anon', 'PUBLIC') and table_schema = 'public' and table_name in (${list})`)).toBe("0");
        expect(sql(`
            select count(*) from information_schema.column_privileges
            where grantee in ('anon', 'PUBLIC') and table_schema = 'public' and table_name in (${list})`)).toBe("0");
        expect(sql(`
            select count(*) from pg_class
            where relnamespace = 'public'::regnamespace and relname in (${list}) and relrowsecurity`)).toBe(String(tables.length));
        const policies = sql(`
            select tablename || ':' || string_agg(cmd || '/' || policyname || '/' || array_to_string(roles, '+'), ',' order by cmd)
            from pg_policies where schemaname = 'public' and tablename in (${list})
            group by tablename order by tablename`).split("\n").filter(Boolean);
        expect(policies).toEqual([
            "document_edits:INSERT/document_edits_insert_editor/authenticated,SELECT/document_edits_select_member/authenticated,UPDATE/document_edits_update_editor/authenticated",
            "document_version_texts:SELECT/document_version_texts_select_member/authenticated",
            "document_versions:SELECT/document_versions_select_member/authenticated,UPDATE/document_versions_update_editor/authenticated",
            "documents:DELETE/documents_delete_manager/authenticated,INSERT/documents_insert_editor/authenticated,SELECT/documents_select_member/authenticated,UPDATE/documents_update_editor/authenticated",
            "library_folders:DELETE/library_folders_delete_owner/authenticated,INSERT/library_folders_insert_owner/authenticated,SELECT/library_folders_select_owner/authenticated,UPDATE/library_folders_update_owner/authenticated",
            "upload_session_files:SELECT/upload_session_files_select_owner/authenticated,UPDATE/upload_session_files_update_owner/authenticated",
            "upload_sessions:SELECT/upload_sessions_select_owner/authenticated,UPDATE/upload_sessions_update_owner/authenticated",
        ]);
    });

    it("lets users execute exactly the guarded functions", () => {
        const userCallable = [
            "activate_document_version", "create_document_version", "create_document_versions",
            "create_upload_session", "delete_document_version", "document_text_access",
            "extend_upload_session_expiry", "find_document_text", "get_library_document_ids",
            "get_library_filter_options", "queue_document_orphan_cleanup",
            "queue_upload_session_file_processing", "read_document_text", "refresh_upload_session_status",
            "resolve_library_folder_path", "search_library_documents", "update_document_version_file",
        ];
        const owned = [
            ...userCallable,
            "backfill_document_text", "capture_upload_session_user_email", "claim_upload_processing_job",
            "document_cache_writer_active", "document_cleanup_referenced_keys", "document_lifecycle_version",
            "document_referencing_items", "document_text_access_for", "document_text_changed",
            "document_text_job_failed", "document_text_revision_changed", "document_version_keys_allowed",
            "documents_clear_org_private_item_access", "documents_org_archive_deleted_item",
            "documents_require_active_organization", "documents_sync_project_org_id",
            "documents_validate_user_move", "org_item_document_ids", "publish_document_text",
            "queue_document_text", "queue_document_version_cleanup", "upload_destination_allowed",
            "upload_session_files_guard_user_update", "upload_sessions_guard_user_update",
        ];
        const list = owned.map((name) => `'${name}'`).join(",");
        const callable = sql(`
            select string_agg(distinct proname, ',' order by proname) from pg_proc
            where pronamespace = 'public'::regnamespace and proname in (${list})
              and has_function_privilege('authenticated', oid, 'execute')`);
        expect(callable.split(",")).toEqual([...userCallable].sort());
        expect(sql(`
            select count(*) from pg_proc
            where pronamespace = 'public'::regnamespace and proname in (${list})
              and has_function_privilege('anon', oid, 'execute')`)).toBe("0");
        // A definer function that takes a user id has a guard.
        const unguarded = sql(`
            select coalesce(string_agg(proname, ','), '') from pg_proc
            where pronamespace = 'public'::regnamespace and proname in (${list}) and prosecdef
              and has_function_privilege('authenticated', oid, 'execute')
              and pg_get_function_identity_arguments(oid) ~ '(user_id|actor_id)'
              and pg_get_functiondef(oid) !~ 'authz\\.assert_actor'`);
        expect(unguarded).toBe("");
    });
});
