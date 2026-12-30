import { randomUUID } from "node:crypto";
import type { Db } from "../../lib/supabase";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    createRlsStack,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
    asDb,
} from "../helpers/rlsStack";
import { startUserExport } from "../../application/exports/requestExport";
import {
    deleteAllUserLibrary,
    deleteAllUserPlaybooks,
    deleteAllUserSkills,
} from "../../application/accounts/dataCleanup";
import { deletePlaybook, deletePlaybookRun } from "../../modules/playbooks/playbooks.service";
import { deleteUserWorkspaceData } from "../../application/accounts/clearAccountData";
import { deleteOrgData } from "../../application/organizations/purgeContent";

// Settings > Privacy & Data for every feature, for an account whose requests
// act as the account (DB_ACCESS_MODE=user, migrations 20261218_13 and
// 20261218_24): the per-feature exports and "Export all" queue through
// enqueue_job, each bulk delete runs under row-level security, deleting only
// what the account could delete one item at a time, takes the export files
// that copy what it deleted, and stops running playbook work before deleting
// it. Runs against a real stack; see scripts/test-stack.sh.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

const content = { name: "Rules", rules: [], topics: [] };

maybeDescribe("Privacy & Data for every feature, as the signed-in user", () => {
    let stack: RlsStack;
    let alice: RlsUser; // the account clearing its data; a member of the firm
    let bob: RlsUser; // a colleague whose project and playbook alice uses
    let olga: RlsUser; // the firm's owner
    const org = randomUUID();
    const previousMode = process.env.DB_ACCESS_MODE;

    const admin = () => stack.admin;
    async function seed(table: string, rows: Record<string, unknown>[]) {
        const { error } = await admin().from(table).insert(rows);
        if (error) throw new Error(`${table}: ${error.message}`);
    }
    async function remaining(table: string, ids: string[]) {
        const { data, error } = await admin().from(table).select("id").in("id", ids);
        if (error) throw error;
        return ((data ?? []) as { id: string }[]).map((row) => row.id).sort();
    }
    const playbook = (id: string, userId: string, orgId: string | null) => ({
        id,
        user_id: userId,
        org_id: orgId,
        visibility: "private",
        name: `book-${id.slice(0, 6)}`,
        description: "",
        content_json: content,
    });
    const run = (id: string, playbookId: string, userId: string, status = "completed") => ({
        id,
        playbook_id: playbookId,
        user_id: userId,
        content_json: content,
        model: "synthetic",
        review_mode: "strict",
        status,
        started_at: new Date().toISOString(),
    });
    const attempt = (id: string, userId: string, status: string) => ({
        id,
        user_id: userId,
        filename: "guide.docx",
        model: "synthetic",
        status,
        stage: "validating_file",
        started_at: new Date().toISOString(),
    });

    beforeAll(async () => {
        // Shared code asks requestsActAsUser(); outside a request that is
        // the process's mode, so these calls take the user-mode paths.
        process.env.DB_ACCESS_MODE = "user";
        stack = createRlsStack();
        [alice, bob, olga] = await Promise.all(
            ["alice", "bob", "olga"].map((label) => stack.createUser(label)),
        );
        await seed("organizations", [
            { id: org, name: "Firm", created_by: olga.id, kind: "team", allow_member_exports: true },
        ]);
        await seed("org_members", [
            { org_id: org, user_id: olga.id, role: "owner" },
            { org_id: org, user_id: alice.id, role: "member" },
        ]);
    }, 120_000);

    afterAll(async () => {
        if (previousMode === undefined) delete process.env.DB_ACCESS_MODE;
        else process.env.DB_ACCESS_MODE = previousMode;
        sql(`delete from public.db_jobs where requested_by in ('${alice.id}', '${bob.id}', '${olga.id}')`);
        await admin().from("organizations").delete().eq("id", org);
        await stack?.cleanup();
    });

    // -----------------------------------------------------------------------
    // Exports
    // -----------------------------------------------------------------------

    describe("per-feature exports", () => {
        const TYPES = ["projects", "library", "playbooks", "skills", "everything-zip"] as const;

        it.each(TYPES)("queues a %s export in Personal and in the firm, keyed per workspace", async (type) => {
            const queued: string[] = [];
            try {
                for (const orgId of [null, org]) {
                    const payload = {
                        userId: alice.id,
                        userEmail: alice.email,
                        type,
                        ...(orgId ? { orgId } : {}),
                    };
                    const first = await startUserExport(alice.db as Db, { userId: alice.id, type, payload });
                    expect(first.ok ? null : first.detail).toBeNull();
                    if (!first.ok) return;
                    queued.push(first.exportId);
                    expect(
                        sql(`select dedupe_key from public.db_jobs where id = '${first.exportId}'`),
                    ).toBe(`export:${alice.id}:${type}:${orgId ?? "personal"}`);
                    // A retry reattaches to the live build.
                    const again = await startUserExport(alice.db as Db, { userId: alice.id, type, payload: { ...payload } });
                    expect(again.ok && again.exportId).toBe(first.exportId);
                }
            } finally {
                for (const id of queued)
                    sql(`update public.db_jobs set status = 'failed', finished_at = now() where id = '${id}'`);
            }
        });

        it("refuses a member's export where the owners do not allow member exports", async () => {
            sql(`update public.organizations set allow_member_exports = false where id = '${org}'`);
            try {
                const payload = { userId: alice.id, userEmail: alice.email, type: "skills", orgId: org };
                const result = await startUserExport(alice.db as Db, { userId: alice.id, type: "skills", payload });
                expect(result.ok).toBe(false);
            } finally {
                sql(`update public.organizations set allow_member_exports = true where id = '${org}'`);
            }
        });
    });

    // -----------------------------------------------------------------------
    // Bulk deletes
    // -----------------------------------------------------------------------

    it("deletes alice's Personal library and folders, and nothing that is not the library's", async () => {
        const [file, template, firmFile, projectDoc, folder, firmFolder, project] =
            Array.from({ length: 7 }, () => randomUUID());
        await seed("projects", [{ id: project, user_id: alice.id, name: "Matter" }]);
        await seed("library_folders", [
            { id: folder, user_id: alice.id, name: "Folder", library_kind: "file" },
            { id: firmFolder, user_id: alice.id, org_id: org, name: "Firm folder", library_kind: "file" },
        ]);
        await seed("documents", [
            { id: file, user_id: alice.id, library_kind: "file", library_folder_id: folder },
            { id: template, user_id: alice.id, library_kind: "template" },
            { id: firmFile, user_id: alice.id, org_id: org, library_kind: "file" },
            { id: projectDoc, user_id: alice.id, project_id: project, library_kind: "file" },
        ]);

        await expect(deleteAllUserLibrary(asDb(alice.db), alice.id, null)).resolves.toEqual({
            deleted: 2,
            kept: 0,
        });
        expect(await remaining("documents", [file, template, firmFile, projectDoc])).toEqual(
            [firmFile, projectDoc].sort(),
        );
        expect(await remaining("library_folders", [folder, firmFolder])).toEqual([firmFolder]);
        await admin().from("projects").delete().eq("id", project);
        await admin().from("documents").delete().eq("id", firmFile);
    });

    it("deletes the skills alice created, never a colleague's shared with her", async () => {
        const [mine, firm, bobs] = [randomUUID(), randomUUID(), randomUUID()];
        await seed("skills", [
            { id: mine, user_id: alice.id, title: "Mine", type: "assistant" },
            { id: firm, user_id: alice.id, org_id: org, title: "Firm", type: "assistant" },
            { id: bobs, user_id: bob.id, title: "Bob's", type: "assistant" },
        ]);
        await seed("skill_shares", [
            { skill_id: bobs, shared_by_user_id: bob.id, shared_with_email: alice.email, role: "owner" },
        ]);

        await expect(
            deleteAllUserSkills(alice.db as Db, alice.id, null, alice.email),
        ).resolves.toEqual({ deleted: 1, kept: 0 });
        expect(await remaining("skills", [mine, firm, bobs])).toEqual([firm, bobs].sort());

        await expect(
            deleteAllUserSkills(alice.db as Db, alice.id, org, alice.email),
        ).resolves.toEqual({ deleted: 1, kept: 0 });
        expect(await remaining("skills", [firm, bobs])).toEqual([bobs]);
        await admin().from("skills").delete().eq("id", bobs);
    });

    it("deletes alice's playbooks, her reviews and imports, stopping a review and an import still running", async () => {
        const [own, bobs, ownRun, doneRun, liveRun, done, running] =
            Array.from({ length: 7 }, () => randomUUID());
        await seed("playbooks", [playbook(own, alice.id, null), playbook(bobs, bob.id, null)]);
        await seed("playbook_shares", [
            { playbook_id: bobs, shared_by_user_id: bob.id, shared_with_email: alice.email, role: "viewer" },
        ]);
        await seed("playbook_runs", [
            run(ownRun, own, alice.id),
            run(doneRun, bobs, alice.id),
            run(liveRun, bobs, alice.id, "running"),
        ]);
        // The review is being worked on; the import waits for a worker.
        sql(
            `insert into public.db_jobs (kind, payload, dedupe_key, status, claimed_at, requested_by) values
             ('playbook.review', '{}'::jsonb, 'playbook.review:${liveRun}', 'running', now(), '${alice.id}'),
             ('playbook.import', '{}'::jsonb, 'playbook.import:${running}', 'pending', null, '${alice.id}')`,
        );
        await seed("playbook_imports", [attempt(done, alice.id, "completed"), attempt(running, alice.id, "running")]);

        try {
            await expect(
                deleteAllUserPlaybooks(alice.db as Db, alice.id, null, alice.email),
            ).resolves.toEqual({ deleted: 3, kept: 0 });
            expect(await remaining("playbooks", [own, bobs])).toEqual([bobs]);
            expect(await remaining("playbook_runs", [ownRun, doneRun, liveRun])).toEqual([]);
            expect(await remaining("playbook_imports", [done, running])).toEqual([]);
            // The running job is told to stop; the waiting one never starts.
            expect(
                sql(`select payload ->> 'canceled' from public.db_jobs where dedupe_key = 'playbook.review:${liveRun}'`),
            ).toBe("true");
            expect(
                sql(`select count(*) from public.db_jobs where dedupe_key = 'playbook.import:${running}'`),
            ).toBe("0");
            // The review's worker, finishing anyway, records nothing.
            const late = await admin().rpc("publish_playbook_review", {
                p_run_id: liveRun, p_user_id: alice.id, p_summary: "late", p_findings: [],
                p_document_id: null, p_expected_version_id: null, p_expected_storage_path: null,
                p_version: null, p_edits: [],
            });
            expect(late.error).toBeNull();
            expect((late.data as { disposition: string }).disposition).toBe("missing");
            expect(await remaining("playbook_runs", [liveRun])).toEqual([]);
        } finally {
            sql(`delete from public.db_jobs where dedupe_key in ('playbook.review:${liveRun}', 'playbook.import:${running}')`);
            await admin().from("playbooks").delete().eq("id", bobs);
        }
    });

    it("stops a running review before deleting its playbook or the run alone", async () => {
        const [book, bobsRun, aliceRun, other, otherRun] = Array.from({ length: 5 }, () => randomUUID());
        await seed("playbooks", [playbook(book, alice.id, null), playbook(other, alice.id, null)]);
        await seed("playbook_shares", [
            { playbook_id: book, shared_by_user_id: alice.id, shared_with_email: bob.email, role: "viewer" },
        ]);
        await seed("playbook_runs", [
            run(bobsRun, book, bob.id, "running"),
            run(aliceRun, book, alice.id, "running"),
            run(otherRun, other, alice.id, "running"),
        ]);
        sql(
            `insert into public.db_jobs (kind, payload, dedupe_key, status, requested_by) values
             ('playbook.review', '{}'::jsonb, 'playbook.review:${bobsRun}', 'pending', '${bob.id}'),
             ('playbook.review', '{}'::jsonb, 'playbook.review:${aliceRun}', 'pending', '${alice.id}'),
             ('playbook.review', '{}'::jsonb, 'playbook.review:${otherRun}', 'pending', '${alice.id}')`,
        );
        const live = () =>
            sql(
                `select coalesce(string_agg(dedupe_key, ',' order by dedupe_key), '') from public.db_jobs
                  where dedupe_key in ('playbook.review:${bobsRun}', 'playbook.review:${aliceRun}', 'playbook.review:${otherRun}')`,
            );
        try {
            // The single run delete, on alice's own run.
            await deletePlaybookRun(alice.id, otherRun, alice.db as Db, alice.email);
            expect(await remaining("playbook_runs", [otherRun])).toEqual([]);
            // bob, a viewer of the playbook, cannot stop alice's review, and
            // cannot delete her playbook.
            const refused = await bob.db.rpc("cancel_playbook_work", {
                p_actor_id: bob.id, p_run_ids: [aliceRun], p_import_ids: [], p_playbook_ids: [book],
            });
            expect(refused.error).toBeNull();
            expect(refused.data).toBe(0);
            await expect(deletePlaybook(bob.id, book, bob.db as Db, bob.email)).rejects.toMatchObject({ status: 403 });
            expect(live()).toContain(`playbook.review:${aliceRun}`);
            // Nor may anyone cancel as another account.
            const impostor = await bob.db.rpc("cancel_playbook_work", {
                p_actor_id: alice.id, p_run_ids: [aliceRun], p_import_ids: [],
            });
            expect(impostor.error?.code).toBe("42501");

            // alice, its owner, deletes it: every review running with it,
            // bob's too (which she cannot read), stops first.
            await deletePlaybook(alice.id, book, alice.db as Db, alice.email);
            expect(await remaining("playbooks", [book])).toEqual([]);
            expect(await remaining("playbook_runs", [bobsRun, aliceRun])).toEqual([]);
            expect(live()).toBe("");
        } finally {
            sql(`delete from public.db_jobs where dedupe_key like 'playbook.review:%' and requested_by in ('${alice.id}', '${bob.id}')`);
            await admin().from("playbooks").delete().in("id", [book, other]);
        }
    });

    it("deletes her own import still compiling through the API, never anyone else's", async () => {
        const [running, bobs] = [randomUUID(), randomUUID()];
        await seed("playbook_imports", [attempt(running, alice.id, "running"), attempt(bobs, bob.id, "failed")]);
        try {
            const { data } = await alice.db.from("playbook_imports").delete().in("id", [running, bobs]).select("id");
            expect(data).toEqual([{ id: running }]);
            expect(await remaining("playbook_imports", [running, bobs])).toEqual([bobs]);
        } finally {
            await admin().from("playbook_imports").delete().in("id", [running, bobs]);
        }
    });

    it("takes the export files that copy what a delete removed, and stops one still being built", async () => {
        const jobs = Array.from({ length: 5 }, () => randomUUID());
        const [chatsDone, archive, building, waiting, firmAccount] = jobs;
        const exportJob = (id: string, type: string, status: string, result: unknown, orgId: string | null = null) =>
            `('${id}', 'export.build', '${JSON.stringify({ userId: alice.id, type, ...(orgId ? { orgId } : {}) })}'::jsonb,
              '${status}', ${result ? `'${JSON.stringify(result)}'::jsonb` : "null"}, '${alice.id}')`;
        const partKeys = [1, 2].map((n) => `exports/${alice.id}/${archive}-part-${n}.zip`);
        sql(
            `insert into public.db_jobs (id, kind, payload, status, result, requested_by) values
             ${exportJob(chatsDone, "chats", "done", { storage_path: `exports/${alice.id}/${chatsDone}-chats.json` })},
             ${exportJob(archive, "everything-zip", "done", {
                 storage_path: partKeys[0],
                 parts: partKeys.map((key, i) => ({ part: i + 1, storage_path: key })),
             })},
             ${exportJob(building, "account", "running", null)},
             ${exportJob(waiting, "playbooks", "pending", null)},
             ${exportJob(firmAccount, "account", "done", { storage_path: `exports/${alice.id}/${firmAccount}-account.json` }, org)}`,
        );
        try {
            // alice may download every part of her archive, and nobody else may.
            for (const key of partKeys) {
                const mine = await alice.db.rpc("storage_object_access", { p_key: key });
                expect(mine.data).toBe("read");
                const theirs = await bob.db.rpc("storage_object_access", { p_key: key });
                expect(theirs.data).not.toBe("read");
            }
            // Nobody deletes another account's exports.
            const impostor = await bob.db.rpc("delete_own_exports", { p_actor_id: alice.id, p_org_id: null, p_types: null });
            expect(impostor.error?.code).toBe("42501");

            const before = Number(sql(`select count(*) from public.db_jobs where kind = 'storage.cleanup'`));
            const result = await deleteUserWorkspaceData(alice.db as Db, alice.id, alice.email, null);
            // Four of these (and any earlier test's exports of Personal).
            expect(result).toMatchObject({ ok: true, exports: { kept: 0 } });
            expect(result.ok && result.exports.deleted).toBeGreaterThanOrEqual(4);
            expect(await remaining("db_jobs", jobs)).toEqual([building, firmAccount].sort());
            expect(sql(`select payload ->> 'canceled' from public.db_jobs where id = '${building}'`)).toBe("true");
            const queued = JSON.parse(
                sql(`select coalesce(jsonb_agg(k), '[]'::jsonb) from public.db_jobs j,
                       jsonb_array_elements_text(j.payload -> 'keys') k
                      where j.kind = 'storage.cleanup' and k like 'exports/${alice.id}/%'`),
            ) as string[];
            expect(queued.sort()).toEqual([`exports/${alice.id}/${chatsDone}-chats.json`, ...partKeys].sort());
            expect(Number(sql(`select count(*) from public.db_jobs where kind = 'storage.cleanup'`))).toBeGreaterThan(before);
        } finally {
            sql(`delete from public.db_jobs where id in (${jobs.map((id) => `'${id}'`).join(", ")})`);
            sql(`delete from public.db_jobs where kind = 'storage.cleanup' and payload::text like '%exports/${alice.id}/%'`);
        }
    });

    it("Delete all data clears Personal, keeping a chat alice can only view and saying so", async () => {
        const [project, ownChat, viewerChat, ownProject, file, skill, book] =
            Array.from({ length: 7 }, () => randomUUID());
        await seed("projects", [
            { id: project, user_id: bob.id, name: "Bob's matter" },
            { id: ownProject, user_id: alice.id, name: "Alice's matter" },
        ]);
        await seed("project_access_grants", [
            { project_id: project, email: alice.email.toLowerCase(), role: "viewer", created_by: bob.id },
        ]);
        await seed("chats", [
            { id: ownChat, user_id: alice.id, title: "Mine" },
            { id: viewerChat, user_id: alice.id, project_id: project, title: "In Bob's matter" },
        ]);
        await seed("documents", [{ id: file, user_id: alice.id, library_kind: "file" }]);
        await seed("skills", [{ id: skill, user_id: alice.id, title: "Mine", type: "assistant" }]);
        await seed("playbooks", [playbook(book, alice.id, null)]);

        try {
            const result = await deleteUserWorkspaceData(alice.db as Db, alice.id, alice.email, null);
            expect(result).toMatchObject({
                ok: true,
                projects: { deleted: 1, kept: 0 },
                chats: { deleted: 1, kept: 1 },
                library: { deleted: 1, kept: 0 },
                playbooks: { deleted: 1, kept: 0 },
                skills: { deleted: 1, kept: 0 },
            });
            expect(await remaining("chats", [ownChat, viewerChat])).toEqual([viewerChat]);
            expect(await remaining("projects", [project, ownProject])).toEqual([project]);
            expect(await remaining("documents", [file])).toEqual([]);
            expect(await remaining("skills", [skill])).toEqual([]);
            expect(await remaining("playbooks", [book])).toEqual([]);
        } finally {
            await admin().from("projects").delete().eq("id", project);
        }
    });

    // -----------------------------------------------------------------------
    // Organization purges
    // -----------------------------------------------------------------------

    it("lets the firm's owner purge its playbooks, stopping a member's running review and import first", async () => {
        const [book, liveRun, compiling] = Array.from({ length: 3 }, () => randomUUID());
        await seed("playbooks", [playbook(book, alice.id, org)]);
        await seed("playbook_runs", [run(liveRun, book, alice.id, "running")]);
        await seed("playbook_imports", [{ ...attempt(compiling, alice.id, "running"), org_id: org }]);
        sql(
            `insert into public.db_jobs (kind, payload, dedupe_key, status, requested_by) values
             ('playbook.review', '{}'::jsonb, 'playbook.review:${liveRun}', 'pending', '${alice.id}'),
             ('playbook.import', '{}'::jsonb, 'playbook.import:${compiling}', 'pending', '${alice.id}')`,
        );
        try {
            const refused = await alice.db.rpc("purge_org_playbooks", { p_org_id: org, p_user_id: alice.id });
            expect(refused.error?.code).toBe("42501");
            expect(await deleteOrgData(olga.db as Db, { userId: olga.id, orgId: org, kind: "playbooks" })).toEqual({ ok: true });
            expect(await remaining("playbooks", [book])).toEqual([]);
            expect(await remaining("playbook_imports", [compiling])).toEqual([]);
            expect(
                sql(`select count(*) from public.db_jobs where dedupe_key in ('playbook.review:${liveRun}', 'playbook.import:${compiling}')`),
            ).toBe("0");
        } finally {
            sql(`delete from public.db_jobs where dedupe_key in ('playbook.review:${liveRun}', 'playbook.import:${compiling}')`);
            await admin().from("playbooks").delete().eq("id", book);
        }
    });

    it("lets the firm's owner purge every member's library and skills, and nobody else", async () => {
        const [file, folder, skill, asset, projectDoc, project] =
            Array.from({ length: 6 }, () => randomUUID());
        await seed("projects", [{ id: project, user_id: alice.id, org_id: org, name: "Firm matter" }]);
        await seed("library_folders", [
            { id: folder, user_id: alice.id, org_id: org, name: "Firm folder", library_kind: "file" },
        ]);
        await seed("skills", [{ id: skill, user_id: alice.id, org_id: org, title: "Private", type: "assistant" }]);
        await seed("documents", [
            { id: file, user_id: alice.id, org_id: org, library_kind: "file" },
            { id: asset, user_id: alice.id, org_id: org, skill_id: skill, library_kind: "skill_asset" },
            { id: projectDoc, user_id: alice.id, org_id: org, project_id: project, library_kind: "file" },
        ]);

        try {
            for (const fn of ["purge_org_library", "purge_org_skills"]) {
                const refused = await alice.db.rpc(fn, { p_org_id: org, p_actor_id: alice.id });
                expect(refused.error?.code).toBe("42501");
            }
            expect(await remaining("documents", [file, asset])).toEqual([file, asset].sort());

            // alice's private work is invisible to olga's own session, so
            // each purge goes through its owner-only function.
            for (const kind of ["library", "skills"] as const) {
                const done = await deleteOrgData(olga.db as Db, { userId: olga.id, orgId: org, kind });
                expect(done).toEqual({ ok: true });
            }
            expect(await remaining("documents", [file, asset, projectDoc])).toEqual([projectDoc]);
            expect(await remaining("library_folders", [folder])).toEqual([]);
            expect(await remaining("skills", [skill])).toEqual([]);
        } finally {
            await admin().from("projects").delete().eq("id", project);
        }
    });
});
