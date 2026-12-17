import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    createRlsStack,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
} from "../helpers/rlsStack";

// public.storage_object_access and friends (migration
// 20261216_19_storage_object_access.sql): what the storage broker asks, as
// the signed-in user, before it touches a stored object. Runs against a real
// stack; see scripts/test-stack.sh.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

type Access = "write" | "read" | null;

async function access(user: RlsUser, key: string): Promise<Access> {
    const { data, error } = await user.db.rpc("storage_object_access", { p_key: key });
    if (error) throw new Error(`storage_object_access failed: ${error.code}`);
    return data as Access;
}

async function deletable(user: RlsUser, key: string): Promise<boolean> {
    const { data, error } = await user.db.rpc("storage_object_deletable", { p_key: key });
    if (error) throw new Error(`storage_object_deletable failed: ${error.code}`);
    return data as boolean;
}

const q = (value: string) => `'${value.replace(/'/g, "''")}'`;

maybeDescribe("storage object access", () => {
    let stack: RlsStack;
    let owner: RlsUser;
    let viewer: RlsUser;
    let editor: RlsUser;
    let grantedOwner: RlsUser;
    let stranger: RlsUser;
    let unconfirmed: RlsUser;

    const project = randomUUID();
    const doc = randomUUID();
    const libraryDoc = randomUUID();
    const strangerDoc = randomUUID();
    const version = randomUUID();
    const deletedVersion = randomUUID();
    const libraryVersion = randomUUID();
    const strangerVersion = randomUUID();
    const session = randomUUID();
    const pendingFile = randomUUID();
    const verifyingFile = randomUUID();
    const playbook = randomUUID();
    const playbookSource = randomUUID();
    const skill = randomUUID();
    const exportJob = randomUUID();
    const otherExportJob = randomUUID();
    const hash = "a".repeat(64);
    const skillKey = `storage-test-${randomUUID().slice(0, 8)}`;

    const keys = {} as Record<string, string>;

    beforeAll(async () => {
        stack = createRlsStack();
        owner = await stack.createUser("st-owner");
        viewer = await stack.createUser("st-viewer");
        editor = await stack.createUser("st-editor");
        grantedOwner = await stack.createUser("st-gowner");
        stranger = await stack.createUser("st-stranger");
        unconfirmed = await stack.createUser("st-unconf", { confirmed: false });

        keys.source = `documents/${owner.id}/${doc}/source.docx`;
        keys.pdf = `converted-pdfs/${owner.id}/${doc}.pdf`;
        keys.deleted = `documents/${owner.id}/${doc}/versions/old.docx`;
        keys.library = `documents/${owner.id}/${libraryDoc}/source.pdf`;
        keys.text = `extracted-text/${version}.txt`;
        // Stored by the stranger's version, but its path names the owner's
        // document: the owning row decides, not the path.
        keys.misfiled = `documents/${owner.id}/${doc}/versions/misfiled.docx`;
        keys.strangerSource = `documents/${stranger.id}/${strangerDoc}/source.docx`;
        keys.staging = `upload-sessions/${owner.id}/${session}/${pendingFile}/staging`;
        keys.sealed = `upload-sessions/${owner.id}/${session}/${pendingFile}/sealed`;
        keys.verifyingStaging = `upload-sessions/${owner.id}/${session}/${verifyingFile}/staging`;
        keys.verifyingSealed = `upload-sessions/${owner.id}/${session}/${verifyingFile}/sealed`;
        keys.playbookSource = `playbooks/${owner.id}/${playbook}/source-attempt1.docx`;
        keys.playbookFile = `playbooks/${owner.id}/${playbook}/sources/${playbookSource}.pdf`;
        keys.asset = `mike-workflows/${skillKey}/${hash}/Clause bank.docx`;
        keys.export = `exports/${owner.id}/${exportJob}-export.json`;
        keys.strangerExport = `exports/${stranger.id}/${otherExportJob}-export.json`;

        sql(`
            insert into public.projects (id, user_id, name) values (${q(project)}, ${q(owner.id)}, 'Storage test');
            insert into public.project_access_grants (project_id, email, role) values
              (${q(project)}, ${q(viewer.email)}, 'viewer'),
              (${q(project)}, ${q(editor.email)}, 'editor'),
              (${q(project)}, ${q(grantedOwner.email)}, 'owner'),
              (${q(project)}, ${q(unconfirmed.email)}, 'editor');
            insert into public.documents (id, project_id, user_id, status) values
              (${q(doc)}, ${q(project)}, ${q(owner.id)}, 'ready');
            insert into public.documents (id, user_id, status) values
              (${q(libraryDoc)}, ${q(owner.id)}, 'ready'),
              (${q(strangerDoc)}, ${q(stranger.id)}, 'ready');
            insert into public.document_versions (id, document_id, storage_path, pdf_storage_path, version_number, filename, file_type) values
              (${q(version)}, ${q(doc)}, ${q(keys.source)}, ${q(keys.pdf)}, 1, 'a.docx', 'docx'),
              (${q(libraryVersion)}, ${q(libraryDoc)}, ${q(keys.library)}, null, 1, 'b.pdf', 'pdf'),
              (${q(strangerVersion)}, ${q(strangerDoc)}, ${q(keys.strangerSource)}, null, 1, 'c.docx', 'docx');
            insert into public.document_versions (document_id, storage_path, version_number, filename, file_type) values
              (${q(strangerDoc)}, ${q(keys.misfiled)}, 2, 'm.docx', 'docx');
            insert into public.document_versions (id, document_id, storage_path, version_number, filename, file_type, deleted_at) values
              (${q(deletedVersion)}, ${q(doc)}, ${q(keys.deleted)}, 2, 'old.docx', 'docx', now());
            insert into public.upload_sessions (id, user_id, purpose, destination, expected_file_count, expected_total_bytes, expires_at) values
              (${q(session)}, ${q(owner.id)}, 'document_create', '{}'::jsonb, 2, 20, now() + interval '30 minutes');
            insert into public.upload_session_files (id, session_id, resource_id, client_id, filename, file_type, content_type, expected_size_bytes, staging_storage_path, sealed_storage_path, status) values
              (${q(pendingFile)}, ${q(session)}, gen_random_uuid(), 'a', 'a.pdf', 'pdf', 'application/pdf', 10, ${q(keys.staging)}, ${q(keys.sealed)}, 'pending_upload'),
              (${q(verifyingFile)}, ${q(session)}, gen_random_uuid(), 'b', 'b.pdf', 'pdf', 'application/pdf', 10, ${q(keys.verifyingStaging)}, ${q(keys.verifyingSealed)}, 'verifying');
            insert into public.playbooks (id, user_id, name, content_json, source_storage_key) values
              (${q(playbook)}, ${q(owner.id)}, 'Storage test', '{}'::jsonb, ${q(keys.playbookSource)});
            insert into public.playbook_sources (id, playbook_id, filename, file_type, storage_key, size_bytes) values
              (${q(playbookSource)}, ${q(playbook)}, 's.pdf', 'pdf', ${q(keys.playbookFile)}, 10);
            insert into public.mike_skills (id, skill_key, distribution, title, type, content_hash) values
              (${q(skill)}, ${q(skillKey)}, 'addon', 'Storage test', 'assistant', ${q(hash)});
            insert into public.mike_skill_assets (mike_skill_id, filename, file_type, storage_path, content_hash) values
              (${q(skill)}, 'Clause bank.docx', 'docx', ${q(keys.asset)}, ${q(hash)});
            insert into public.db_jobs (id, kind, status, payload, result) values
              (${q(exportJob)}, 'export.build', 'done', jsonb_build_object('userId', ${q(owner.id)}), jsonb_build_object('storage_path', ${q(keys.export)})),
              (${q(otherExportJob)}, 'export.build', 'done', jsonb_build_object('userId', ${q(stranger.id)}), jsonb_build_object('storage_path', ${q(keys.strangerExport)}));
        `);
    });

    afterAll(async () => {
        sql(`
            delete from public.db_jobs where id in (${q(exportJob)}, ${q(otherExportJob)});
            delete from public.mike_skills where id = ${q(skill)};
            delete from public.upload_sessions where id = ${q(session)};
            delete from public.playbooks where id = ${q(playbook)};
            delete from public.documents where id in (${q(doc)}, ${q(libraryDoc)}, ${q(strangerDoc)});
            delete from public.projects where id = ${q(project)};
        `);
        await stack.cleanup();
    });

    it("gives each collaborator read access to a document's stored versions, and nobody write access", async () => {
        for (const key of [keys.source, keys.pdf, keys.text]) {
            expect(await access(owner, key), key).toBe("read");
            expect(await access(grantedOwner, key), key).toBe("read");
            expect(await access(editor, key), key).toBe("read");
            expect(await access(viewer, key), key).toBe("read");
            expect(await access(stranger, key), key).toBeNull();
            expect(await access(unconfirmed, key), key).toBeNull();
        }
        expect(await access(owner, keys.library)).toBe("read");
        expect(await access(editor, keys.library)).toBeNull();
        expect(await access(stranger, keys.library)).toBeNull();
        // A stored version is never deletable through a user request.
        for (const user of [owner, editor, stranger]) {
            expect(await deletable(user, keys.source)).toBe(false);
        }
    });

    it("loses access the moment a grant is revoked, and grants nothing on an archived project", async () => {
        sql(`delete from public.project_access_grants where project_id = ${q(project)} and email = ${q(viewer.email)}`);
        expect(await access(viewer, keys.source)).toBeNull();
        sql(`insert into public.project_access_grants (project_id, email, role) values (${q(project)}, ${q(viewer.email)}, 'viewer')`);
        expect(await access(viewer, keys.source)).toBe("read");

        sql(`update public.projects set archived_at = now() where id = ${q(project)}`);
        try {
            expect(await access(owner, keys.source)).toBeNull();
            expect(await access(editor, keys.text)).toBeNull();
        } finally {
            sql(`update public.projects set archived_at = null where id = ${q(project)}`);
        }
    });

    it("lets the owning row decide, whatever the key's path claims", async () => {
        // The path names the owner's document; the stranger's version owns it.
        expect(await access(owner, keys.misfiled)).toBeNull();
        expect(await deletable(owner, keys.misfiled)).toBe(false);
        expect(await access(stranger, keys.misfiled)).toBe("read");
        // A soft-deleted version still owns its key, and grants nothing.
        expect(await access(owner, keys.deleted)).toBeNull();
        expect(await deletable(owner, keys.deleted)).toBe(false);
        // Another user's key.
        expect(await access(owner, keys.strangerSource)).toBeNull();
        expect(await access(stranger, keys.strangerSource)).toBe("read");
        // Text of a deleted or unknown version.
        expect(await access(owner, `extracted-text/${deletedVersion}.txt`)).toBeNull();
        expect(await access(owner, `extracted-text/${randomUUID()}.txt`)).toBeNull();
    });

    it("keeps a soft-deleted generated file owned, though its key names the document without dashes", async () => {
        const generatedDoc = randomUUID();
        const key = `generated/${owner.id}/${generatedDoc.replace(/-/g, "")}/generated.docx`;
        sql(`
            insert into public.documents (id, user_id, status) values (${q(generatedDoc)}, ${q(owner.id)}, 'ready');
            insert into public.document_versions (document_id, storage_path, version_number, filename, file_type, deleted_at) values
              (${q(generatedDoc)}, ${q(key)}, 1, 'g.docx', 'docx', now());
        `);
        try {
            expect(await access(owner, key)).toBeNull();
            expect(await deletable(owner, key)).toBe(false);
        } finally {
            sql(`delete from public.documents where id = ${q(generatedDoc)}`);
        }
    });

    it("allows a new document object only in the caller's namespace and only for a document the caller may edit", async () => {
        const fresh = randomUUID();
        const writable = [
            `documents/${owner.id}/${fresh}/source.docx`,
            `documents/${owner.id}/${fresh}/versions/${randomUUID()}.docx`,
            `documents/${owner.id}/${fresh}/edits/${randomUUID().replace(/-/g, "")}.docx`,
            `converted-pdfs/${owner.id}/${fresh}.pdf`,
            `converted-pdfs/${owner.id}/${fresh}/abc123.pdf`,
            `generated/${owner.id}/${"f".repeat(32)}/generated.docx`,
            `documents/${owner.id}/${doc}/versions/${randomUUID()}.docx`,
            `documents/${owner.id}/${doc}/edits/abc.docx`,
        ];
        for (const key of writable) {
            expect(await access(owner, key), key).toBe("write");
            expect(await deletable(owner, key), key).toBe(true);
        }
        // An editor writes new versions of the owner's document under the
        // editor's own id; a viewer, the unconfirmed invitee and a stranger may not.
        const editorKey = `documents/${editor.id}/${doc}/versions/${randomUUID()}.docx`;
        expect(await access(editor, editorKey)).toBe("write");
        expect(await access(grantedOwner, `converted-pdfs/${grantedOwner.id}/${doc}/x.pdf`)).toBe("write");
        expect(await access(viewer, `documents/${viewer.id}/${doc}/versions/x.docx`)).toBeNull();
        expect(await deletable(viewer, `documents/${viewer.id}/${doc}/versions/x.docx`)).toBe(false);
        expect(await access(unconfirmed, `documents/${unconfirmed.id}/${doc}/versions/x.docx`)).toBeNull();
        expect(await access(stranger, `documents/${stranger.id}/${doc}/edits/x.docx`)).toBeNull();
        expect(await access(stranger, `documents/${stranger.id}/${libraryDoc}/source.docx`)).toBeNull();
        // Someone else's namespace, even for a brand-new document.
        expect(await access(stranger, `documents/${owner.id}/${randomUUID()}/source.docx`)).toBeNull();
        expect(await access(editor, `documents/${owner.id}/${doc}/versions/x.docx`)).toBeNull();
        expect(await access(stranger, `generated/${owner.id}/${"f".repeat(32)}/generated.docx`)).toBeNull();
    });

    it("refuses malformed, traversing and unknown keys", async () => {
        const fresh = randomUUID();
        const refused = [
            "",
            "/",
            `documents/${owner.id}/${fresh}/source.docx/`,
            `/documents/${owner.id}/${fresh}/source.docx`,
            `documents//${owner.id}/${fresh}/source.docx`,
            `documents/${owner.id}/${fresh}/../${fresh}/source.docx`,
            `documents/${owner.id}/./${fresh}/source.docx`,
            `playbooks/${owner.id}/imports/../../../documents/${stranger.id}/${strangerDoc}/source.docx`,
            `documents/${owner.id}/${fresh}\\source.docx`,
            `documents/${owner.id}/${fresh}/source.docx\n`,
            `documents/${owner.id}/${fresh}/other.docx`,
            `documents/${owner.id}/${fresh}/source.docx.exe/x`,
            `documents/${owner.id}/not-a-uuid/source.docx`,
            `documents/${owner.id.toUpperCase()}/${fresh}/source.docx`,
            `documents/${owner.id}/${fresh}/versions/../source.docx`,
            `documents/${owner.id}/${fresh}/edits/x.pdf`,
            `generated/${owner.id}/not-hex/generated.docx`,
            `extracted-text/${version}.txt/x`,
            `upload-sessions/${owner.id}/${session}/${randomUUID()}/staging`,
            `workflow-references/${owner.id}/x.docx`,
            `exports/${owner.id}/${randomUUID()}-x.json`,
            `mike-workflows/${skillKey}/${hash}/Other.docx`,
            "courtlistener/opinions/by-cluster/12/../../secret.json",
            "something-else/entirely",
            "x".repeat(1025),
        ];
        for (const key of refused) {
            expect(await access(owner, key), JSON.stringify(key)).toBeNull();
            expect(await deletable(owner, key), JSON.stringify(key)).toBe(false);
        }
        // Even a key a row stores is refused when it is not well formed: on
        // the filesystem driver ".." would leave the document's directory.
        const traversing = `documents/${owner.id}/${doc}/../${libraryDoc}/source.pdf`;
        sql(`insert into public.document_versions (document_id, storage_path, version_number, filename, file_type)
             values (${q(doc)}, ${q(traversing)}, 9, 't.pdf', 'pdf')`);
        try {
            expect(await access(owner, traversing)).toBeNull();
        } finally {
            sql(`delete from public.document_versions where storage_path = ${q(traversing)}`);
        }
    });

    it("gives an upload session's objects to its creator only, writable while the upload is open", async () => {
        expect(await access(owner, keys.staging)).toBe("write");
        expect(await access(owner, keys.sealed)).toBe("read");
        expect(await access(owner, keys.verifyingStaging)).toBe("read");
        expect(await access(owner, keys.verifyingSealed)).toBe("write");
        for (const key of [keys.staging, keys.sealed, keys.verifyingSealed]) {
            expect(await deletable(owner, key)).toBe(true);
            for (const other of [viewer, editor, stranger, unconfirmed]) {
                expect(await access(other, key), key).toBeNull();
                expect(await deletable(other, key), key).toBe(false);
            }
        }
        // Expired, then cancelled: still readable by the creator, never writable.
        sql(`update public.upload_sessions set expires_at = now() - interval '1 minute' where id = ${q(session)}`);
        expect(await access(owner, keys.staging)).toBe("read");
        sql(`update public.upload_sessions set expires_at = now() + interval '30 minutes', status = 'cancelled', cancelled_at = now() where id = ${q(session)}`);
        expect(await access(owner, keys.staging)).toBe("read");
        expect(await access(owner, keys.verifyingSealed)).toBe("read");
        sql(`update public.upload_sessions set status = 'pending_upload', cancelled_at = null where id = ${q(session)}`);
        expect(await access(owner, keys.staging)).toBe("write");
    });

    it("applies the playbook's own role to its objects", async () => {
        // The playbook is the owner's personal one; shares to confirmed
        // addresses give the editor and the viewer their roles.
        sql(`
            insert into public.playbook_shares (playbook_id, shared_by_user_id, shared_with_email, role) values
              (${q(playbook)}, ${q(owner.id)}, ${q(editor.email)}, 'editor'),
              (${q(playbook)}, ${q(owner.id)}, ${q(viewer.email)}, 'viewer');
        `);
        try {
            for (const key of [keys.playbookSource, keys.playbookFile]) {
                expect(await access(owner, key), key).toBe("read");
                expect(await access(editor, key), key).toBe("read");
                expect(await access(viewer, key), key).toBe("read");
                expect(await access(stranger, key), key).toBeNull();
                expect(await deletable(owner, key), key).toBe(false);
            }
            // New source files live under the creator's id; editors may add them.
            const newSource = `playbooks/${owner.id}/${playbook}/sources/${randomUUID()}.docx`;
            expect(await access(owner, newSource)).toBe("write");
            expect(await access(editor, newSource)).toBe("write");
            expect(await deletable(editor, newSource)).toBe(true);
            expect(await access(viewer, newSource)).toBeNull();
            expect(await access(stranger, newSource)).toBeNull();
            expect(await access(editor, `playbooks/${editor.id}/${playbook}/sources/${randomUUID()}.docx`)).toBeNull();
            // A playbook that does not exist yet: only the caller's own id.
            const freshPlaybook = randomUUID();
            expect(await access(stranger, `playbooks/${stranger.id}/${freshPlaybook}/source-a1.docx`)).toBe("write");
            expect(await access(stranger, `playbooks/${owner.id}/${freshPlaybook}/source-a1.docx`)).toBeNull();
            // Staged uploads belong to their minter alone.
            const staged = `playbooks/${owner.id}/source-uploads/${randomUUID()}.pdf`;
            expect(await access(owner, staged)).toBe("write");
            expect(await access(editor, staged)).toBeNull();
            expect(await access(owner, `playbooks/${owner.id}/imports/${randomUUID()}.exe`)).toBeNull();
        } finally {
            sql(`delete from public.playbook_shares where playbook_id = ${q(playbook)}`);
        }
    });

    it("keeps a handed-over playbook's files, still filed under its first creator, readable by its members", async () => {
        // Account deletion hands an organization playbook to a successor
        // (handOverOrgPlaybooks); its stored keys keep the first creator's id.
        const org = randomUUID();
        const book = randomUUID();
        const source = randomUUID();
        const sourceKey = `playbooks/${stranger.id}/${book}/source-attempt1.docx`;
        const fileKey = `playbooks/${stranger.id}/${book}/sources/${source}.pdf`;
        sql(`
            insert into public.organizations (id, name, kind, created_by) values (${q(org)}, 'Handover', 'team', ${q(owner.id)});
            insert into public.org_members (org_id, user_id, role) values (${q(org)}, ${q(owner.id)}, 'owner'), (${q(org)}, ${q(viewer.id)}, 'member');
            insert into public.playbooks (id, user_id, org_id, visibility, name, content_json, source_storage_key) values
              (${q(book)}, ${q(owner.id)}, ${q(org)}, 'organization', 'Handed over', '{}'::jsonb, ${q(sourceKey)});
            insert into public.playbook_sources (id, playbook_id, filename, file_type, storage_key, size_bytes) values
              (${q(source)}, ${q(book)}, 's.pdf', 'pdf', ${q(fileKey)}, 10);
        `);
        try {
            for (const key of [sourceKey, fileKey]) {
                expect(await access(owner, key), key).toBe("read");
                expect(await access(viewer, key), key).toBe("read");
                expect(await access(stranger, key), key).toBeNull();
                expect(await deletable(owner, key), key).toBe(false);
            }
        } finally {
            sql(`
                delete from public.playbooks where id = ${q(book)};
                delete from public.organizations where id = ${q(org)};
            `);
        }
    });

    it("serves active catalog add-on assets to every signed-in user, read only", async () => {
        expect(await access(stranger, keys.asset)).toBe("read");
        expect(await access(unconfirmed, keys.asset)).toBe("read");
        expect(await deletable(stranger, keys.asset)).toBe(false);
        sql(`update public.mike_skills set active = false where id = ${q(skill)}`);
        try {
            expect(await access(stranger, keys.asset)).toBeNull();
        } finally {
            sql(`update public.mike_skills set active = true where id = ${q(skill)}`);
        }
    });

    it("gives an export artifact to the user who requested it", async () => {
        expect(await access(owner, keys.export)).toBe("read");
        expect(await access(stranger, keys.export)).toBeNull();
        expect(await access(owner, keys.strangerExport)).toBeNull();
        expect(await access(stranger, keys.strangerExport)).toBe("read");
        expect(await deletable(owner, keys.export)).toBe(false);
        sql(`update public.db_jobs set status = 'running' where id = ${q(exportJob)}`);
        try {
            expect(await access(owner, keys.export)).toBeNull();
        } finally {
            sql(`update public.db_jobs set status = 'done' where id = ${q(exportJob)}`);
        }
        // An organisation audit export needs admin rights in that organisation.
        sql(`update public.db_jobs set payload = payload || jsonb_build_object('query', jsonb_build_object('orgId', ${q(randomUUID())})) where id = ${q(exportJob)}`);
        try {
            expect(await access(owner, keys.export)).toBeNull();
        } finally {
            sql(`update public.db_jobs set payload = jsonb_build_object('userId', ${q(owner.id)}) where id = ${q(exportJob)}`);
        }
    });

    it("lets every signed-in user read the public court-opinion dataset, and nothing near it", async () => {
        expect(await access(stranger, "courtlistener/opinions/by-cluster/123/456.json")).toBe("read");
        expect(await deletable(stranger, "courtlistener/opinions/by-cluster/123/456.json")).toBe(false);
        expect(await access(stranger, "courtlistener/opinions/by-cluster/abc/456.json")).toBeNull();
        expect(await access(stranger, "courtlistener/opinions/by-cluster/123/456.txt")).toBeNull();
    });

    it("answers for many keys at once with the same verdicts", async () => {
        const list = [keys.source, keys.strangerSource, keys.staging, "bad//key"];
        const { data, error } = await owner.db.rpc("storage_objects_access", { p_keys: list });
        expect(error).toBeNull();
        const verdicts = new Map((data as Array<{ key: string; access: Access }>).map((row) => [row.key, row.access]));
        expect(verdicts.get(keys.source)).toBe("read");
        expect(verdicts.get(keys.strangerSource)).toBeNull();
        expect(verdicts.get(keys.staging)).toBe("write");
        expect(verdicts.get("bad//key")).toBeNull();
        const tooMany = await owner.db.rpc("storage_objects_access", {
            p_keys: Array.from({ length: 1001 }, (_, i) => `k/${i}`),
        });
        expect(tooMany.error?.code).toBe("22023");
    });

    it("answers nothing to a caller with no user and refuses a request without the gate", async () => {
        const direct = await owner.direct.rpc("storage_object_access", { p_key: keys.source });
        expect(direct.data).toBeNull();
        expect(direct.error?.code).toBe("42501");
        const service = await stack.admin.rpc("storage_object_access", { p_key: keys.source });
        expect(service.error).toBeNull();
        expect(service.data).toBeNull();
    });

    it("exposes exactly the three entry points to signed-in users and none to anon", () => {
        const rows = sql(`
            select p.proname || ':' || has_function_privilege('authenticated', p.oid, 'execute')
                   || ':' || has_function_privilege('anon', p.oid, 'execute')
                   || ':' || p.prosecdef || ':' || coalesce(array_to_string(p.proconfig, ','), '')
            from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where (n.nspname = 'public' and p.proname in ('storage_object_access', 'storage_object_deletable', 'storage_objects_access'))
               or (n.nspname = 'authz' and p.proname in ('storage_object_verdict', 'storage_playbook_role', 'storage_key_is_well_formed'))
            order by 1
        `).split("\n");
        expect(rows).toEqual([
            "storage_key_is_well_formed:false:false:false:search_path=\"\"",
            "storage_object_access:true:false:true:search_path=\"\"",
            "storage_object_deletable:true:false:true:search_path=\"\"",
            "storage_object_verdict:false:false:true:search_path=\"\"",
            "storage_objects_access:true:false:true:search_path=\"\"",
            "storage_playbook_role:false:false:true:search_path=\"\"",
        ]);
    });
});
