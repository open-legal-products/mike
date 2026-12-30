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

// Projects as the signed-in user (migration 20261229_14_rls_projects.sql).
//
// Every case below acts through `user.db`, the client the backend uses in
// DB_ACCESS_MODE=user, and reads the outcome back with the secret key. The
// cast: a personal project shared by email at each role, an organization
// with an owner, an admin, members, per-member overrides (including a deny),
// a public project, a member's private project, a project whose creator has
// left (ownerless), an archived project, a deleted organization, a removed
// member, a revoked grant, a stranger, and an account whose address matches a
// grant but is not confirmed.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

type Row = Record<string, unknown>;

maybeDescribe("projects under row-level security", () => {
    let stack: RlsStack;
    const u: Record<string, RlsUser> = {};
    const p: Record<string, string> = {};
    const f: Record<string, string> = {};
    let orgId = "";
    let deadOrgId = "";
    const doc: Record<string, string> = {};

    const admin = () => stack.admin;
    const must = async <T>(
        query: PromiseLike<{ data: T; error: { message?: string } | null }>,
    ): Promise<T> => {
        const { data, error } = await query;
        if (error) throw new Error(error.message ?? JSON.stringify(error));
        return data;
    };
    // One row at a time: rows of one insert that name different columns would
    // get null, not the default, in the columns they leave out.
    const seed = async <T = Row>(table: string, rows: Row[], columns?: string): Promise<{ data: T[]; error: null }> => {
        const made: T[] = [];
        for (const row of rows) {
            const insert = admin().from(table).insert(row);
            made.push(...(((await must(columns ? insert.select(columns) : insert)) as unknown as T[] | null) ?? []));
        }
        return { data: made, error: null };
    };
    const projectRow = async (id: string) =>
        (await must(admin().from("projects").select("*").eq("id", id).maybeSingle())) as Row | null;
    const visibleIds = async (user: RlsUser, table = "projects", column = "id") => {
        const { data, error } = await user.db.from(table).select(column);
        expect(error).toBeNull();
        return ((data ?? []) as unknown as Row[]).map((row) => row[column] as string).sort();
    };
    const sorted = (ids: string[]) => [...ids].sort();

    beforeAll(async () => {
        stack = createRlsStack();
        const names = [
            "alice", "viewerG", "editorG", "ownerG", "stranger",
            "orgOwner", "orgAdmin", "member1", "member2", "denied",
            "ovViewer", "ovEditor", "ovOwner", "former", "leaver", "deadOrgUser",
        ];
        for (const name of names) u[name] = await stack.createUser(name.toLowerCase());
        u.unconfirmed = await stack.createUser("unconfirmed", { confirmed: false });

        const orgs = (await must(
            seed("organizations", [
                { name: "RLS Projects Firm", kind: "team", created_by: u.orgOwner.id },
                { name: "RLS Projects Gone", kind: "team", created_by: u.deadOrgUser.id },
            ], "id"),
        )) as { id: string }[];
        orgId = orgs[0].id;
        deadOrgId = orgs[1].id;
        await must(seed("org_members", [
            { org_id: orgId, user_id: u.orgOwner.id, role: "owner" },
            { org_id: orgId, user_id: u.orgAdmin.id, role: "admin", can_access_private_content: true },
            ...["member1", "member2", "denied", "ovViewer", "ovEditor", "ovOwner", "former"].map((name) => ({
                org_id: orgId, user_id: u[name].id, role: "member",
            })),
            { org_id: deadOrgId, user_id: u.deadOrgUser.id, role: "owner" },
        ]));

        const projects = (await must(
            seed("projects", [
                { user_id: u.alice.id, name: "Alice shared matter", practice: "Tax" },
                { user_id: u.alice.id, name: "Alice private matter", practice: "IP" },
                { user_id: u.member1.id, org_id: orgId, name: "Member private", visibility: "private" },
                { user_id: u.member1.id, org_id: orgId, name: "Firm public", visibility: "organization", cm_number: "CM-1" },
                { user_id: u.leaver.id, org_id: orgId, name: "Ownerless", visibility: "private" },
                { user_id: u.member1.id, org_id: orgId, name: "Archived", visibility: "private" },
                { user_id: u.deadOrgUser.id, org_id: deadOrgId, name: "Dead org project", visibility: "organization" },
                { user_id: u.alice.id, name: "Alice revoked share" },
            ], "id, name"),
        )) as { id: string; name: string }[];
        const byName = (name: string) => projects.find((row) => row.name === name)!.id;
        p.shared = byName("Alice shared matter");
        p.alicePrivate = byName("Alice private matter");
        p.memberPrivate = byName("Member private");
        p.public = byName("Firm public");
        p.ownerless = byName("Ownerless");
        p.archived = byName("Archived");
        p.deadOrg = byName("Dead org project");
        p.revoked = byName("Alice revoked share");

        await must(admin().from("project_access_grants").insert([
            { project_id: p.shared, email: u.viewerG.email, role: "viewer", created_by: u.alice.id },
            { project_id: p.shared, email: u.editorG.email, role: "editor", created_by: u.alice.id },
            { project_id: p.shared, email: u.ownerG.email, role: "owner", created_by: u.alice.id },
            { project_id: p.shared, email: u.unconfirmed.email, role: "owner", created_by: u.alice.id },
            { project_id: p.revoked, email: u.viewerG.email, role: "editor", created_by: u.alice.id },
        ]));
        await must(admin().from("project_org_access_overrides").insert([
            { project_id: p.memberPrivate, org_id: orgId, user_id: u.ovViewer.id, role: "viewer", assigned_by: u.member1.id },
            { project_id: p.memberPrivate, org_id: orgId, user_id: u.ovEditor.id, role: "editor", assigned_by: u.member1.id },
            { project_id: p.memberPrivate, org_id: orgId, user_id: u.ovOwner.id, role: "owner", assigned_by: u.member1.id },
            { project_id: p.memberPrivate, org_id: orgId, user_id: u.former.id, role: "editor", assigned_by: u.member1.id },
            { project_id: p.public, org_id: orgId, user_id: u.denied.id, role: "deny", assigned_by: u.member1.id },
        ]));
        // The admin opened the ownerless project on the record (audited
        // private access): a viewer there.
        await must(admin().from("org_private_content_access").insert({
            org_id: orgId, user_id: u.orgAdmin.id, kind: "project", item_id: p.ownerless,
        }));
        // Archive one project, delete one organization, remove one member.
        await must(admin().from("projects").update({ archived_at: new Date().toISOString() }).eq("id", p.archived));
        sql(`update public.organizations set deleted_at = now(), purge_after = now() + interval '30 days' where id = '${deadOrgId}'`);
        await must(admin().from("org_members").delete().eq("org_id", orgId).eq("user_id", u.former.id));

        const folders = (await must(
            seed("project_subfolders", [
                { project_id: p.shared, user_id: u.alice.id, name: "Pleadings" },
                { project_id: p.memberPrivate, user_id: u.member1.id, name: "Private folder" },
                { project_id: p.public, user_id: u.member1.id, name: "Public folder" },
                { project_id: p.archived, user_id: u.member1.id, name: "Archived folder" },
            ], "id, name"),
        )) as { id: string; name: string }[];
        f.shared = folders.find((row) => row.name === "Pleadings")!.id;
        f.memberPrivate = folders.find((row) => row.name === "Private folder")!.id;
        f.public = folders.find((row) => row.name === "Public folder")!.id;
        f.archived = folders.find((row) => row.name === "Archived folder")!.id;
        const child = (await must(
            admin().from("project_subfolders").insert({
                project_id: p.shared, user_id: u.alice.id, name: "Drafts", parent_folder_id: f.shared,
            }).select("id").single(),
        )) as { id: string };
        f.sharedChild = child.id;
    }, 120_000);

    afterAll(async () => {
        if (!stack) return;
        const ids = Object.values(p);
        if (ids.length) await admin().from("projects").delete().in("id", ids);
        await admin().from("projects").delete().in("org_id", [orgId, deadOrgId].filter(Boolean));
        for (const user of Object.values(u)) {
            await admin().from("projects").delete().eq("user_id", user.id);
        }
        if (orgId) await admin().from("organizations").delete().in("id", [orgId, deadOrgId]);
        await stack.cleanup();
    }, 120_000);

    // -----------------------------------------------------------------
    // projects: select
    // -----------------------------------------------------------------

    describe("projects: who sees what", () => {
        it("an unfiltered read returns exactly the projects each person can open", async () => {
            const expected: Record<string, string[]> = {
                alice: [p.shared, p.alicePrivate, p.revoked],
                viewerG: [p.shared, p.revoked],
                editorG: [p.shared],
                ownerG: [p.shared],
                unconfirmed: [],
                stranger: [],
                // Org owners own what is public and what has no owner left,
                // never a member's private project.
                orgOwner: [p.public, p.ownerless],
                // An admin is an ordinary member, plus what they opened.
                orgAdmin: [p.public, p.ownerless],
                member1: [p.memberPrivate, p.public],
                member2: [p.public],
                denied: [],
                ovViewer: [p.memberPrivate, p.public],
                ovEditor: [p.memberPrivate, p.public],
                ovOwner: [p.memberPrivate, p.public],
                former: [],
                leaver: [],
                deadOrgUser: [],
            };
            for (const [name, ids] of Object.entries(expected)) {
                expect({ name, ids: await visibleIds(u[name]) }).toEqual({ name, ids: sorted(ids) });
            }
        });

        it("reading another person's project by id returns nothing", async () => {
            for (const [name, id] of [
                ["stranger", p.shared], ["member2", p.memberPrivate], ["orgOwner", p.memberPrivate],
                ["denied", p.public], ["alice", p.public], ["unconfirmed", p.shared],
            ] as const) {
                const { data, error } = await u[name].db.from("projects").select("*").eq("id", id);
                expect({ name, error, rows: data?.length }).toEqual({ name, error: null, rows: 0 });
            }
        });

        it("an archived project and a deleted organization's project grant nothing, even to their creators", async () => {
            expect(await visibleIds(u.member1)).not.toContain(p.archived);
            expect((await outcome(u.member1.db.from("projects").select("id").eq("id", p.archived))).rows).toBe(0);
            expect((await outcome(u.deadOrgUser.db.from("projects").select("id").eq("id", p.deadOrg))).rows).toBe(0);
            expect((await outcome(u.orgOwner.db.from("projects").select("id").eq("id", p.archived))).rows).toBe(0);
        });

        it("a creator who left the organization no longer sees the project", async () => {
            expect((await outcome(u.leaver.db.from("projects").select("id").eq("id", p.ownerless))).rows).toBe(0);
        });
    });

    // -----------------------------------------------------------------
    // projects: insert / update / delete
    // -----------------------------------------------------------------

    describe("projects: writes", () => {
        it("nobody inserts a project directly, not even as themselves", async () => {
            const rows: Row[] = [
                { user_id: u.alice.id, name: "direct" },
                { user_id: u.stranger.id, name: "someone else's", org_id: orgId },
            ];
            for (const row of rows) {
                const result = await outcome(u.alice.db.from("projects").insert(row).select("id"));
                expect(result.errorCode).toBe("42501");
            }
            expect(await must(admin().from("projects").select("id").eq("name", "direct"))).toEqual([]);
        });

        it("creates through create_project_with_memory, as the caller only", async () => {
            const created = await u.stranger.db.rpc("create_project_with_memory", {
                p_user_id: u.stranger.id, p_name: "Stranger matter", p_cm_number: null,
                p_practice: null, p_org_id: null, p_memory_enabled: false,
            });
            expect(created.error).toBeNull();
            const id = (created.data as Row).id as string;
            expect(await projectRow(id)).toMatchObject({ user_id: u.stranger.id, org_id: null, visibility: "private" });
            const memory = await must(admin().from("memory_files").select("enabled").eq("project_id", id));
            expect(memory).toEqual([{ enabled: false }]);

            // In someone else's name, into an organization they are not in,
            // into their own personal organization, and with a blank name.
            const personalOrg = (await must(
                admin().from("organizations").select("id").eq("personal_user_id", u.stranger.id).single(),
            )) as { id: string };
            for (const [args, code] of [
                [{ p_user_id: u.alice.id, p_name: "forged" }, "42501"],
                [{ p_user_id: u.stranger.id, p_name: "intruder", p_org_id: orgId }, "42501"],
                [{ p_user_id: u.stranger.id, p_name: "personal org", p_org_id: personalOrg.id }, "42501"],
                [{ p_user_id: u.stranger.id, p_name: "   " }, "22023"],
            ] as const) {
                const result = await u.stranger.db.rpc("create_project_with_memory", {
                    p_cm_number: null, p_practice: null, p_org_id: null, p_memory_enabled: true, ...args,
                });
                expect({ args, code: result.error?.code }).toEqual({ args, code });
            }
            expect(await must(admin().from("projects").select("id").in("name", ["forged", "intruder", "personal org"]))).toEqual([]);

            // A member creates in their organization; the row starts private.
            const inOrg = await u.member2.db.rpc("create_project_with_memory", {
                p_user_id: u.member2.id, p_name: "Member2 matter", p_cm_number: null,
                p_practice: null, p_org_id: orgId, p_memory_enabled: true,
            });
            expect(inOrg.error).toBeNull();
            const orgProject = (inOrg.data as Row).id as string;
            expect(await projectRow(orgProject)).toMatchObject({ org_id: orgId, visibility: "private", user_id: u.member2.id });
            // The creator opens it to the organization, as createProject does.
            expect((await outcome(u.member2.db.from("projects").update({ visibility: "organization" }).eq("id", orgProject).select("id"))).rows).toBe(1);
            expect((await projectRow(orgProject))?.visibility).toBe("organization");
            await admin().from("projects").delete().in("id", [id, orgProject]);
        });

        it("owners change settings; editors, viewers and strangers cannot", async () => {
            const ok = await outcome(
                u.ownerG.db.from("projects").update({ name: "Renamed by grant owner", practice: "Tax", cm_number: "9" }).eq("id", p.shared).select("id"),
            );
            expect(ok).toEqual({ rows: 1, errorCode: null });
            expect(await projectRow(p.shared)).toMatchObject({ name: "Renamed by grant owner", cm_number: "9" });

            for (const name of ["editorG", "viewerG", "stranger", "unconfirmed"]) {
                const result = await outcome(
                    u[name].db.from("projects").update({ name: `hijacked by ${name}` }).eq("id", p.shared).select("id"),
                );
                expect({ name, rows: result.rows }).toEqual({ name, rows: 0 });
            }
            expect((await projectRow(p.shared))?.name).toBe("Renamed by grant owner");

            // In an organization: the override owner manages, the override
            // editor and a plain member cannot; the org owner owns the public
            // project but cannot touch a member's private one.
            expect((await outcome(u.ovOwner.db.from("projects").update({ practice: "Lit" }).eq("id", p.memberPrivate).select("id"))).rows).toBe(1);
            expect((await outcome(u.ovEditor.db.from("projects").update({ practice: "x" }).eq("id", p.memberPrivate).select("id"))).rows).toBe(0);
            expect((await outcome(u.member2.db.from("projects").update({ practice: "x" }).eq("id", p.public).select("id"))).rows).toBe(0);
            expect((await outcome(u.orgOwner.db.from("projects").update({ practice: "Corp" }).eq("id", p.public).select("id"))).rows).toBe(1);
            expect((await outcome(u.orgOwner.db.from("projects").update({ practice: "x" }).eq("id", p.memberPrivate).select("id"))).rows).toBe(0);
            expect(await projectRow(p.memberPrivate)).toMatchObject({ practice: "Lit" });
            expect(await projectRow(p.public)).toMatchObject({ practice: "Corp" });
        });

        it("nobody moves a project to another owner or workspace, or edits server-owned columns", async () => {
            const before = await projectRow(p.alicePrivate);
            for (const change of [
                { user_id: u.stranger.id },
                { org_id: orgId },
                { archived_at: new Date().toISOString() },
                { created_at: "2000-01-01T00:00:00Z" },
                { id: randomUUID() },
            ]) {
                const result = await outcome(u.alice.db.from("projects").update(change).eq("id", p.alicePrivate).select("id"));
                expect({ change, code: result.errorCode }).toEqual({ change, code: "42501" });
            }
            expect(await projectRow(p.alicePrivate)).toEqual(before);
            // A personal project cannot be opened to an organization.
            const opened = await outcome(u.alice.db.from("projects").update({ visibility: "organization" }).eq("id", p.alicePrivate).select("id"));
            expect(opened.errorCode).toBe("23514");
        });

        it("trashed projects: the creator cannot see, restore or delete one through the table", async () => {
            const before = await projectRow(p.archived);
            expect((await outcome(u.member1.db.from("projects").update({ name: "restored?" }).eq("id", p.archived).select("id"))).rows).toBe(0);
            expect((await outcome(u.orgOwner.db.from("projects").update({ archived_at: null }).eq("id", p.archived).select("id"))).errorCode).toBe("42501");
            expect((await outcome(u.member1.db.from("projects").delete().eq("id", p.archived).select("id"))).rows).toBe(0);
            expect((await outcome(u.orgOwner.db.from("projects").delete().eq("id", p.archived).select("id"))).rows).toBe(0);
            expect(await projectRow(p.archived)).toEqual(before);
        });

        it("only owners delete; the delete really happens and its triggers run as the user", async () => {
            const temp = (await must(admin().from("projects").insert({
                user_id: u.member1.id, org_id: orgId, name: "Temp org project", visibility: "organization",
            }).select("id").single())) as { id: string };
            // The admin opened it earlier in its life: the delete must clear
            // that record (clear_org_private_item_access) as the user.
            await must(admin().from("projects").update({ visibility: "private" }).eq("id", temp.id));
            await must(admin().from("org_private_content_access").insert({
                org_id: orgId, user_id: u.orgAdmin.id, kind: "project", item_id: temp.id,
            }));
            await must(admin().from("projects").update({ visibility: "organization" }).eq("id", temp.id));
            for (const name of ["member2", "ovEditor", "stranger", "denied"]) {
                const result = await outcome(u[name].db.from("projects").delete().eq("id", temp.id).select("id"));
                expect({ name, rows: result.rows }).toEqual({ name, rows: 0 });
            }
            expect(await projectRow(temp.id)).not.toBeNull();
            const deleted = await outcome(u.orgOwner.db.from("projects").delete().eq("id", temp.id).select("id"));
            expect(deleted).toEqual({ rows: 1, errorCode: null });
            expect(await projectRow(temp.id)).toBeNull();
            expect(await must(admin().from("org_private_content_access").select("item_id").eq("item_id", temp.id))).toEqual([]);

            const personal = (await must(admin().from("projects").insert({ user_id: u.alice.id, name: "Temp personal" }).select("id").single())) as { id: string };
            await must(admin().from("project_access_grants").insert({ project_id: personal.id, email: u.editorG.email, role: "editor" }));
            expect((await outcome(u.editorG.db.from("projects").delete().eq("id", personal.id).select("id"))).rows).toBe(0);
            expect((await outcome(u.alice.db.from("projects").delete().eq("id", personal.id).select("id"))).rows).toBe(1);
            expect(await projectRow(personal.id)).toBeNull();
            expect(await must(admin().from("project_access_grants").select("id").eq("project_id", personal.id))).toEqual([]);
        });
    });

    // -----------------------------------------------------------------
    // project_subfolders
    // -----------------------------------------------------------------

    describe("project_subfolders", () => {
        const folderRow = async (id: string) =>
            (await must(admin().from("project_subfolders").select("*").eq("id", id).maybeSingle())) as Row | null;

        it("an unfiltered read returns the folders of the projects each person can open", async () => {
            expect(await visibleIds(u.viewerG, "project_subfolders")).toEqual(sorted([f.shared, f.sharedChild]));
            expect(await visibleIds(u.member2, "project_subfolders")).toEqual([f.public]);
            expect(await visibleIds(u.ovViewer, "project_subfolders")).toEqual(sorted([f.memberPrivate, f.public]));
            expect(await visibleIds(u.member1, "project_subfolders")).toEqual(sorted([f.memberPrivate, f.public]));
            for (const name of ["stranger", "unconfirmed", "denied", "former", "orgOwner"]) {
                const ids = await visibleIds(u[name], "project_subfolders");
                expect({ name, ids }).toEqual({ name, ids: name === "orgOwner" ? [f.public] : [] });
            }
        });

        it("editors create folders as themselves, under a parent of the same project", async () => {
            const made = await u.editorG.db.from("project_subfolders")
                .insert({ project_id: p.shared, user_id: u.editorG.id, name: "Editor folder", parent_folder_id: f.shared })
                .select("*").single();
            expect(made.error).toBeNull();
            const id = (made.data as Row).id as string;
            expect(await folderRow(id)).toMatchObject({ project_id: p.shared, user_id: u.editorG.id, parent_folder_id: f.shared });

            const denied: [string, Row][] = [
                ["viewerG", { project_id: p.shared, user_id: u.viewerG.id, name: "viewer folder" }],
                ["stranger", { project_id: p.shared, user_id: u.stranger.id, name: "stranger folder" }],
                ["unconfirmed", { project_id: p.shared, user_id: u.unconfirmed.id, name: "unconfirmed folder" }],
                // As somebody else.
                ["editorG", { project_id: p.shared, user_id: u.alice.id, name: "forged folder" }],
                // Under another project's folder.
                ["editorG", { project_id: p.shared, user_id: u.editorG.id, name: "cross folder", parent_folder_id: f.public }],
                // Into a project they can only see the public side of.
                ["member2", { project_id: p.memberPrivate, user_id: u.member2.id, name: "intruder folder" }],
                ["ovViewer", { project_id: p.memberPrivate, user_id: u.ovViewer.id, name: "ov viewer folder" }],
                // Into an archived project.
                ["member1", { project_id: p.archived, user_id: u.member1.id, name: "archived folder 2" }],
            ];
            for (const [name, row] of denied) {
                const result = await outcome(u[name].db.from("project_subfolders").insert(row).select("id"));
                expect({ name, row, code: result.errorCode }).toEqual({ name, row, code: "42501" });
            }
            // A server-owned column cannot be written.
            const stamped = await outcome(u.editorG.db.from("project_subfolders").insert({
                project_id: p.shared, user_id: u.editorG.id, name: "stamped", created_at: "2000-01-01T00:00:00Z",
            }).select("id"));
            expect(stamped.errorCode).toBe("42501");
            const names = ((await must(admin().from("project_subfolders").select("name").eq("project_id", p.shared))) as Row[]).map((r) => r.name);
            expect(names.sort()).toEqual(["Drafts", "Editor folder", "Pleadings"]);
            await admin().from("project_subfolders").delete().eq("id", id);
        });

        it("editors rename and move folders within the project; no cycles, no moves out", async () => {
            expect((await outcome(u.editorG.db.from("project_subfolders").update({ name: "Drafts v2" }).eq("id", f.sharedChild).select("id"))).rows).toBe(1);
            expect((await folderRow(f.sharedChild))?.name).toBe("Drafts v2");
            for (const name of ["viewerG", "stranger"]) {
                expect((await outcome(u[name].db.from("project_subfolders").update({ name: "x" }).eq("id", f.sharedChild).select("id"))).rows).toBe(0);
            }
            // A folder under its own child is a cycle.
            expect((await outcome(u.editorG.db.from("project_subfolders").update({ parent_folder_id: f.sharedChild }).eq("id", f.shared).select("id"))).errorCode).toBe("42501");
            expect((await outcome(u.editorG.db.from("project_subfolders").update({ parent_folder_id: f.shared }).eq("id", f.shared).select("id"))).errorCode).toBe("42501");
            // Under another project's folder, or into another project.
            expect((await outcome(u.editorG.db.from("project_subfolders").update({ parent_folder_id: f.public }).eq("id", f.sharedChild).select("id"))).errorCode).toBe("42501");
            expect((await outcome(u.ovEditor.db.from("project_subfolders").update({ project_id: p.public }).eq("id", f.memberPrivate).select("id"))).errorCode).toBe("42501");
            expect((await outcome(u.editorG.db.from("project_subfolders").update({ user_id: u.editorG.id }).eq("id", f.sharedChild).select("id"))).errorCode).toBe("42501");
            expect(await folderRow(f.sharedChild)).toMatchObject({ project_id: p.shared, parent_folder_id: f.shared, user_id: u.alice.id, name: "Drafts v2" });
            expect(await folderRow(f.shared)).toMatchObject({ parent_folder_id: null });
            expect(await folderRow(f.memberPrivate)).toMatchObject({ project_id: p.memberPrivate });
            // Moving to the root is fine.
            expect((await outcome(u.editorG.db.from("project_subfolders").update({ parent_folder_id: null }).eq("id", f.sharedChild).select("id"))).rows).toBe(1);
            await must(admin().from("project_subfolders").update({ parent_folder_id: f.shared, name: "Drafts" }).eq("id", f.sharedChild));
        });

        it("an editor deletes only a subtree holding no one else's documents; owners delete any", async () => {
            const tree = (await must(admin().from("project_subfolders").insert({
                project_id: p.shared, user_id: u.editorG.id, name: "Doomed",
            }).select("id").single())) as { id: string };
            const leaf = (await must(admin().from("project_subfolders").insert({
                project_id: p.shared, user_id: u.editorG.id, name: "Doomed leaf", parent_folder_id: tree.id,
            }).select("id").single())) as { id: string };
            const theirs = (await must(admin().from("documents").insert({
                project_id: p.shared, user_id: u.alice.id, folder_id: leaf.id,
            }).select("id").single())) as { id: string };
            doc.theirs = theirs.id;

            for (const name of ["viewerG", "stranger", "editorG"]) {
                const result = await outcome(u[name].db.from("project_subfolders").delete().eq("id", tree.id).select("id"));
                expect({ name, rows: result.rows }).toEqual({ name, rows: 0 });
            }
            expect(await folderRow(tree.id)).not.toBeNull();

            // Once the subtree holds only the editor's own document, they may.
            await must(admin().from("documents").update({ user_id: u.editorG.id }).eq("id", theirs.id));
            const deleted = await outcome(u.editorG.db.from("project_subfolders").delete().eq("id", tree.id).select("id"));
            expect(deleted.rows).toBe(1);
            expect(await folderRow(tree.id)).toBeNull();
            expect(await folderRow(leaf.id)).toBeNull();

            // The owner may delete a folder holding somebody else's document.
            const ownerTree = (await must(admin().from("project_subfolders").insert({
                project_id: p.shared, user_id: u.editorG.id, name: "Owner clears",
            }).select("id").single())) as { id: string };
            await must(admin().from("documents").update({ folder_id: ownerTree.id, user_id: u.editorG.id }).eq("id", theirs.id));
            expect((await outcome(u.alice.db.from("project_subfolders").delete().eq("id", ownerTree.id).select("id"))).rows).toBe(1);
            expect(await folderRow(ownerTree.id)).toBeNull();
            await admin().from("documents").delete().eq("id", theirs.id);
        });

        it("resolve_project_folder_path creates folders for editors only, as themselves", async () => {
            const made = await u.editorG.db.rpc("resolve_project_folder_path", {
                target_project_id: p.shared, target_user_id: u.editorG.id, base_folder_id: f.shared,
                path_segments: ["Upload", "Nested"], conflict_resolution: "reuse",
            });
            expect(made.error).toBeNull();
            const created = (made.data as { folders: Row[] }).folders;
            expect(created.map((row) => row.name)).toEqual(["Upload", "Nested"]);
            expect(created.every((row) => row.user_id === u.editorG.id)).toBe(true);

            const attempts: [string, Row][] = [
                ["viewerG", { target_project_id: p.shared, target_user_id: u.viewerG.id }],
                ["stranger", { target_project_id: p.shared, target_user_id: u.stranger.id }],
                ["editorG", { target_project_id: p.shared, target_user_id: u.alice.id }],
                ["member2", { target_project_id: p.memberPrivate, target_user_id: u.member2.id }],
            ];
            for (const [name, args] of attempts) {
                const result = await u[name].db.rpc("resolve_project_folder_path", {
                    base_folder_id: null, path_segments: ["Intrusion"], conflict_resolution: "reuse", ...args,
                });
                expect({ name, code: result.error?.code }).toEqual({ name, code: "42501" });
            }
            // A base folder in another project is "not found".
            const cross = await u.editorG.db.rpc("resolve_project_folder_path", {
                target_project_id: p.shared, target_user_id: u.editorG.id, base_folder_id: f.memberPrivate,
                path_segments: ["Cross"], conflict_resolution: "reuse",
            });
            expect(cross.error?.message).toContain("Parent folder not found");
            expect(await must(admin().from("project_subfolders").select("id").eq("name", "Intrusion"))).toEqual([]);
            await admin().from("project_subfolders").delete().in("id", created.map((row) => row.id as string));
        });
    });

    // -----------------------------------------------------------------
    // project_access_grants
    // -----------------------------------------------------------------

    describe("project_access_grants", () => {
        const grantsOf = async (projectId: string) =>
            ((await must(admin().from("project_access_grants").select("email, role").eq("project_id", projectId).order("email"))) as Row[]);

        it("everyone on a project reads its roster; a stranger and an unconfirmed address read nothing", async () => {
            for (const name of ["alice", "viewerG", "editorG", "ownerG"]) {
                const { data, error } = await u[name].db.from("project_access_grants")
                    .select("project_id, email, role").eq("project_id", p.shared);
                expect({ name, error, rows: data?.length }).toEqual({ name, error: null, rows: 4 });
            }
            expect(await visibleIds(u.viewerG, "project_access_grants", "project_id")).toEqual(sorted([p.shared, p.shared, p.shared, p.shared, p.revoked]));
            for (const name of ["stranger", "unconfirmed", "member1", "orgOwner"]) {
                expect({ name, rows: (await visibleIds(u[name], "project_access_grants")).length }).toEqual({ name, rows: 0 });
            }
        });

        it("who granted a share is the owners' management view", async () => {
            expect((await outcome(u.viewerG.db.from("project_access_grants").select("created_by").eq("project_id", p.shared))).errorCode).toBe("42501");
            expect((await outcome(u.viewerG.db.from("project_access_grants").select("*").eq("project_id", p.shared))).errorCode).toBe("42501");
            const listed = await u.ownerG.db.rpc("list_project_access_grants", { p_project_id: p.shared, p_actor_id: u.ownerG.id });
            expect(listed.error).toBeNull();
            expect((listed.data as Row[]).map((row) => row.created_by)).toEqual([u.alice.id, u.alice.id, u.alice.id, u.alice.id]);
            for (const [name, actor] of [["viewerG", "viewerG"], ["editorG", "editorG"], ["stranger", "stranger"], ["viewerG", "alice"]] as const) {
                const result = await u[name].db.rpc("list_project_access_grants", { p_project_id: p.shared, p_actor_id: u[actor].id });
                expect({ name, actor, code: result.error?.code }).toEqual({ name, actor, code: "42501" });
            }
        });

        it("nobody writes the table directly, the project's owner included", async () => {
            const before = await grantsOf(p.shared);
            expect((await outcome(u.alice.db.from("project_access_grants").insert({ project_id: p.shared, email: u.stranger.email, role: "owner" }).select("id"))).errorCode).toBe("42501");
            expect((await outcome(u.stranger.db.from("project_access_grants").insert({ project_id: p.shared, email: u.stranger.email, role: "owner" }).select("id"))).errorCode).toBe("42501");
            expect((await outcome(u.viewerG.db.from("project_access_grants").update({ role: "owner" }).eq("project_id", p.shared).select("id"))).errorCode).toBe("42501");
            expect((await outcome(u.alice.db.from("project_access_grants").delete().eq("project_id", p.shared).select("id"))).errorCode).toBe("42501");
            expect((await outcome(u.alice.db.from("project_access_grants").upsert({ project_id: p.shared, email: u.viewerG.email, role: "owner" }, { onConflict: "project_id,email" }).select("id"))).errorCode).toBe("42501");
            expect(await grantsOf(p.shared)).toEqual(before);
        });

        it("upsert_project_access_grant: owners share; everyone else is refused; the app's rules hold", async () => {
            const share = (user: RlsUser, args: Row) =>
                user.db.rpc("upsert_project_access_grant", { p_project_id: p.alicePrivate, p_role: "viewer", p_actor_id: user.id, ...args });
            const ok = await share(u.alice, { p_email: `  ${u.stranger.email.toUpperCase()} ` });
            expect(ok.error).toBeNull();
            expect(ok.data).toMatchObject({ email: u.stranger.email, role: "viewer", created_by: u.alice.id });
            expect(await visibleIds(u.stranger)).toEqual([p.alicePrivate]);
            // Re-sharing re-roles.
            expect((await share(u.alice, { p_email: u.stranger.email, p_role: "editor" })).error).toBeNull();
            expect(await grantsOf(p.alicePrivate)).toEqual([{ email: u.stranger.email, role: "editor" }]);

            const refusals: [RlsUser, Row, string][] = [
                [u.stranger, { p_email: u.member2.email }, "42501"],                      // an editor cannot share
                [u.viewerG, { p_project_id: p.shared, p_email: u.member2.email }, "42501"],
                [u.editorG, { p_project_id: p.shared, p_email: u.member2.email }, "42501"],
                [u.unconfirmed, { p_project_id: p.shared, p_email: u.member2.email }, "42501"],
                [u.stranger, { p_email: u.member2.email, p_actor_id: u.alice.id }, "42501"],  // as somebody else
                [u.alice, { p_email: "not-an-address" }, "22023"],
                [u.alice, { p_email: u.member2.email, p_role: "admin" }, "22023"],
                [u.alice, { p_email: u.alice.email }, "22023"],                            // yourself (and the creator)
                [u.ownerG, { p_project_id: p.shared, p_email: u.alice.email }, "22023"],   // the creator
                [u.alice, { p_email: "nobody-here@test.local" }, "22023"],                 // not a Mike user
                [u.ovOwner, { p_project_id: p.memberPrivate, p_email: u.member2.email }, "22023"], // organization project
            ];
            for (const [user, args, code] of refusals) {
                const result = await share(user, args);
                expect({ args, code: result.error?.code }).toEqual({ args, code });
            }
            expect(await grantsOf(p.alicePrivate)).toEqual([{ email: u.stranger.email, role: "editor" }]);
            expect((await grantsOf(p.shared)).map((row) => row.email)).not.toContain(u.member2.email);
            expect(await must(admin().from("project_access_grants").select("id").eq("project_id", p.memberPrivate))).toEqual([]);
        });

        it("a grant owner manages too, and a revoked grant loses access at once", async () => {
            expect(await visibleIds(u.viewerG)).toContain(p.revoked);
            const refused = await u.viewerG.db.rpc("delete_project_access_grant", { p_project_id: p.revoked, p_email: u.viewerG.email, p_actor_id: u.viewerG.id });
            expect(refused.error?.code).toBe("42501");
            const forged = await u.stranger.db.rpc("delete_project_access_grant", { p_project_id: p.revoked, p_email: u.viewerG.email, p_actor_id: u.alice.id });
            expect(forged.error?.code).toBe("42501");
            expect(await visibleIds(u.viewerG)).toContain(p.revoked);

            const revoked = await u.alice.db.rpc("delete_project_access_grant", { p_project_id: p.revoked, p_email: u.viewerG.email.toUpperCase(), p_actor_id: u.alice.id });
            expect(revoked).toMatchObject({ data: true, error: null });
            expect(await grantsOf(p.revoked)).toEqual([]);
            expect(await visibleIds(u.viewerG)).not.toContain(p.revoked);
            expect((await outcome(u.viewerG.db.from("projects").select("id").eq("id", p.revoked))).rows).toBe(0);
            const again = await u.alice.db.rpc("delete_project_access_grant", { p_project_id: p.revoked, p_email: u.viewerG.email, p_actor_id: u.alice.id });
            expect(again.data).toBe(false);

            // An owner by grant shares and revokes on the creator's project.
            expect((await u.ownerG.db.rpc("upsert_project_access_grant", { p_project_id: p.shared, p_email: u.member2.email, p_role: "viewer", p_actor_id: u.ownerG.id })).error).toBeNull();
            expect(await visibleIds(u.member2)).toContain(p.shared);
            expect((await u.ownerG.db.rpc("delete_project_access_grant", { p_project_id: p.shared, p_email: u.member2.email, p_actor_id: u.ownerG.id })).data).toBe(true);
            expect(await visibleIds(u.member2)).not.toContain(p.shared);
        });

        it("an unconfirmed address that matches a grant gets nothing", async () => {
            expect(await visibleIds(u.unconfirmed)).toEqual([]);
            expect(await visibleIds(u.unconfirmed, "project_subfolders")).toEqual([]);
            expect(await visibleIds(u.unconfirmed, "project_access_grants")).toEqual([]);
            const listed = await u.unconfirmed.db.rpc("get_projects_overview", { p_user_id: u.unconfirmed.id, p_user_email: u.unconfirmed.email });
            expect(listed.error?.code).toBe("42501");
            const blank = await u.unconfirmed.db.rpc("get_projects_overview", { p_user_id: u.unconfirmed.id, p_user_email: "" });
            expect(blank).toMatchObject({ error: null, data: [] });
        });
    });

    // -----------------------------------------------------------------
    // project_org_access_overrides
    // -----------------------------------------------------------------

    describe("project_org_access_overrides", () => {
        const overridesOf = async (projectId: string) =>
            ((await must(admin().from("project_org_access_overrides").select("user_id, role").eq("project_id", projectId))) as Row[])
                .map((row) => `${row.user_id}:${row.role}`).sort();

        it("the project's people read its roster; a member reads overrides naming them; nobody else", async () => {
            const onPrivate = await visibleIds(u.ovViewer, "project_org_access_overrides", "project_id");
            // Three on the private project, and the public project's deny.
            expect(onPrivate).toEqual(sorted([p.memberPrivate, p.memberPrivate, p.memberPrivate, p.public]));
            expect((await visibleIds(u.member2, "project_org_access_overrides", "project_id"))).toEqual([p.public]);
            // The denied member cannot open the project but sees their own deny.
            const own = await u.denied.db.from("project_org_access_overrides").select("project_id, role");
            expect(own).toMatchObject({ error: null, data: [{ project_id: p.public, role: "deny" }] });
            for (const name of ["stranger", "alice", "former", "unconfirmed"]) {
                expect({ name, rows: (await visibleIds(u[name], "project_org_access_overrides")).length }).toEqual({ name, rows: 0 });
            }
            expect((await outcome(u.ovViewer.db.from("project_org_access_overrides").select("assigned_by"))).errorCode).toBe("42501");
        });

        it("nobody writes the table directly", async () => {
            const before = await overridesOf(p.memberPrivate);
            expect((await outcome(u.member2.db.from("project_org_access_overrides").insert({ project_id: p.memberPrivate, org_id: orgId, user_id: u.member2.id, role: "owner" }).select("id"))).errorCode).toBe("42501");
            expect((await outcome(u.member1.db.from("project_org_access_overrides").insert({ project_id: p.memberPrivate, org_id: orgId, user_id: u.member2.id, role: "owner" }).select("id"))).errorCode).toBe("42501");
            expect((await outcome(u.ovViewer.db.from("project_org_access_overrides").update({ role: "owner" }).eq("user_id", u.ovViewer.id).select("id"))).errorCode).toBe("42501");
            expect((await outcome(u.denied.db.from("project_org_access_overrides").delete().eq("user_id", u.denied.id).select("id"))).errorCode).toBe("42501");
            expect(await overridesOf(p.memberPrivate)).toEqual(before);
            expect(await overridesOf(p.public)).toEqual([`${u.denied.id}:deny`]);
        });

        it("set_project_org_access_overrides: owners share inside the organization, with the app's rules", async () => {
            const set = (user: RlsUser, args: Row) =>
                user.db.rpc("set_project_org_access_overrides", { p_project_id: p.memberPrivate, p_role: "viewer", p_actor_id: user.id, ...args });
            const ok = await set(u.ovOwner, { p_user_ids: [u.member2.id] });
            expect(ok.error).toBeNull();
            expect(ok.data).toMatchObject([{ user_id: u.member2.id, role: "viewer", assigned_by: u.ovOwner.id }]);
            expect(await visibleIds(u.member2)).toContain(p.memberPrivate);

            const refusals: [RlsUser, Row, string][] = [
                [u.ovEditor, { p_user_ids: [u.orgAdmin.id] }, "42501"],
                [u.ovViewer, { p_user_ids: [u.orgAdmin.id] }, "42501"],
                [u.orgOwner, { p_user_ids: [u.orgAdmin.id] }, "42501"],          // a member's private project is not the org owner's
                [u.stranger, { p_user_ids: [u.stranger.id] }, "42501"],
                [u.stranger, { p_user_ids: [u.stranger.id], p_actor_id: u.member1.id }, "42501"],
                [u.member1, { p_user_ids: [u.stranger.id] }, "22023"],          // not a member
                [u.member1, { p_user_ids: [u.former.id] }, "22023"],            // removed member
                [u.ovOwner, { p_user_ids: [u.member1.id] }, "22023"],           // the creator
                [u.member1, { p_user_ids: [u.member1.id] }, "22023"],           // yourself
                [u.member1, { p_user_ids: [u.orgAdmin.id], p_role: "admin" }, "22023"],
                [u.member1, { p_project_id: p.public, p_user_ids: [u.orgOwner.id] }, "22023"], // org owner on a public project
                [u.alice, { p_project_id: p.alicePrivate, p_user_ids: [u.member2.id] }, "22023"], // personal project
                // One refusal writes nothing for the rest of the list.
                [u.member1, { p_user_ids: [u.orgAdmin.id, u.stranger.id] }, "22023"],
            ];
            for (const [user, args, code] of refusals) {
                const result = await set(user, args);
                expect({ args, code: result.error?.code }).toEqual({ args, code });
            }
            expect(await overridesOf(p.memberPrivate)).toEqual(sorted([
                `${u.ovViewer.id}:viewer`, `${u.ovEditor.id}:editor`, `${u.ovOwner.id}:owner`, `${u.member2.id}:viewer`,
            ]));

            // The org owner owns the public project and may deny on it.
            expect((await u.orgOwner.db.rpc("set_project_org_access_overrides", { p_project_id: p.public, p_user_ids: [u.member2.id], p_role: "deny", p_actor_id: u.orgOwner.id })).error).toBeNull();
            expect(await visibleIds(u.member2)).not.toContain(p.public);
            expect((await u.orgOwner.db.rpc("delete_project_org_access_override", { p_project_id: p.public, p_user_id: u.member2.id, p_actor_id: u.orgOwner.id })).data).toBe(true);
            expect(await visibleIds(u.member2)).toContain(p.public);
        });

        it("gives a member with an unconfirmed address nothing, and lifts no wall from one", async () => {
            const notConfirmed = {
                code: "22023",
                message: "This member hasn't confirmed their email address yet, so they can't be given access",
            };
            const ula = await stack.createUser("proj-ula", { confirmed: false });
            const orgId = sql(`select org_id from public.projects where id = '${p.public}'`);
            const set = (role: string) =>
                u.orgOwner.db.rpc("set_project_org_access_overrides", { p_project_id: p.public, p_user_ids: [ula.id], p_role: role, p_actor_id: u.orgOwner.id });
            const remove = () =>
                u.orgOwner.db.rpc("delete_project_org_access_override", { p_project_id: p.public, p_user_id: ula.id, p_actor_id: u.orgOwner.id });
            const role = () => sql(`select coalesce((select role from public.project_org_access_overrides where project_id = '${p.public}' and user_id = '${ula.id}'), '-')`);
            sql(`insert into public.org_members (org_id, user_id, role) values ('${orgId}', '${ula.id}', 'member')`);
            try {
                for (const given of ["viewer", "editor", "owner"]) expect((await set(given)).error, given).toMatchObject(notConfirmed);
                expect(role()).toBe("-");
                // Anybody can be walled off; on a public project the wall stays
                // until the address is confirmed.
                expect((await set("deny")).error).toBeNull();
                expect((await remove()).error).toMatchObject(notConfirmed);
                expect(role()).toBe("deny");
                // Control.
                sql(`update auth.users set email_confirmed_at = now() where id = '${ula.id}'`);
                expect((await remove()).data).toBe(true);
                expect((await set("viewer")).error).toBeNull();
            } finally {
                sql(`delete from public.project_org_access_overrides where user_id = '${ula.id}';
                     delete from public.org_members where user_id = '${ula.id}' and org_id = '${orgId}'`);
            }
        });

        it("delete_project_org_access_override: owners only, and access ends at once", async () => {
            for (const [user, actor] of [[u.ovEditor, u.ovEditor], [u.member2, u.member2], [u.stranger, u.ovOwner]] as const) {
                const result = await user.db.rpc("delete_project_org_access_override", { p_project_id: p.memberPrivate, p_user_id: u.member2.id, p_actor_id: actor.id });
                expect(result.error?.code).toBe("42501");
            }
            expect(await visibleIds(u.member2)).toContain(p.memberPrivate);
            const removed = await u.member1.db.rpc("delete_project_org_access_override", { p_project_id: p.memberPrivate, p_user_id: u.member2.id, p_actor_id: u.member1.id });
            expect(removed).toMatchObject({ data: true, error: null });
            expect(await visibleIds(u.member2)).not.toContain(p.memberPrivate);
        });

        it("a removed member loses access immediately", async () => {
            const temp = (await must(admin().from("org_members").insert({ org_id: orgId, user_id: u.stranger.id, role: "member" }).select("id").single())) as { id: string };
            await must(admin().from("project_org_access_overrides").insert({ project_id: p.memberPrivate, org_id: orgId, user_id: u.stranger.id, role: "editor" }));
            expect(await visibleIds(u.stranger)).toEqual(expect.arrayContaining([p.memberPrivate, p.public]));
            await must(admin().from("org_members").delete().eq("id", temp.id));
            expect(await visibleIds(u.stranger)).not.toContain(p.memberPrivate);
            expect(await visibleIds(u.stranger)).not.toContain(p.public);
            expect(await visibleIds(u.stranger, "project_org_access_overrides")).toEqual([]);
        });
    });

    // -----------------------------------------------------------------
    // Functions
    // -----------------------------------------------------------------

    describe("list functions", () => {
        const listCalls = (user: RlsUser, email: string | null) => [
            ["get_projects_overview", { p_user_id: user.id, p_user_email: email }],
            ["get_projects_overview", {
                p_user_id: user.id, p_user_email: email, p_scope: "all", p_limit: 50, p_offset: 0,
                p_search_term: null, p_sort_key: "name", p_sort_direction: "asc", p_practice: null, p_owner_user_id: null,
            }],
            ["get_projects_overview", {
                p_user_id: user.id, p_user_email: email, p_scope: "shared", p_limit: 50, p_offset: 0,
                p_search_term: "", p_sort_key: "files", p_sort_direction: "desc", p_practice: null, p_owner_user_id: null,
                p_participating_only: true,
            }],
            ["get_projects_overview", {
                p_user_id: user.id, p_user_email: email, p_scope: "public", p_limit: 50, p_offset: 0,
                p_search_term: null, p_sort_key: "created", p_sort_direction: "desc", p_practice: null, p_owner_user_id: null,
                p_workspace: orgId,
            }],
            ["get_project_ids_overview", {
                p_user_id: user.id, p_user_email: email, p_scope: "all", p_search_term: null, p_practice: null,
                p_owner_user_id: null, p_limit: 1000, p_offset: 0,
            }],
            ["get_project_ids_overview", {
                p_user_id: user.id, p_user_email: email, p_scope: "nonpublic", p_search_term: "m", p_practice: null,
                p_owner_user_id: null, p_limit: 1000, p_offset: 0, p_workspace: "personal",
            }],
            ["get_project_summaries", { p_user_id: user.id, p_user_email: email, p_limit: 50, p_offset: 0 }],
            ["get_project_filter_options", { p_user_id: user.id, p_user_email: email }],
            ["search_project_directory", { p_user_id: user.id, p_user_email: email, p_search_term: "a", p_limit: 20, p_offset: 0 }],
        ] as const;

        it("return exactly what the secret key returns for the same person", async () => {
            let compared = 0;
            for (const name of Object.keys(u)) {
                const user = u[name];
                const email = name === "unconfirmed" ? null : user.email;
                for (const [fn, args] of listCalls(user, email)) {
                    const asService = await admin().rpc(fn, args);
                    const asUser = await user.db.rpc(fn, args);
                    expect({ name, fn, error: asService.error }).toEqual({ name, fn, error: null });
                    expect({ name, fn, error: asUser.error }).toEqual({ name, fn, error: null });
                    expect({ name, fn, data: asUser.data }).toEqual({ name, fn, data: asService.data });
                    compared++;
                }
            }
            expect(compared).toBe(Object.keys(u).length * 9);
            // And the comparison is not of empty lists.
            const ownerList = await u.orgOwner.db.rpc("get_projects_overview", { p_user_id: u.orgOwner.id, p_user_email: u.orgOwner.email });
            expect(((ownerList.data ?? []) as Row[]).map((row) => row.id).sort()).toEqual(sorted([p.public, p.ownerless]));
        });

        it("refuse another person's id or address", async () => {
            for (const [fn, args] of listCalls(u.alice, u.alice.email)) {
                const asStranger = await u.stranger.db.rpc(fn, args);
                expect({ fn, code: asStranger.error?.code, data: asStranger.data }).toEqual({ fn, code: "42501", data: null });
                const withAddress = await u.stranger.db.rpc(fn, { ...args, p_user_id: u.stranger.id });
                expect({ fn, code: withAddress.error?.code }).toEqual({ fn, code: "42501" });
            }
        });

        it("org_item_is_ownerless and ownerless_org_item_ids answer only organization owners", async () => {
            expect((await admin().rpc("org_item_is_ownerless", { p_kind: "project", p_item_id: p.ownerless })).data).toBe(true);
            expect((await u.orgOwner.db.rpc("org_item_is_ownerless", { p_kind: "project", p_item_id: p.ownerless })).data).toBe(true);
            for (const name of ["member2", "orgAdmin", "stranger"]) {
                expect((await u[name].db.rpc("org_item_is_ownerless", { p_kind: "project", p_item_id: p.ownerless })).data).toBe(false);
            }
            const owned = await u.orgOwner.db.rpc("ownerless_org_item_ids", { p_org_ids: [orgId] });
            expect(owned.data).toEqual([{ kind: "project", item_id: p.ownerless }]);
            for (const name of ["member2", "orgAdmin", "stranger"]) {
                expect((await u[name].db.rpc("ownerless_org_item_ids", { p_org_ids: [orgId] })).data).toEqual([]);
            }
        });

        it("keeps the rule functions out of reach", async () => {
            const calls: [string, Row][] = [
                ["project_access_role", { p_project_id: p.shared, p_project_user_id: u.alice.id, p_org_id: null, p_user_id: u.alice.id, p_user_email: u.alice.email }],
                ["project_list_access", { p_user_id: u.alice.id, p_user_email: u.alice.email }],
                ["project_is_ownerless", { p_project_id: p.ownerless, p_project_user_id: u.leaver.id, p_org_id: orgId }],
                ["project_access_scope", { p_project_id: p.shared, p_org_id: null, p_visibility: "private" }],
                ["project_actor_role", { p_project_id: p.shared, p_actor_id: u.alice.id }],
            ];
            for (const [fn, args] of calls) {
                const result = await u.stranger.db.rpc(fn, args);
                expect({ fn, code: result.error?.code }).toEqual({ fn, code: "42501" });
            }
        });

        it("refuse a request without the gate header", async () => {
            expect((await outcome(u.alice.direct.from("projects").select("id"))).errorCode).toBe("42501");
            expect((await outcome(u.alice.direct.from("project_subfolders").select("id"))).errorCode).toBe("42501");
            expect((await outcome(u.alice.direct.from("project_access_grants").select("id"))).errorCode).toBe("42501");
            expect((await outcome(u.alice.direct.from("project_org_access_overrides").select("id"))).errorCode).toBe("42501");
            const rpc = await u.alice.direct.rpc("get_projects_overview", { p_user_id: u.alice.id, p_user_email: u.alice.email });
            expect(rpc.error?.code).toBe("42501");
        });
    });

    describe("authz.accessible_projects", () => {
        // The faster set-based twin of authz.project_ids(); it must reach the
        // same verdict, role included, for every person in the cast.
        // The first output line is set_config's own result.
        const verdicts = (user: RlsUser, expression: string) =>
            sql(
                `begin; select set_config('request.jwt.claims', '{"sub":"${user.id}","role":"authenticated"}', true);
                 select coalesce(string_agg(x, ',' order by x), '') from (${expression}) v(x); rollback;`,
            ).split("\n").slice(1).join("\n");

        it("matches project_list_access, role for role, for everyone", () => {
            for (const name of Object.keys(u)) {
                const user = u[name];
                const fast = verdicts(user, "select project_id || ':' || role from authz.accessible_projects()");
                const reference = verdicts(
                    user,
                    "select project_id || ':' || role from public.project_list_access(authz.uid()::text, authz.email(), null)",
                );
                const helper = verdicts(user, "select id::text from authz.project_ids() id");
                expect({ name, fast }).toEqual({ name, fast: reference });
                expect({ name, ids: fast.split(",").filter(Boolean).map((v) => v.split(":")[0]).sort().join(",") })
                    .toEqual({ name, ids: helper });
            }
            expect(verdicts(u.orgAdmin, "select project_id || ':' || role from authz.accessible_projects()"))
                .toBe([`${p.ownerless}:viewer`, `${p.public}:editor`].sort().join(","));
        });
    });

    // -----------------------------------------------------------------
    // Catalog
    // -----------------------------------------------------------------

    describe("catalog", () => {
        const tables = ["projects", "project_access_grants", "project_org_access_overrides", "project_subfolders"];

        it("authenticated holds exactly these privileges, anon none, RLS on, one policy per granted command", () => {
            const list = tables.map((t) => `'${t}'`).join(",");
            const tableGrants = sql(`
                select string_agg(table_name || ':' || privilege_type, ',' order by table_name, privilege_type)
                from information_schema.role_table_grants
                where table_schema = 'public' and grantee = 'authenticated' and table_name in (${list})`);
            expect(tableGrants.split(",")).toEqual([
                "project_subfolders:DELETE", "project_subfolders:SELECT",
                "projects:DELETE", "projects:SELECT",
            ]);
            const columnGrants = sql(`
                select string_agg(table_name || '.' || column_name || ':' || privilege_type, ',' order by table_name, privilege_type, column_name)
                from information_schema.column_privileges
                where table_schema = 'public' and grantee = 'authenticated' and table_name in (${list})
                  and (table_name, privilege_type) not in (('projects','SELECT'), ('project_subfolders','SELECT'))`);
            expect(columnGrants.split(",")).toEqual([
                "project_access_grants.created_at:SELECT", "project_access_grants.email:SELECT",
                "project_access_grants.id:SELECT", "project_access_grants.project_id:SELECT", "project_access_grants.role:SELECT",
                "project_org_access_overrides.created_at:SELECT", "project_org_access_overrides.id:SELECT",
                "project_org_access_overrides.org_id:SELECT", "project_org_access_overrides.project_id:SELECT",
                "project_org_access_overrides.role:SELECT", "project_org_access_overrides.user_id:SELECT",
                "project_subfolders.name:INSERT", "project_subfolders.parent_folder_id:INSERT",
                "project_subfolders.project_id:INSERT", "project_subfolders.user_id:INSERT",
                "project_subfolders.name:UPDATE", "project_subfolders.parent_folder_id:UPDATE", "project_subfolders.updated_at:UPDATE",
                "projects.cm_number:UPDATE", "projects.name:UPDATE", "projects.practice:UPDATE",
                "projects.updated_at:UPDATE", "projects.visibility:UPDATE",
            ]);
            expect(sql(`select count(*) from information_schema.role_table_grants where table_schema = 'public' and grantee = 'anon' and table_name in (${list})`)).toBe("0");
            expect(sql(`select count(*) from information_schema.column_privileges where table_schema = 'public' and grantee = 'anon' and table_name in (${list})`)).toBe("0");
            expect(sql(`select string_agg(relname || ':' || relrowsecurity, ',' order by relname) from pg_class where relnamespace = 'public'::regnamespace and relname in (${list})`))
                .toBe("project_access_grants:true,project_org_access_overrides:true,project_subfolders:true,projects:true");
            const policies = sql(`
                select string_agg(tablename || ':' || cmd || ':' || array_to_string(roles, '+') || ':' || policyname, ',' order by tablename, cmd)
                from pg_policies where schemaname = 'public' and tablename in (${list})`);
            expect(policies.split(",")).toEqual([
                "project_access_grants:SELECT:authenticated:project_access_grants_select_member",
                "project_org_access_overrides:SELECT:authenticated:project_org_access_overrides_select_member",
                "project_subfolders:DELETE:authenticated:project_subfolders_delete_editor",
                "project_subfolders:INSERT:authenticated:project_subfolders_insert_editor",
                "project_subfolders:SELECT:authenticated:project_subfolders_select_member",
                "project_subfolders:UPDATE:authenticated:project_subfolders_update_editor",
                "projects:DELETE:authenticated:projects_delete_owner",
                "projects:SELECT:authenticated:projects_select_member",
                "projects:UPDATE:authenticated:projects_update_owner",
            ]);
        });

        it("every project function is closed to anon, and only the guarded ones are open to users", () => {
            const rows = sql(`
                select string_agg(p.oid::regprocedure::text || ' => ' ||
                    has_function_privilege('authenticated', p.oid, 'execute')::text || '/' ||
                    has_function_privilege('anon', p.oid, 'execute')::text || '/' ||
                    p.prosecdef::text || '/' || coalesce(array_to_string(p.proconfig, ';'), ''), E'\\n' order by p.oid::regprocedure::text)
                from pg_proc p
                where p.pronamespace = 'public'::regnamespace and p.proname in (
                  'project_is_ownerless','project_access_role','project_access_scope','project_list_access',
                  'get_projects_overview','get_project_ids_overview','get_project_filter_options','get_project_summaries',
                  'search_project_directory','resolve_project_folder_path','create_project_with_memory','sync_project_child_org_id',
                  'cleanup_inherited_direct_grants','validate_direct_access_scope','validate_org_access_override',
                  'cleanup_org_admin_access_overrides','org_item_is_ownerless','ownerless_org_item_ids','clear_org_private_item_access',
                  'org_archive_deleted_item','require_active_organization','project_actor_role','upsert_project_access_grant',
                  'delete_project_access_grant','list_project_access_grants','set_project_org_access_overrides',
                  'delete_project_org_access_override')`);
            const byFn: Record<string, string> = Object.fromEntries(rows.split("\n").map((line) => line.split(" => ")));
            const userCallable = new Set([
                "get_projects_overview(text,text)",
                "get_projects_overview(text,text,text,integer,integer,text,text,text,text,text,text,boolean)",
                "get_project_ids_overview(text,text,text,text,text,text,integer,integer,text)",
                "get_project_filter_options(text,text,text)",
                "get_project_summaries(text,text,integer,integer,text)",
                "search_project_directory(text,text,text,integer,integer,text)",
                "resolve_project_folder_path(uuid,uuid,uuid,text[],text)",
                "create_project_with_memory(uuid,text,text,text,uuid,boolean)",
                "org_item_is_ownerless(text,uuid)",
                "ownerless_org_item_ids(uuid[])",
                "upsert_project_access_grant(uuid,text,text,uuid)",
                "delete_project_access_grant(uuid,text,uuid)",
                "list_project_access_grants(uuid,uuid)",
                "set_project_org_access_overrides(uuid,uuid[],text,uuid)",
                "delete_project_org_access_override(uuid,uuid,uuid)",
            ]);
            expect(Object.keys(byFn)).toHaveLength(28);
            for (const [fn, value] of Object.entries(byFn)) {
                const [authenticated, anon, definer, config] = value.split("/");
                expect({ fn, anon }).toEqual({ fn, anon: "false" });
                expect({ fn, authenticated }).toEqual({ fn, authenticated: String(userCallable.has(fn)) });
                // A definer function has an empty search_path.
                if (definer === "true") expect({ fn, config }).toEqual({ fn, config: 'search_path=""' });
            }
        });
    });

    // -----------------------------------------------------------------
    // Performance
    // -----------------------------------------------------------------

    describe("performance with thousands of projects", () => {
        const perfOrg = randomUUID();
        let perfUsers: RlsUser[] = [];

        beforeAll(async () => {
            perfUsers = [
                await stack.createUser("perf-owner"),
                await stack.createUser("perf-member"),
            ];
            const [owner, member] = perfUsers;
            sql(`
                insert into public.organizations (id, name, kind) values ('${perfOrg}', 'RLS perf', 'team');
                insert into public.org_members (org_id, user_id, role)
                  select '${perfOrg}', id, case when id = '${owner.id}' then 'owner' else 'member' end
                  from auth.users where id in ('${owner.id}', '${member.id}');
                insert into public.org_members (org_id, user_id, role)
                  select '${perfOrg}', id, 'member' from auth.users
                  where email like 'rls-%@test.local' and id not in ('${owner.id}', '${member.id}')
                  on conflict do nothing;
                insert into public.projects (user_id, org_id, name, visibility)
                  select m.user_id, '${perfOrg}', 'perf ' || n, case when n % 5 = 0 then 'organization' else 'private' end
                  from generate_series(1, 3000) n
                  cross join lateral (select user_id from public.org_members where org_id = '${perfOrg}' and user_id <> '${owner.id}'
                                      order by user_id offset (n % 10) limit 1) m;
                insert into public.projects (user_id, name)
                  select '${member.id}', 'perf personal ' || n from generate_series(1, 1000) n;
                insert into public.project_access_grants (project_id, email, role)
                  select id, '${owner.email}', 'viewer' from public.projects where user_id = '${member.id}' and org_id is null limit 300;
                insert into public.project_org_access_overrides (project_id, org_id, user_id, role)
                  select p.id, p.org_id, '${member.id}', 'editor' from public.projects p
                  where p.org_id = '${perfOrg}' and p.visibility = 'private' and p.user_id <> '${member.id}' limit 300;
                insert into public.project_subfolders (project_id, user_id, name)
                  select id, user_id, 'folder' from public.projects where org_id = '${perfOrg}';
                analyze public.projects; analyze public.project_subfolders; analyze public.project_access_grants;
                analyze public.project_org_access_overrides; analyze public.org_members;`);
        }, 120_000);

        afterAll(async () => {
            sql(`delete from public.projects where org_id = '${perfOrg}' or user_id = '${perfUsers[1]?.id}';
                 delete from public.organizations where id = '${perfOrg}';`);
        }, 120_000);

        const explain = (user: RlsUser, query: string) =>
            sql(`begin; select set_config('request.jwt.claims', '{"sub":"${user.id}","role":"authenticated"}', true);
                 set local role authenticated;
                 explain (analyze, buffers, format json) ${query}; rollback;`).split("\n").slice(1).join("\n");
        const executionMs = (plan: string) => (JSON.parse(plan)[0] as { "Execution Time": number })["Execution Time"];

        it("both project-id helpers are fast for an organization owner and agree", () => {
            // authz.project_ids() once ran the per-row project list (hundreds
            // of ms here); it is the set-based one (20261229_14).
            const [owner] = perfUsers;
            const shared = executionMs(explain(owner, "select count(*) from authz.project_ids()"));
            const own = executionMs(explain(owner, "select count(*) from authz.accessible_project_ids()"));
            console.info(`[rls perf] org owner, 3000 org projects: authz.project_ids() ${shared.toFixed(1)} ms, authz.accessible_project_ids() ${own.toFixed(1)} ms`);
            expect(shared).toBeLessThan(200);
            expect(own).toBeLessThan(200);
            const differing = sql(`begin; select set_config('request.jwt.claims', '{"sub":"${owner.id}","role":"authenticated"}', true);
                 set local role authenticated;
                 select count(*) from (
                   (select * from authz.project_ids() except select * from authz.accessible_project_ids())
                   union all
                   (select * from authz.accessible_project_ids() except select * from authz.project_ids())) d; rollback;`).split("\n").pop();
            expect(differing).toBe("0");
        });

        it("list and by-id reads use indexes and stay fast", async () => {
            const [owner, member] = perfUsers;
            const someProject = sql(`select project_id from public.project_org_access_overrides where org_id = '${perfOrg}' and user_id = '${member.id}' limit 1`);
            expect(someProject).toMatch(/^[0-9a-f-]{36}$/);
            const cases: [RlsUser, string][] = [
                [member, "select id, name from public.projects order by updated_at desc limit 50"],
                [member, `select * from public.projects where id = '${someProject}'`],
                [member, `select * from public.project_subfolders where project_id = '${someProject}'`],
                [member, "select count(*) from public.project_subfolders"],
                [owner, `select id from public.projects where org_id = '${perfOrg}' and archived_at is null`],
                [owner, "select project_id from public.project_access_grants"],
                [member, "select project_id, role from public.project_org_access_overrides"],
            ];
            for (const [user, query] of cases) {
                const plan = explain(user, query);
                const ms = executionMs(plan);
                console.info(`[rls perf] ${ms.toFixed(1)} ms  ${query}`);
                expect({ query, slow: ms > 500 }).toEqual({ query, slow: false });
                // No per-row role function over the table: the policy is one
                // hashed subplan.
                expect(plan).toMatch(/hashed SubPlan/);
            }
            for (const [user, query] of cases) {
                const table = query.match(/from public\.(\w+)/)![1];
                const started = performance.now();
                const columns = table === "project_access_grants" ? "id, project_id, email, role"
                    : table === "project_org_access_overrides" ? "id, project_id, user_id, role" : "*";
                const { error } = await user.db.from(table).select(columns).limit(1000);
                expect(error).toBeNull();
                console.info(`[rls perf] PostgREST ${table}: ${(performance.now() - started).toFixed(0)} ms`);
            }
            const started = performance.now();
            const overview = await owner.db.rpc("get_projects_overview", {
                p_user_id: owner.id, p_user_email: owner.email, p_scope: "all", p_limit: 20, p_offset: 0,
                p_search_term: null, p_sort_key: "created", p_sort_direction: "desc", p_practice: null, p_owner_user_id: null,
            });
            expect(overview.error).toBeNull();
            console.info(`[rls perf] get_projects_overview page as the org owner: ${(performance.now() - started).toFixed(0)} ms`);
        });
    });
});
