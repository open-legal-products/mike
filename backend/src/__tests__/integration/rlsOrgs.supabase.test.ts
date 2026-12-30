import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    acceptInvitation,
    cancelInvitation,
    createInvitation,
    createOrg,
    declineInvitation,
    listInvitations,
    listMyInvitations,
    resendInvitation,
    updateMember,
} from "../../lib/orgs";
import { insertAuditEvent } from "../../lib/audit";
import { queryEvents } from "../../lib/auditExport";
import { hasOrgPrivateContentAccess } from "../../lib/orgPrivateContent";
import { isPersonalOrg, teamOrgIdsAmong } from "../../lib/personalOrgs";
import { setOrgMemberDataPolicy } from "../../modules/orgs/orgs.memberDataPolicy";
import {
    createRlsStack,
    outcome,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
    asDb,
    expectRefused,
} from "../helpers/rlsStack";

// Organizations and the audit ledger as the signed-in user
// (migration 20261229_13_rls_orgs.sql). Every case acts through `user.db`,
// the path the backend takes in DB_ACCESS_MODE=user, and reads the result
// back with a direct database session, which no policy filters.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

const one = (statement: string) => sql(statement).split("\n").pop() ?? "";
const count = (statement: string) => Number(one(statement));
const q = (value: string) => `'${value.replace(/'/g, "''")}'`;

maybeDescribe("organizations and audit as the signed-in user", () => {
    let stack: RlsStack;
    // Organization A (team): owner, admin (may open private content),
    // plainAdmin (may not), member, leaver.
    let owner: RlsUser;
    let admin: RlsUser;
    let plainAdmin: RlsUser;
    let member: RlsUser;
    let leaver: RlsUser;
    // Owner of organization B, and nothing in A.
    let stranger: RlsUser;
    // Has a pending invitation to A at their confirmed address.
    let invitee: RlsUser;
    // Address not confirmed; an invitation to A matches it.
    let unconfirmed: RlsUser;
    let orgA: string;
    let orgB: string;
    let deletedOrg: string;
    let memberProject: string;
    let strangerProject: string;
    let inviteeInvitation: string;
    let unconfirmedInvitation: string;
    const tag = Math.random().toString(36).slice(2, 8);

    const personalOrgOf = (user: RlsUser) =>
        one(`select id from public.organizations where personal_user_id = ${q(user.id)}`);
    const roleIn = (org: string, user: RlsUser) =>
        one(`select coalesce((select role from public.org_members where org_id = ${q(org)} and user_id = ${q(user.id)}), '')`);
    const addMember = (org: string, user: RlsUser, role: string, privateContent = false) =>
        sql(`insert into public.org_members (org_id, user_id, role, can_access_private_content)
             values (${q(org)}, ${q(user.id)}, ${q(role)}, ${privateContent})`);

    beforeAll(async () => {
        stack = createRlsStack();
        [owner, admin, plainAdmin, member, leaver, stranger, invitee] = await Promise.all([
            stack.createUser("org-owner"),
            stack.createUser("org-admin"),
            stack.createUser("org-plain-admin"),
            stack.createUser("org-member"),
            stack.createUser("org-leaver"),
            stack.createUser("org-stranger"),
            stack.createUser("org-invitee"),
        ]);
        unconfirmed = await stack.createUser("org-unconfirmed", { confirmed: false });

        orgA = one(`insert into public.organizations (name, created_by) values ('Org A ${tag}', ${q(owner.id)}) returning id`);
        orgB = one(`insert into public.organizations (name, created_by) values ('Org B ${tag}', ${q(stranger.id)}) returning id`);
        deletedOrg = one(`insert into public.organizations (name, created_by) values ('Gone ${tag}', ${q(owner.id)}) returning id`);
        addMember(orgA, owner, "owner");
        addMember(orgA, admin, "admin", true);
        addMember(orgA, plainAdmin, "admin");
        addMember(orgA, member, "member");
        addMember(orgA, leaver, "member");
        addMember(orgB, stranger, "owner");
        addMember(deletedOrg, owner, "owner");
        addMember(deletedOrg, member, "member");
        sql(`update public.organizations set deleted_at = now(), purge_after = now() + interval '30 days' where id = ${q(deletedOrg)}`);

        memberProject = one(`insert into public.projects (name, user_id, org_id, visibility)
            values ('Member secret ${tag}', ${q(member.id)}, ${q(orgA)}, 'private') returning id`);
        strangerProject = one(`insert into public.projects (name, user_id, org_id, visibility)
            values ('Stranger matter ${tag}', ${q(stranger.id)}, ${q(orgB)}, 'private') returning id`);

        inviteeInvitation = one(`insert into public.org_invitations (org_id, email, role, invited_by)
            values (${q(orgA)}, ${q(invitee.email)}, 'member', ${q(owner.id)}) returning id`);
        unconfirmedInvitation = one(`insert into public.org_invitations (org_id, email, role, invited_by)
            values (${q(orgA)}, ${q(unconfirmed.email)}, 'admin', ${q(owner.id)}) returning id`);

        sql(`insert into public.org_logos (org_id, content_type, data_base64, updated_by)
             values (${q(orgB)}, 'image/png', 'iVBORw0KGgo=', ${q(stranger.id)})`);
        sql(`insert into public.org_api_keys (org_id, provider, encrypted_key, iv, auth_tag)
             values (${q(orgA)}, 'claude', 'enc-a', 'iv-a', 'tag-a'),
                    (${q(orgB)}, 'claude', 'enc-b', 'iv-b', 'tag-b')`);
        sql(`insert into public.org_router_models (org_id, router, model_id) values
             (${q(orgA)}, 'openrouter', 'model-a'), (${q(orgB)}, 'openrouter', 'model-b')`);
        sql(`insert into public.audit_events (user_id, org_id, action, title) values
             (${q(member.id)}, ${q(orgA)}, 'chat.message', 'member event'),
             (${q(member.id)}, null, 'chat.message', 'member personal event'),
             (${q(stranger.id)}, ${q(orgB)}, 'chat.message', 'stranger event'),
             (${q(admin.id)}, ${q(orgA)}, 'chat.message', 'admin event')`);
    }, 120_000);

    afterAll(async () => {
        for (const org of [orgA, orgB, deletedOrg].filter(Boolean)) {
            sql(`delete from public.projects where org_id = ${q(org)}`);
            sql(`delete from public.audit_events where org_id = ${q(org)}`);
            sql(`delete from public.organizations where id = ${q(org)}`);
        }
        sql(`delete from public.organizations where created_by in (${[owner, admin, member, stranger].map((u) => q(u.id)).join(",")}) and kind = 'team'`);
        await stack.cleanup();
    }, 120_000);

    // -----------------------------------------------------------------------
    // The request gate
    // -----------------------------------------------------------------------

    it("refuses this domain's tables and functions without the gate header", async () => {
        await expectRefused(member.direct.from("organizations").select("id"));
        await expectRefused(member.direct.from("audit_events").select("id"));
        await expectRefused(member.direct.rpc("personal_org_ids_among", { p_org_ids: [orgA] }));
    });

    // -----------------------------------------------------------------------
    // organizations
    // -----------------------------------------------------------------------

    describe("organizations", () => {
        it("lists exactly the caller's live organizations, plus deleted ones they own", async () => {
            const ids = async (user: RlsUser) =>
                ((await user.db.from("organizations").select("id")).data ?? []).map((row) => row.id).sort();
            expect(await ids(member)).toEqual([orgA, personalOrgOf(member)].sort());
            expect(await ids(stranger)).toEqual([orgB, personalOrgOf(stranger)].sort());
            expect(await ids(owner)).toEqual([orgA, deletedOrg, personalOrgOf(owner)].sort());
            // Invited, not a member: nothing of the organization.
            expect(await ids(invitee)).toEqual([personalOrgOf(invitee)]);
        });

        it("hides another organization by id", async () => {
            expect(await outcome(member.db.from("organizations").select("*").eq("id", orgB))).toEqual({ rows: 0, errorCode: null });
            expect(await outcome(stranger.db.from("organizations").select("*").eq("id", personalOrgOf(member)))).toEqual({ rows: 0, errorCode: null });
        });

        it("lets owners and admins rename a team organization, nobody else", async () => {
            const nameOf = () => one(`select name from public.organizations where id = ${q(orgA)}`);
            const renamed = await admin.db.from("organizations").update({ name: `Org A renamed ${tag}` }).eq("id", orgA).select("id");
            expect(renamed.error).toBeNull();
            expect(renamed.data).toHaveLength(1);
            expect(nameOf()).toBe(`Org A renamed ${tag}`);

            for (const user of [member, stranger, invitee]) {
                const attempt = await outcome(user.db.from("organizations").update({ name: "hijacked" }).eq("id", orgA).select("id"));
                expect(attempt.rows).toBe(0);
            }
            expect(await outcome(admin.db.from("organizations").update({ name: "hijacked" }).eq("id", orgB).select("id"))).toEqual({ rows: 0, errorCode: null });
            expect(nameOf()).toBe(`Org A renamed ${tag}`);
            expect(one(`select name from public.organizations where id = ${q(orgB)}`)).toBe(`Org B ${tag}`);
        });

        it("refuses a blank name", async () => {
            const blank = await outcome(owner.db.from("organizations").update({ name: "  " }).eq("id", orgA).select("id"));
            expect(blank.errorCode).toBe("42501");
            expect(one(`select name from public.organizations where id = ${q(orgA)}`)).not.toBe("  ");
        });

        it("does not let anyone administer a personal organization or a deleted one", async () => {
            const personal = personalOrgOf(owner);
            expect((await outcome(owner.db.from("organizations").update({ name: "Mine" }).eq("id", personal).select("id"))).rows).toBe(0);
            expect(one(`select name from public.organizations where id = ${q(personal)}`)).toBe("Personal");
            expect((await outcome(owner.db.from("organizations").update({ name: "Back" }).eq("id", deletedOrg).select("id"))).rows).toBe(0);
        });

        it.each([
            ["kind", "personal"],
            ["personal_user_id", "00000000-0000-0000-0000-000000000001"],
            ["created_by", "00000000-0000-0000-0000-000000000001"],
            ["deleted_at", "2026-01-01T00:00:00Z"],
            ["purge_after", "2030-01-01T00:00:00Z"],
            ["logo_updated_at", "2026-01-01T00:00:00Z"],
            ["allow_personal_api_keys", true],
            ["created_at", "2020-01-01T00:00:00Z"],
        ])("refuses writes to the server-owned column %s", async (column, value) => {
            const before = one(`select to_jsonb(o) - 'updated_at' - 'name' from public.organizations o where id = ${q(orgA)}`);
            const attempt = await outcome(owner.db.from("organizations").update({ [column]: value }).eq("id", orgA).select("id"));
            expect(attempt.errorCode).toBe("42501");
            expect(one(`select to_jsonb(o) - 'updated_at' - 'name' from public.organizations o where id = ${q(orgA)}`)).toBe(before);
        });

        it("lets only owners change the member data policy", async () => {
            const policy = () => one(`select allow_member_exports from public.organizations where id = ${q(orgA)}`);
            expect(policy()).toBe("f");
            const byAdmin = await outcome(admin.db.from("organizations").update({ allow_member_exports: true }).eq("id", orgA).select("id"));
            expect(byAdmin.errorCode).toBe("42501");
            expect(policy()).toBe("f");
            const byOwner = await owner.db.from("organizations").update({ allow_member_exports: true }).eq("id", orgA).select("id");
            expect(byOwner.error).toBeNull();
            expect(policy()).toBe("t");
            // An admin may still save preferences alongside an unchanged value.
            const prefs = await admin.db.from("organizations")
                .update({ quick_actions_visible: false, allow_member_exports: true }).eq("id", orgA).select("id");
            expect(prefs.error).toBeNull();
            sql(`update public.organizations set allow_member_exports = false, quick_actions_visible = true where id = ${q(orgA)}`);
        });

        it("cannot be inserted or deleted directly", async () => {
            const direct = await member.db.from("organizations").insert({ name: `Direct ${tag}`, created_by: member.id });
            expect(direct.error?.code).toBe("42501");
            expect(count(`select count(*) from public.organizations where name = 'Direct ${tag}'`)).toBe(0);
            expect((await outcome(owner.db.from("organizations").delete().eq("id", orgA).select("id"))).errorCode).toBe("42501");
            expect(count(`select count(*) from public.organizations where id = ${q(orgA)}`)).toBe(1);
        });
    });

    // -----------------------------------------------------------------------
    // org_members and active_org_members
    // -----------------------------------------------------------------------

    describe("org_members", () => {
        it("shows a member their organizations' rosters and their own memberships, nothing else", async () => {
            const rows = (await member.db.from("org_members").select("org_id, user_id")).data ?? [];
            const expected = count(`select count(*) from public.org_members where org_id = ${q(orgA)}`) + 2; // + personal + own row in the deleted org
            expect(rows).toHaveLength(expected);
            expect(rows.filter((row) => row.org_id === orgB)).toEqual([]);
            // A deleted organization shows only the caller's own row.
            expect(rows.filter((row) => row.org_id === deletedOrg)).toEqual([{ org_id: deletedOrg, user_id: member.id }]);

            const strangerRows = (await stranger.db.from("org_members").select("org_id")).data ?? [];
            expect(strangerRows.map((row) => row.org_id).sort()).toEqual([orgB, personalOrgOf(stranger)].sort());
        });

        it("serves the active_org_members view through the same rules", async () => {
            const rows = (await member.db.from("active_org_members").select("org_id")).data ?? [];
            expect(new Set(rows.map((row) => row.org_id))).toEqual(new Set([orgA, personalOrgOf(member)]));
            expect((await stranger.db.from("active_org_members").select("org_id").eq("org_id", orgA)).data).toEqual([]);
        });

        it("cannot be written directly: no joining, promoting or removing", async () => {
            expect((await outcome(stranger.db.from("org_members").insert({ org_id: orgA, user_id: stranger.id, role: "owner" }))).errorCode).toBe("42501");
            expect((await outcome(member.db.from("org_members").update({ role: "owner" }).eq("org_id", orgA).eq("user_id", member.id))).errorCode).toBe("42501");
            expect((await outcome(plainAdmin.db.from("org_members").update({ can_access_private_content: true }).eq("user_id", plainAdmin.id))).errorCode).toBe("42501");
            expect((await outcome(owner.db.from("org_members").delete().eq("org_id", orgA).eq("user_id", member.id))).errorCode).toBe("42501");
            expect(roleIn(orgA, stranger)).toBe("");
            expect(roleIn(orgA, member)).toBe("member");
            expect(one(`select can_access_private_content from public.org_members where org_id = ${q(orgA)} and user_id = ${q(plainAdmin.id)}`)).toBe("f");
        });
    });

    // -----------------------------------------------------------------------
    // Membership functions
    // -----------------------------------------------------------------------

    describe("creating, deleting and restoring organizations", () => {
        it("creates an organization with the caller as its only owner", async () => {
            const { data, error } = await stranger.db.rpc("create_organization", { p_name: ` New ${tag} `, p_actor_id: stranger.id });
            expect(error).toBeNull();
            const created = (data as { id: string; name: string }[])[0];
            expect(created.name).toBe(`New ${tag}`);
            expect(sql(`select user_id || ':' || role from public.org_members where org_id = ${q(created.id)}`)).toBe(`${stranger.id}:owner`);
            expect(one(`select created_by from public.organizations where id = ${q(created.id)}`)).toBe(stranger.id);
        });

        it("refuses to create one in somebody else's name", async () => {
            const before = count(`select count(*) from public.organizations where created_by = ${q(owner.id)}`);
            const { error } = await stranger.db.rpc("create_organization", { p_name: "Spoof", p_actor_id: owner.id });
            expect(error?.code).toBe("42501");
            expect(count(`select count(*) from public.organizations where created_by = ${q(owner.id)}`)).toBe(before);
        });

        it("lets only an owner delete, and only as themselves", async () => {
            const org = one(`insert into public.organizations (name, created_by) values ('Doomed ${tag}', ${q(owner.id)}) returning id`);
            addMember(org, owner, "owner");
            addMember(org, admin, "admin");
            addMember(org, member, "member");
            expect((await admin.db.rpc("soft_delete_organization", { p_org_id: org, p_actor_id: admin.id })).error?.code).toBe("42501");
            expect((await admin.db.rpc("soft_delete_organization", { p_org_id: org, p_actor_id: owner.id })).error?.code).toBe("42501");
            expect((await stranger.db.rpc("soft_delete_organization", { p_org_id: org, p_actor_id: stranger.id })).error?.code).toBe("P0002");
            expect(one(`select deleted_at is null from public.organizations where id = ${q(org)}`)).toBe("t");

            expect((await owner.db.rpc("soft_delete_organization", { p_org_id: org, p_actor_id: owner.id })).error).toBeNull();
            expect(one(`select deleted_at is not null from public.organizations where id = ${q(org)}`)).toBe("t");
            // A deleted organization grants its members nothing.
            expect((await member.db.from("organizations").select("id").eq("id", org)).data).toEqual([]);
            expect((await member.db.from("org_members").select("user_id").eq("org_id", org)).data).toEqual([{ user_id: member.id }]);
            // Its owner still sees it, to restore it.
            expect((await owner.db.from("organizations").select("id").eq("id", org)).data).toEqual([{ id: org }]);

            expect((await admin.db.rpc("restore_organization", { p_org_id: org, p_actor_id: admin.id })).error?.code).toBe("42501");
            expect((await member.db.rpc("restore_organization", { p_org_id: org, p_actor_id: owner.id })).error?.code).toBe("42501");
            expect((await owner.db.rpc("restore_organization", { p_org_id: org, p_actor_id: owner.id })).error).toBeNull();
            expect(one(`select deleted_at is null from public.organizations where id = ${q(org)}`)).toBe("t");
        });

        it("answers which ids are personal organizations, and nothing more", async () => {
            const { data, error } = await stranger.db.rpc("personal_org_ids_among", {
                p_org_ids: [orgA, personalOrgOf(member), personalOrgOf(stranger), "00000000-0000-0000-0000-000000000000"],
            });
            expect(error).toBeNull();
            expect((data as string[]).sort()).toEqual([personalOrgOf(member), personalOrgOf(stranger)].sort());
        });
    });

    describe("roles", () => {
        it("lets an owner promote a member and refuses everyone else", async () => {
            const target = await stack.createUser("org-promotee");
            addMember(orgA, target, "member");
            const change = (actor: RlsUser, actorId: string, role: string) =>
                actor.db.rpc("set_org_member_role", { p_org_id: orgA, p_actor_id: actorId, p_target_user_id: target.id, p_role: role });

            expect((await change(member, member.id, "admin")).error?.code).toBe("42501");
            // An admin may not appoint an admin, nor an owner.
            expect((await change(admin, admin.id, "admin")).error?.code).toBe("42501");
            expect((await change(admin, admin.id, "owner")).error?.code).toBe("42501");
            // Nobody acts in another person's name.
            expect((await change(admin, owner.id, "admin")).error?.code).toBe("42501");
            expect((await change(stranger, stranger.id, "admin")).error?.code).toBe("P0002");
            expect(roleIn(orgA, target)).toBe("member");

            const promoted = await change(owner, owner.id, "admin");
            expect(promoted.error).toBeNull();
            expect(roleIn(orgA, target)).toBe("admin");
            // An admin cannot act on a peer.
            expect((await change(plainAdmin, plainAdmin.id, "member")).error?.code).toBe("42501");
            expect(roleIn(orgA, target)).toBe("admin");
            // Personal organizations keep their single owner.
            const personal = personalOrgOf(owner);
            expect((await owner.db.rpc("set_org_member_role", { p_org_id: personal, p_actor_id: owner.id, p_target_user_id: owner.id, p_role: "member" })).error?.code).toBe("P0002");
            expect(roleIn(personal, owner)).toBe("owner");
        });

        it("keeps the last owner", async () => {
            const { error } = await owner.db.rpc("set_org_member_role", { p_org_id: orgA, p_actor_id: owner.id, p_target_user_id: owner.id, p_role: "admin" });
            expect(error?.code).toBe("23514");
            expect(roleIn(orgA, owner)).toBe("owner");
        });
    });

    describe("departures", () => {
        it("previews a removal only for somebody who could remove each member", async () => {
            const preview = (actor: RlsUser, actorId: string, targets: string[]) =>
                actor.db.rpc("org_member_departure_preview", { p_org_id: orgA, p_user_ids: targets, p_actor_id: actorId });
            expect((await preview(admin, admin.id, [member.id])).error).toBeNull();
            expect((await preview(member, member.id, [member.id])).error).toBeNull();
            const items = (await preview(owner, owner.id, [member.id])).data as { kind: string; item_id: string; title: string | null }[];
            expect(items).toEqual([expect.objectContaining({ kind: "project", item_id: memberProject, title: null })]);

            expect((await preview(member, member.id, [admin.id])).error?.code).toBe("42501");
            expect((await preview(admin, admin.id, [plainAdmin.id])).error?.code).toBe("42501");
            expect((await preview(admin, admin.id, [owner.id])).error?.code).toBe("42501");
            expect((await preview(stranger, stranger.id, [member.id])).error?.code).toBe("42501");
            expect((await preview(stranger, owner.id, [member.id])).error?.code).toBe("42501");
            // The internal function is not reachable.
            expect((await stranger.db.rpc("org_members_departure_items", { p_org_id: orgA, p_user_ids: [member.id] })).error).not.toBeNull();
        });

        it("removes a member only for someone who outranks them, and they lose access at once", async () => {
            const target = await stack.createUser("org-removed");
            addMember(orgA, target, "member");
            expect((await target.db.from("organizations").select("id").eq("id", orgA)).data).toHaveLength(1);

            const remove = (actor: RlsUser, actorId: string, userId: string) =>
                actor.db.rpc("remove_org_member", { p_org_id: orgA, p_user_id: userId, p_actor_id: actorId, p_successor_id: null });
            expect((await remove(member, member.id, target.id)).error?.code).toBe("42501");
            expect((await remove(stranger, stranger.id, target.id)).error?.code).toBe("P0002");
            expect((await remove(member, admin.id, target.id)).error?.code).toBe("42501");
            expect((await remove(admin, admin.id, plainAdmin.id)).error?.code).toBe("42501");
            expect(roleIn(orgA, target)).toBe("member");
            expect(roleIn(orgA, plainAdmin)).toBe("admin");

            expect((await remove(admin, admin.id, target.id)).error).toBeNull();
            expect(roleIn(orgA, target)).toBe("");
            expect((await target.db.from("organizations").select("id").eq("id", orgA)).data).toEqual([]);
            expect((await target.db.from("org_members").select("user_id").eq("org_id", orgA)).data).toEqual([]);
            expect((await target.db.from("org_api_keys" as never).select("*"))).toMatchObject({ data: null });
            expect((await target.db.rpc("org_api_key_status", { p_org_id: orgA })).data).toEqual([]);
        });

        it("lets a member leave, and cannot remove a member of a deleted organization", async () => {
            expect((await member.db.rpc("remove_org_member", { p_org_id: deletedOrg, p_user_id: member.id, p_actor_id: member.id })).error?.code).toBe("P0002");
            expect(roleIn(deletedOrg, member)).toBe("member");
            const { error } = await leaver.db.rpc("remove_org_member", { p_org_id: orgA, p_user_id: leaver.id, p_actor_id: leaver.id });
            expect(error).toBeNull();
            expect(roleIn(orgA, leaver)).toBe("");
        });
    });

    // -----------------------------------------------------------------------
    // Invitations
    // -----------------------------------------------------------------------

    describe("org_invitations", () => {
        it("is closed to direct access", async () => {
            expect((await outcome(owner.db.from("org_invitations").select("id"))).errorCode).toBe("42501");
            expect((await outcome(invitee.db.from("org_invitations").select("id"))).errorCode).toBe("42501");
            expect((await outcome(stranger.db.from("org_invitations").insert({ org_id: orgA, email: stranger.email, role: "admin" }))).errorCode).toBe("42501");
            expect((await outcome(invitee.db.from("org_invitations").update({ role: "admin" }).eq("id", inviteeInvitation))).errorCode).toBe("42501");
            expect((await outcome(owner.db.from("org_invitations").delete().eq("id", inviteeInvitation))).errorCode).toBe("42501");
            expect(one(`select role || ':' || status from public.org_invitations where id = ${q(inviteeInvitation)}`)).toBe("member:pending");
        });

        it("lets admins invite at a role they may appoint", async () => {
            const invite = (actor: RlsUser, actorId: string, email: string, role: string) =>
                actor.db.rpc("create_org_invitation", { p_org_id: orgA, p_actor_id: actorId, p_email: email, p_role: role });
            const fresh = `fresh-${tag}@test.local`;
            const created = await invite(admin, admin.id, fresh.toUpperCase(), "member");
            expect(created.error).toBeNull();
            expect((created.data as { outcome: string }[])[0].outcome).toBe("created");
            expect(one(`select role || ':' || invited_by from public.org_invitations where org_id = ${q(orgA)} and email = ${q(fresh)}`)).toBe(`member:${admin.id}`);

            expect((await invite(admin, admin.id, fresh, "member")).data).toEqual([{ outcome: "pending_exists", invitation: null }]);
            expect((await invite(admin, admin.id, `boss-${tag}@test.local`, "admin")).data).toEqual([{ outcome: "owner_required", invitation: null }]);
            expect((await invite(member, member.id, `x-${tag}@test.local`, "member")).data).toEqual([{ outcome: "forbidden", invitation: null }]);
            expect((await invite(stranger, stranger.id, `x-${tag}@test.local`, "member")).data).toEqual([{ outcome: "not_found", invitation: null }]);
            expect((await invite(admin, admin.id, member.email, "member")).data).toEqual([{ outcome: "member_exists", invitation: null }]);
            expect((await invite(stranger, owner.id, `x-${tag}@test.local`, "member")).error?.code).toBe("42501");
            expect((await invite(admin, admin.id, "x", "owner")).error?.code).toBe("22023");
            expect(count(`select count(*) from public.org_invitations where email like 'x-${tag}%' or email like 'boss-${tag}%'`)).toBe(0);
            // A personal organization takes no invitations, even from its owner.
            expect((await owner.db.rpc("create_org_invitation", { p_org_id: personalOrgOf(owner), p_actor_id: owner.id, p_email: `p-${tag}@test.local`, p_role: "member" })).data)
                .toEqual([{ outcome: "not_found", invitation: null }]);

            // An expired invitation is renewed in place.
            sql(`update public.org_invitations set expires_at = now() - interval '1 day' where org_id = ${q(orgA)} and email = ${q(fresh)}`);
            expect(((await invite(owner, owner.id, fresh, "admin")).data as { outcome: string }[])[0].outcome).toBe("refreshed");
            expect(count(`select count(*) from public.org_invitations where org_id = ${q(orgA)} and email = ${q(fresh)}`)).toBe(1);
            expect(one(`select role from public.org_invitations where org_id = ${q(orgA)} and email = ${q(fresh)}`)).toBe("admin");
        });

        it("shows the roster of invitations to owners and admins only", async () => {
            const list = (actor: RlsUser, actorId: string) => actor.db.rpc("list_org_invitations", { p_org_id: orgA, p_actor_id: actorId });
            const rows = (await list(admin, admin.id)).data as { id: string; invited_by_email: string | null }[];
            expect(rows.map((row) => row.id)).toEqual(expect.arrayContaining([inviteeInvitation, unconfirmedInvitation]));
            expect(rows.find((row) => row.id === inviteeInvitation)?.invited_by_email).toBe(owner.email);
            expect((await list(member, member.id)).error?.code).toBe("42501");
            expect((await list(stranger, stranger.id)).error?.code).toBe("42501");
            expect((await list(stranger, admin.id)).error?.code).toBe("42501");
        });

        it("cancels and resends only for those who may appoint the role", async () => {
            const pending = one(`insert into public.org_invitations (org_id, email, role, invited_by)
                values (${q(orgA)}, 'cancel-${tag}@test.local', 'admin', ${q(owner.id)}) returning id`);
            const change = (actor: RlsUser, actorId: string, action: string) =>
                actor.db.rpc("change_org_invitation", { p_org_id: orgA, p_actor_id: actorId, p_invitation_id: pending, p_action: action });
            expect(((await change(admin, admin.id, "cancel")).data as { outcome: string }[])[0].outcome).toBe("owner_required");
            expect(((await change(member, member.id, "cancel")).data as { outcome: string }[])[0].outcome).toBe("forbidden");
            expect(((await change(stranger, stranger.id, "resend")).data as { outcome: string }[])[0].outcome).toBe("not_found");
            expect((await change(admin, owner.id, "cancel")).error?.code).toBe("42501");
            // An id from another organization names nothing here.
            expect(((await stranger.db.rpc("change_org_invitation", { p_org_id: orgB, p_actor_id: stranger.id, p_invitation_id: pending, p_action: "cancel" })).data as { outcome: string }[])[0].outcome).toBe("not_found");
            expect(one(`select status from public.org_invitations where id = ${q(pending)}`)).toBe("pending");

            expect(((await change(owner, owner.id, "resend")).data as { outcome: string }[])[0].outcome).toBe("resent");
            expect(((await change(owner, owner.id, "cancel")).data as { outcome: string }[])[0].outcome).toBe("cancelled");
            expect(one(`select status from public.org_invitations where id = ${q(pending)}`)).toBe("cancelled");
        });

        it("shows an invitee their own invitations by confirmed address, and nobody else's", async () => {
            const mine = await invitee.db.rpc("list_my_org_invitations", { p_user_email: invitee.email });
            expect(mine.error).toBeNull();
            expect(mine.data).toEqual([expect.objectContaining({ id: inviteeInvitation, org_name: expect.stringContaining("Org A"), role: "member" })]);
            // Asking with somebody else's address is refused.
            expect((await stranger.db.rpc("list_my_org_invitations", { p_user_email: invitee.email })).error?.code).toBe("42501");
            // An unconfirmed address matches nothing, even its own invitation.
            expect((await unconfirmed.db.rpc("list_my_org_invitations", { p_user_email: unconfirmed.email })).error?.code).toBe("42501");
            expect((await unconfirmed.db.rpc("list_my_org_invitations", { p_user_email: "" })).data).toEqual([]);
        });

        it("lets only the addressed, confirmed account answer", async () => {
            const answer = (user: RlsUser, userId: string, email: string, id: string, accept = true) =>
                user.db.rpc("answer_org_invitation", { p_invitation_id: id, p_user_id: userId, p_user_email: email, p_accept: accept });
            expect((await answer(stranger, stranger.id, stranger.email, inviteeInvitation)).data).toEqual([expect.objectContaining({ outcome: "not_found" })]);
            expect((await answer(stranger, stranger.id, invitee.email, inviteeInvitation)).error?.code).toBe("42501");
            expect((await answer(stranger, invitee.id, invitee.email, inviteeInvitation)).error?.code).toBe("42501");
            expect((await answer(unconfirmed, unconfirmed.id, unconfirmed.email, unconfirmedInvitation)).error?.code).toBe("42501");
            expect((await answer(unconfirmed, unconfirmed.id, "", unconfirmedInvitation)).data).toEqual([expect.objectContaining({ outcome: "not_found" })]);
            expect(roleIn(orgA, unconfirmed)).toBe("");
            expect(roleIn(orgA, stranger)).toBe("");
            expect(one(`select status from public.org_invitations where id = ${q(unconfirmedInvitation)}`)).toBe("pending");

            const accepted = await answer(invitee, invitee.id, invitee.email, inviteeInvitation);
            expect(accepted.data).toEqual([expect.objectContaining({ outcome: "accepted", org_id: orgA, role: "member" })]);
            expect(roleIn(orgA, invitee)).toBe("member");
            expect(one(`select status from public.org_invitations where id = ${q(inviteeInvitation)}`)).toBe("accepted");
            expect((await answer(invitee, invitee.id, invitee.email, inviteeInvitation)).data).toEqual([expect.objectContaining({ outcome: "answered" })]);
            // Now a member, they see the organization.
            expect((await invitee.db.from("organizations").select("id").eq("id", orgA)).data).toEqual([{ id: orgA }]);
        });

        it("promotes an existing member who accepts a stronger invitation, as the user and with the secret key", async () => {
            // invitee joined orgA as a member above.
            const promote = one(`insert into public.org_invitations (org_id, email, role, invited_by)
                values (${q(orgA)}, ${q(invitee.email)}, 'admin', ${q(stranger.id)}) returning id`);
            const accepted = await invitee.db.rpc("answer_org_invitation", { p_invitation_id: promote, p_user_id: invitee.id, p_user_email: invitee.email, p_accept: true });
            expect(accepted.error).toBeNull();
            expect(accepted.data).toEqual([expect.objectContaining({ outcome: "accepted", org_id: orgA, role: "admin" })]);
            expect(roleIn(orgA, invitee)).toBe("admin");
            sql(`update public.org_members set role = 'member' where org_id = ${q(orgA)} and user_id = ${q(invitee.id)}`);

            const again = one(`insert into public.org_invitations (org_id, email, role, invited_by)
                values (${q(orgA)}, ${q(invitee.email)}, 'admin', ${q(stranger.id)}) returning id`);
            const byService = await stack.admin.rpc("answer_org_invitation", { p_invitation_id: again, p_user_id: invitee.id, p_user_email: invitee.email, p_accept: true });
            expect(byService.error).toBeNull();
            expect(roleIn(orgA, invitee)).toBe("admin");
            sql(`update public.org_members set role = 'member' where org_id = ${q(orgA)} and user_id = ${q(invitee.id)}`);
        });

        it("declines, and refuses an expired invitation", async () => {
            const declineMe = one(`insert into public.org_invitations (org_id, email, role, invited_by)
                values (${q(orgB)}, ${q(invitee.email)}, 'member', ${q(stranger.id)}) returning id`);
            const declined = await invitee.db.rpc("answer_org_invitation", { p_invitation_id: declineMe, p_user_id: invitee.id, p_user_email: invitee.email, p_accept: false });
            expect(declined.data).toEqual([expect.objectContaining({ outcome: "declined", org_id: orgB })]);
            expect(roleIn(orgB, invitee)).toBe("");

            const stale = one(`insert into public.org_invitations (org_id, email, role, invited_by, expires_at)
                values (${q(orgB)}, ${q(member.email)}, 'admin', ${q(stranger.id)}, now() - interval '1 minute') returning id`);
            expect((await member.db.rpc("answer_org_invitation", { p_invitation_id: stale, p_user_id: member.id, p_user_email: member.email, p_accept: true })).data)
                .toEqual([expect.objectContaining({ outcome: "expired" })]);
            expect(roleIn(orgB, member)).toBe("");
        });
    });

    // -----------------------------------------------------------------------
    // org_logos
    // -----------------------------------------------------------------------

    describe("org_logos", () => {
        const logo = (org: string, updatedBy: string) => ({
            org_id: org, content_type: "image/png", data_base64: "iVBORw0KGgoAAAA=", updated_by: updatedBy,
            updated_at: new Date().toISOString(),
        });

        it("lets owners and admins of a team organization set and remove the logo", async () => {
            const saved = await admin.db.from("org_logos").upsert(logo(orgA, admin.id), { onConflict: "org_id" });
            expect(saved.error).toBeNull();
            expect(one(`select updated_by from public.org_logos where org_id = ${q(orgA)}`)).toBe(admin.id);
            expect(one(`select logo_updated_at is not null from public.organizations where id = ${q(orgA)}`)).toBe("t");
            expect((await member.db.from("org_logos").select("org_id")).data).toEqual([{ org_id: orgA }]);

            const removed = await owner.db.from("org_logos").delete().eq("org_id", orgA).select("org_id");
            expect(removed.data).toHaveLength(1);
            expect(count(`select count(*) from public.org_logos where org_id = ${q(orgA)}`)).toBe(0);
            expect(one(`select logo_updated_at is null from public.organizations where id = ${q(orgA)}`)).toBe("t");
        });

        it("refuses members, strangers, impersonation, other organizations and personal ones", async () => {
            expect((await outcome(member.db.from("org_logos").insert(logo(orgA, member.id)))).errorCode).toBe("42501");
            expect((await outcome(admin.db.from("org_logos").insert(logo(orgA, owner.id)))).errorCode).toBe("42501");
            expect((await outcome(admin.db.from("org_logos").insert(logo(orgB, admin.id)))).errorCode).toBe("42501");
            expect((await outcome(owner.db.from("org_logos").insert(logo(personalOrgOf(owner), owner.id)))).errorCode).toBe("42501");
            expect((await member.db.from("org_logos").select("org_id").eq("org_id", orgB)).data).toEqual([]);
            expect((await outcome(member.db.from("org_logos").delete().eq("org_id", orgB).select("org_id"))).rows).toBe(0);
            expect((await outcome(admin.db.from("org_logos").update({ data_base64: "AAAA" }).eq("org_id", orgB).select("org_id"))).rows).toBe(0);
            expect(count(`select count(*) from public.org_logos where org_id = ${q(orgB)} and data_base64 = 'iVBORw0KGgo='`)).toBe(1);
            expect(count(`select count(*) from public.org_logos where org_id in (${q(orgA)}, ${q(personalOrgOf(owner))})`)).toBe(0);

            // A member sees their organization's logo but cannot change or remove it.
            sql(`insert into public.org_logos (org_id, content_type, data_base64, updated_by) values (${q(orgA)}, 'image/png', 'AAAA', ${q(admin.id)})`);
            expect((await outcome(member.db.from("org_logos").update({ data_base64: "BBBB", updated_by: member.id }).eq("org_id", orgA).select("org_id"))).rows).toBe(0);
            expect((await outcome(member.db.from("org_logos").delete().eq("org_id", orgA).select("org_id"))).rows).toBe(0);
            expect(one(`select data_base64 from public.org_logos where org_id = ${q(orgA)}`)).toBe("AAAA");
            // Nor can an admin record somebody else as the author.
            expect((await outcome(admin.db.from("org_logos").update({ data_base64: "CCCC", updated_by: owner.id }).eq("org_id", orgA))).errorCode).toBe("42501");
            // Moving a logo into another organization (here the admin's own
            // personal one, which has none) is refused.
            const adminPersonal = personalOrgOf(admin);
            expect((await outcome(admin.db.from("org_logos").update({ org_id: adminPersonal, updated_by: admin.id }).eq("org_id", orgA))).errorCode).toBe("42501");
            expect(one(`select data_base64 from public.org_logos where org_id = ${q(orgA)}`)).toBe("AAAA");
            expect(count(`select count(*) from public.org_logos where org_id = ${q(adminPersonal)}`)).toBe(0);
            sql(`delete from public.org_logos where org_id = ${q(orgA)}`);
        });
    });

    // -----------------------------------------------------------------------
    // Organization keys and model lists
    // -----------------------------------------------------------------------

    describe("org_api_keys", () => {
        it("is closed to direct access", async () => {
            expect((await outcome(owner.db.from("org_api_keys").select("*"))).errorCode).toBe("42501");
            expect((await outcome(owner.db.from("org_api_keys").insert({ org_id: orgA, provider: "openai", encrypted_key: "x", iv: "x", auth_tag: "x" }))).errorCode).toBe("42501");
            expect((await outcome(owner.db.from("org_api_keys").update({ enabled: false }).eq("org_id", orgA))).errorCode).toBe("42501");
            expect((await outcome(owner.db.from("org_api_keys").delete().eq("org_id", orgA))).errorCode).toBe("42501");
        });

        it("gives the encrypted key to members of the organization only", async () => {
            const secrets = await member.db.rpc("org_api_key_secrets", { p_org_id: orgA });
            expect(secrets.data).toEqual([expect.objectContaining({ provider: "claude", encrypted_key: "enc-a", iv: "iv-a", auth_tag: "tag-a" })]);
            expect((await member.db.rpc("org_api_key_status", { p_org_id: orgA })).data).toEqual([{ provider: "claude", settings: null, enabled: true }]);
            expect((await member.db.rpc("org_api_key_secrets", { p_org_id: orgB })).data).toEqual([]);
            expect((await invitee.db.rpc("org_api_key_secrets", { p_org_id: orgB })).data).toEqual([]);
            expect((await member.db.rpc("org_api_key_secrets", { p_org_id: deletedOrg })).data).toEqual([]);
        });

        it("lets owners and admins change keys, nobody else", async () => {
            const save = (user: RlsUser, org: string) => user.db.rpc("save_org_api_key", {
                p_org_id: org, p_provider: "openai", p_encrypted_key: "enc", p_iv: "iv", p_auth_tag: "tag", p_settings: null, p_saved_by: user.id,
            });
            expect((await save(member, orgA)).error?.code).toBe("42501");
            expect((await save(admin, orgB)).error?.code).toBe("42501");
            expect((await save(owner, personalOrgOf(owner))).error?.code).toBe("42501");
            expect(count(`select count(*) from public.org_api_keys where provider = 'openai' and org_id in (${q(orgA)}, ${q(orgB)}, ${q(personalOrgOf(owner))})`)).toBe(0);

            const spoofed = await admin.db.rpc("save_org_api_key", {
                p_org_id: orgA, p_provider: "openai", p_encrypted_key: "enc", p_iv: "iv", p_auth_tag: "tag", p_settings: null, p_saved_by: owner.id,
            });
            expect(spoofed.error?.code).toBe("42501");
            expect((await save(admin, orgA)).error).toBeNull();
            expect(one(`select updated_by from public.org_api_keys where org_id = ${q(orgA)} and provider = 'openai'`)).toBe(admin.id);

            expect((await member.db.rpc("set_org_api_key_enabled", { p_org_id: orgA, p_provider: "openai", p_enabled: false })).error?.code).toBe("42501");
            expect((await admin.db.rpc("set_org_api_key_enabled", { p_org_id: orgA, p_provider: "openai", p_enabled: false })).data).toBe("updated");
            expect(one(`select enabled from public.org_api_keys where org_id = ${q(orgA)} and provider = 'openai'`)).toBe("f");
            expect((await member.db.rpc("update_org_api_key_settings", { p_org_id: orgA, p_provider: "openai", p_settings: {} })).error?.code).toBe("42501");
            expect((await member.db.rpc("delete_org_api_key", { p_org_id: orgA, p_provider: "openai" })).error?.code).toBe("42501");
            expect((await stranger.db.rpc("delete_org_api_key", { p_org_id: orgA, p_provider: "claude" })).error?.code).toBe("42501");
            expect((await owner.db.rpc("delete_org_api_key", { p_org_id: orgA, p_provider: "openai" })).data).toBe(true);
            expect(count(`select count(*) from public.org_api_keys where org_id = ${q(orgA)}`)).toBe(1);
        });

        it("records use only for members", async () => {
            const keyB = one(`select id from public.org_api_keys where org_id = ${q(orgB)}`);
            const keyA = one(`select id from public.org_api_keys where org_id = ${q(orgA)}`);
            sql(`update public.org_api_keys set last_used_at = null where id in (${q(keyA)}, ${q(keyB)})`);
            const stale = new Date(Date.now() - 60_000).toISOString();
            await member.db.rpc("touch_org_api_key", { p_key_id: keyB, p_stale_before: stale });
            expect(one(`select last_used_at is null from public.org_api_keys where id = ${q(keyB)}`)).toBe("t");
            await member.db.rpc("touch_org_api_key", { p_key_id: keyA, p_stale_before: stale });
            expect(one(`select last_used_at is not null from public.org_api_keys where id = ${q(keyA)}`)).toBe("t");
        });
    });

    describe("org_router_models", () => {
        it("lets members read their organization's lists", async () => {
            expect((await member.db.from("org_router_models").select("model_id")).data).toEqual([{ model_id: "model-a" }]);
            expect((await stranger.db.from("org_router_models").select("model_id").eq("org_id", orgA)).data).toEqual([]);
        });

        it("is written only by owners and admins, through the function", async () => {
            expect((await outcome(admin.db.from("org_router_models").insert({ org_id: orgA, router: "openrouter", model_id: "direct" }))).errorCode).toBe("42501");
            expect((await outcome(admin.db.from("org_router_models").delete().eq("org_id", orgA))).errorCode).toBe("42501");
            const replace = (user: RlsUser, org: string, models: string[]) =>
                user.db.rpc("replace_org_router_models", { target_org_id: org, target_router: "openrouter", target_model_ids: models });
            expect((await replace(member, orgA, ["m1"])).error?.code).toBe("42501");
            expect((await replace(admin, orgB, ["m1"])).error?.code).toBe("42501");
            expect(sql(`select model_id from public.org_router_models where org_id = ${q(orgB)}`)).toBe("model-b");
            expect((await replace(admin, orgA, ["m1", "m2"])).error).toBeNull();
            expect(sql(`select string_agg(model_id, ',' order by sort_order) from public.org_router_models where org_id = ${q(orgA)}`)).toBe("m1,m2");
        });
    });

    // -----------------------------------------------------------------------
    // Ownerless items
    // -----------------------------------------------------------------------

    describe("ownerless organization items", () => {
        it("answers only an owner of the item's organization", async () => {
            const orphan = one(`insert into public.projects (name, user_id, org_id, visibility)
                values ('Orphan ${tag}', ${q(stranger.id)}, ${q(orgA)}, 'private') returning id`);
            expect((await owner.db.rpc("org_item_is_ownerless", { p_kind: "project", p_item_id: orphan })).data).toBe(true);
            expect((await admin.db.rpc("org_item_is_ownerless", { p_kind: "project", p_item_id: orphan })).data).toBe(false);
            expect((await stranger.db.rpc("org_item_is_ownerless", { p_kind: "project", p_item_id: orphan })).data).toBe(false);
            const ids = async (user: RlsUser, orgs: string[]) =>
                ((await user.db.rpc("ownerless_org_item_ids", { p_org_ids: orgs })).data as { item_id: string }[]).map((row) => row.item_id);
            expect(await ids(owner, [orgA])).toContain(orphan);
            expect(await ids(admin, [orgA])).toEqual([]);
            expect(await ids(stranger, [orgA, orgB])).toEqual([]);
            sql(`delete from public.projects where id = ${q(orphan)}`);
        });
    });

    // -----------------------------------------------------------------------
    // Private content
    // -----------------------------------------------------------------------

    describe("private content access", () => {
        const access = (user: RlsUser, userId = user.id) =>
            user.db.rpc("check_org_private_content_access", { p_org_id: orgA, p_kind: "project", p_item_id: memberProject, p_user_id: userId });
        const open = (user: RlsUser, actorId = user.id) =>
            user.db.rpc("open_org_private_content", { p_org_id: orgA, p_actor_id: actorId, p_kind: "project", p_item_id: memberProject });
        const close = (user: RlsUser, actorId = user.id) =>
            user.db.rpc("close_org_private_content", { p_org_id: orgA, p_actor_id: actorId, p_kind: "project", p_item_id: memberProject });
        const list = (user: RlsUser, actorId = user.id) =>
            user.db.rpc("list_org_private_content", { p_org_id: orgA, p_actor_id: actorId, p_limit: 50, p_offset: 0, p_search: "" });
        const grants = () => count(`select count(*) from public.org_private_content_access where item_id = ${q(memberProject)}`);

        it("is closed to direct access", async () => {
            expect((await outcome(owner.db.from("org_private_content_access").select("*"))).errorCode).toBe("42501");
            expect((await outcome(plainAdmin.db.from("org_private_content_access").insert({ org_id: orgA, user_id: plainAdmin.id, kind: "project", item_id: memberProject }))).errorCode).toBe("42501");
            expect(grants()).toBe(0);
        });

        it("gives an admin without the permission nothing", async () => {
            expect((await list(plainAdmin)).error?.code).toBe("42501");
            expect((await open(plainAdmin)).error?.code).toBe("42501");
            expect((await access(plainAdmin)).data).toBe(false);
            expect((await list(member)).error?.code).toBe("42501");
            expect((await open(member)).error?.code).toBe("42501");
            expect((await open(stranger)).error?.code).toBe("42501");
            expect(grants()).toBe(0);
        });

        it("refuses to act in another person's name", async () => {
            expect((await open(plainAdmin, owner.id)).error?.code).toBe("42501");
            expect((await list(plainAdmin, admin.id)).error?.code).toBe("42501");
            expect((await access(plainAdmin, owner.id)).error?.code).toBe("42501");
            expect((await close(plainAdmin, owner.id)).error?.code).toBe("42501");
            expect((await plainAdmin.db.rpc("list_org_private_content_access", { p_org_ids: [orgA], p_user_id: owner.id, p_offset: 0 })).error?.code).toBe("42501");
            expect(grants()).toBe(0);
        });

        it("lets an owner open, audited, and closing revokes it", async () => {
            const listed = (await list(owner)).data as { item_id: string; has_access: boolean }[];
            expect(listed).toContainEqual(expect.objectContaining({ item_id: memberProject, has_access: false }));
            expect((await open(owner)).error).toBeNull();
            expect((await access(owner)).data).toBe(true);
            expect(((await owner.db.rpc("list_org_private_content_access", { p_org_ids: [orgA], p_user_id: owner.id, p_offset: 0 })).data as { item_id: string }[]).map((row) => row.item_id)).toEqual([memberProject]);
            expect(count(`select count(*) from public.audit_events where user_id = ${q(owner.id)} and action = 'org.private_content.opened' and detail->>'item_id' = ${q(memberProject)}`)).toBe(1);
            // Somebody else's grant is not theirs.
            expect((await access(admin)).data).toBe(false);

            expect((await close(owner)).error).toBeNull();
            expect((await access(owner)).data).toBe(false);
            expect(grants()).toBe(0);
            expect(count(`select count(*) from public.audit_events where user_id = ${q(owner.id)} and action = 'org.private_content.closed'`)).toBe(1);
        });

        it("lets only an owner grant the permission, and withdrawing it revokes opened access", async () => {
            const permit = (user: RlsUser, target: RlsUser, enabled: boolean, actorId = user.id) =>
                user.db.rpc("set_org_private_content_permission", { p_org_id: orgA, p_actor_id: actorId, p_target_id: target.id, p_enabled: enabled });
            expect((await permit(admin, plainAdmin, true)).error?.code).toBe("42501");
            expect((await permit(plainAdmin, plainAdmin, true)).error?.code).toBe("42501");
            expect((await permit(plainAdmin, plainAdmin, true, owner.id)).error?.code).toBe("42501");
            expect(one(`select can_access_private_content from public.org_members where org_id = ${q(orgA)} and user_id = ${q(plainAdmin.id)}`)).toBe("f");

            expect((await permit(owner, plainAdmin, true)).error).toBeNull();
            expect((await list(plainAdmin)).error).toBeNull();
            expect((await open(plainAdmin)).error).toBeNull();
            expect((await access(plainAdmin)).data).toBe(true);

            expect((await permit(owner, plainAdmin, false)).error).toBeNull();
            expect((await access(plainAdmin)).data).toBe(false);
            expect(grants()).toBe(0);
            expect((await open(plainAdmin)).error?.code).toBe("42501");
        });

        it("withdraws opened access when the admin is demoted or the item changes hands", async () => {
            expect((await open(admin)).error).toBeNull();
            expect((await access(admin)).data).toBe(true);
            sql(`update public.projects set visibility = 'private', user_id = ${q(owner.id)} where id = ${q(memberProject)}`);
            expect(grants()).toBe(0);
            sql(`update public.projects set user_id = ${q(member.id)} where id = ${q(memberProject)}`);
            expect((await open(admin)).error).toBeNull();
            sql(`update public.org_members set role = 'member' where org_id = ${q(orgA)} and user_id = ${q(admin.id)}`);
            expect((await access(admin)).data).toBe(false);
            expect(grants()).toBe(0);
            sql(`update public.org_members set role = 'admin', can_access_private_content = true where org_id = ${q(orgA)} and user_id = ${q(admin.id)}`);
        });
    });

    // -----------------------------------------------------------------------
    // Departure archives
    // -----------------------------------------------------------------------

    describe("departure archives", () => {
        let archiveId: string;
        let departed: RlsUser;
        let archivedProject: string;

        beforeAll(async () => {
            departed = await stack.createUser("org-departed");
            addMember(orgA, departed, "member");
            archivedProject = one(`insert into public.projects (name, user_id, org_id, visibility)
                values ('Departed private ${tag}', ${q(departed.id)}, ${q(orgA)}, 'private') returning id`);
            sql(`select public.remove_org_member(${q(orgA)}, ${q(departed.id)}, ${q(owner.id)}, null)`);
            archiveId = one(`select id from public.org_departure_archives where item_id = ${q(archivedProject)}`);
        });

        it("shows archives to owners of the live organization only", async () => {
            expect(archiveId).toMatch(/^[0-9a-f-]{36}$/);
            expect((await owner.db.from("org_departure_archives").select("id").eq("id", archiveId)).data).toEqual([{ id: archiveId }]);
            for (const user of [admin, member, stranger])
                expect((await user.db.from("org_departure_archives").select("id")).data).toEqual([]);
            expect((await outcome(owner.db.from("org_departure_archives").delete().eq("id", archiveId))).errorCode).toBe("42501");
            expect((await outcome(owner.db.from("org_departure_archives").update({ expires_at: "2099-01-01" }).eq("id", archiveId))).errorCode).toBe("42501");
            expect((await outcome(owner.db.from("org_departure_events").select("*"))).errorCode).toBe("42501");
        });

        it("lists and resolves archived work only for owners acting as themselves", async () => {
            const listArchives = (user: RlsUser, actorId = user.id) =>
                user.db.rpc("list_org_departure_archives", { p_org_id: orgA, p_actor_id: actorId, p_limit: 51, p_offset: 0 });
            const listWork = (user: RlsUser, actorId = user.id) =>
                user.db.rpc("list_org_departure_work", { p_org_id: orgA, p_actor_id: actorId, p_limit: 100 });
            expect(((await listArchives(owner)).data as { id: string }[]).map((row) => row.id)).toContain(archiveId);
            expect(((await listWork(owner)).data as { id: string }[]).map((row) => row.id)).toContain(archiveId);
            expect((await listArchives(admin)).error?.code).toBe("42501");
            expect((await listWork(admin)).error?.code).toBe("42501");
            expect((await listArchives(stranger, owner.id)).error?.code).toBe("42501");
            expect((await listWork(admin, owner.id)).error?.code).toBe("42501");

            const resolve = (user: RlsUser, actorId = user.id) =>
                user.db.rpc("resolve_org_departure_archive", { p_org_id: orgA, p_archive_id: archiveId, p_actor_id: actorId, p_successor_id: member.id, p_delete: false });
            expect((await resolve(admin)).error?.code).toBe("42501");
            expect((await resolve(admin, owner.id)).error?.code).toBe("42501");
            expect((await resolve(stranger)).error?.code).toBe("42501");
            expect(count(`select count(*) from public.org_departure_archives where id = ${q(archiveId)}`)).toBe(1);

            expect((await resolve(owner)).error).toBeNull();
            expect(count(`select count(*) from public.org_departure_archives where id = ${q(archiveId)}`)).toBe(0);
            expect(one(`select archived_at is null from public.projects where id = ${q(archivedProject)}`)).toBe("t");
        });
    });

    // -----------------------------------------------------------------------
    // audit_events
    // -----------------------------------------------------------------------

    describe("audit_events", () => {
        it("shows the caller their own events and nothing else", async () => {
            const rows = (await member.db.from("audit_events").select("user_id")).data ?? [];
            expect(rows).toHaveLength(count(`select count(*) from public.audit_events where user_id = ${q(member.id)}`));
            expect(rows.every((row) => row.user_id === member.id)).toBe(true);
            expect(rows.length).toBeGreaterThanOrEqual(2);
            expect((await admin.db.from("audit_events").select("id").eq("user_id", member.id)).data).toEqual([]);
        });

        it("cannot be written, changed or erased directly", async () => {
            const before = count(`select count(*) from public.audit_events`);
            expect((await outcome(member.db.from("audit_events").insert({ user_id: member.id, action: "chat.message" }))).errorCode).toBe("42501");
            expect((await outcome(member.db.from("audit_events").update({ title: "edited" }).eq("user_id", member.id))).errorCode).toBe("42501");
            expect((await outcome(member.db.from("audit_events").delete().eq("user_id", member.id))).errorCode).toBe("42501");
            expect(count(`select count(*) from public.audit_events`)).toBe(before);
            expect(count(`select count(*) from public.audit_events where title = 'edited'`)).toBe(0);
        });

        const record = (user: RlsUser, event: Record<string, unknown>) =>
            user.db.rpc("record_audit_event", { p_user_id: user.id, p_action: "chat.message", ...event });

        it("records an event as the caller", async () => {
            const { data, error } = await record(member, { p_org_id: orgA, p_title: "x".repeat(400), p_user_email: member.email, p_project_id: memberProject });
            expect(error).toBeNull();
            expect(one(`select user_id || '|' || org_id || '|' || length(title) || '|' || user_email from public.audit_events where id = ${q(String(data))}`))
                .toBe(`${member.id}|${orgA}|300|${member.email}`);
        });

        it("refuses an event in somebody else's name", async () => {
            const before = count(`select count(*) from public.audit_events where user_id = ${q(owner.id)}`);
            expect((await member.db.rpc("record_audit_event", { p_user_id: owner.id, p_action: "chat.message" })).error?.code).toBe("42501");
            expect((await record(member, { p_user_email: owner.email })).error?.code).toBe("42501");
            expect((await record(unconfirmed, { p_user_email: unconfirmed.email })).error?.code).toBe("42501");
            expect(count(`select count(*) from public.audit_events where user_id = ${q(owner.id)}`)).toBe(before);
        });

        it("refuses an organization or object the caller cannot reach", async () => {
            const before = count(`select count(*) from public.audit_events where user_id = ${q(member.id)}`);
            expect((await record(member, { p_org_id: orgB })).error?.code).toBe("42501");
            expect((await record(member, { p_detail: { org_id: orgB } })).error?.code).toBe("42501");
            expect((await record(member, { p_project_id: strangerProject })).error?.code).toBe("42501");
            expect((await record(member, { p_detail: { skill_id: "not-a-uuid" } })).error).toBeNull();
            // Events the database writes itself cannot be forged.
            expect((await record(admin, { p_org_id: orgA, p_action: "org.private_content.opened" })).error?.code).toBe("42501");
            expect((await record(owner, { p_org_id: orgA, p_action: "org.deleted" })).error?.code).toBe("42501");
            expect((await record(member, { p_action: "Not An Action" })).error?.code).toBe("22023");
            expect((await record(member, { p_status: "done" })).error?.code).toBe("22023");
            expect((await record(member, { p_detail: ["array"] })).error?.code).toBe("22023");
            expect(count(`select count(*) from public.audit_events where user_id = ${q(member.id)}`)).toBe(before + 1);
            // An object that no longer exists (an event after a deletion) is fine.
            expect((await record(member, { p_project_id: "00000000-0000-0000-0000-00000000dead" })).error).toBeNull();
        });

        it("lets an invitee record their answer and a leaver their departure", async () => {
            const invitation = one(`insert into public.org_invitations (org_id, email, role, invited_by)
                values (${q(orgB)}, ${q(owner.email)}, 'member', ${q(stranger.id)}) returning id`);
            expect((await record(owner, { p_action: "org.invite.declined", p_detail: { org_id: orgB, invitation_id: invitation } })).error).toBeNull();
            // member holds only an expired invitation to B: that is no standing there.
            expect((await record(member, { p_action: "org.member.left", p_detail: { org_id: orgB } })).error?.code).toBe("42501");
            // leaver left organization A earlier in this suite.
            expect((await record(leaver, { p_action: "org.member.left", p_detail: { org_id: orgA } })).error).toBeNull();
            expect((await record(leaver, { p_action: "chat.message", p_detail: { org_id: orgA } })).error?.code).toBe("42501");
        });

        it("still records for any user on the trusted path", async () => {
            const { error } = await stack.admin.rpc("record_audit_event", { p_user_id: member.id, p_action: "org.private_content.opened", p_org_id: deletedOrg });
            expect(error).toBeNull();
        });

        it("holds a signed-in caller's event to a shape, and writes the backend's own as given", async () => {
            const odd = { p_surface: "Word Add-in", p_model: "m".repeat(201) };
            for (const [name, value] of Object.entries(odd)) {
                expect((await record(member, { [name]: value })).error?.code, name).toBe("22023");
            }
            const trusted = await stack.admin.rpc("record_audit_event", { p_user_id: member.id, p_action: "chat.message", ...odd });
            expect(trusted.error).toBeNull();
            expect(sql(`select surface from public.audit_events where id = '${trusted.data}'`)).toBe("Word Add-in");
        });

        it("serves an organization's log only to its owners and admins, as themselves", async () => {
            const page = (user: RlsUser, actorId = user.id, email = user.email) =>
                user.db.rpc("organization_audit_events_page", {
                    p_org_id: orgA, p_actor_id: actorId, p_actor_email: email, p_filter: {},
                    p_sort_by: "created_at", p_sort_direction: "desc", p_offset: 0, p_limit: 50,
                });
            const byAdmin = (await page(admin)).data as { total: number; events: { org_id: string }[] };
            expect(byAdmin.total).toBe(count(`select count(*) from public.audit_events where org_id = ${q(orgA)}`));
            expect(byAdmin.events.every((event) => event.org_id === orgA)).toBe(true);
            expect((await page(member)).data).toEqual({ events: [], total: 0 });
            expect((await page(stranger)).data).toEqual({ events: [], total: 0 });
            expect((await page(stranger, admin.id, admin.email)).error?.code).toBe("42501");
            expect((await page(admin, admin.id, owner.email)).error?.code).toBe("42501");

            const actors = (user: RlsUser, actorId = user.id) =>
                user.db.rpc("organization_audit_actors", { p_org_id: orgA, p_actor_id: actorId, p_search: "", p_offset: 0, p_limit: 21 });
            expect(((await actors(admin)).data as unknown[]).length).toBeGreaterThan(0);
            expect((await actors(member)).data).toEqual([]);
            expect((await actors(stranger, admin.id)).error?.code).toBe("42501");
            // The internal function is not reachable.
            expect((await admin.db.rpc("organization_audit_events", { p_org_id: orgA, p_actor_id: admin.id, p_actor_email: admin.email })).error).not.toBeNull();
        });

        it("names only organizations the caller acted in", async () => {
            const names = async (user: RlsUser, actorId = user.id) =>
                ((await user.db.rpc("audit_organization_names", { p_org_ids: [orgA, orgB], p_actor_id: actorId })).data as { id: string }[] ?? []).map((row) => row.id);
            expect(await names(member)).toEqual([orgA]);
            expect(await names(leaver)).toEqual([orgA]);
            expect((await stranger.db.rpc("audit_organization_names", { p_org_ids: [orgA], p_actor_id: member.id })).error?.code).toBe("42501");
        });
    });

    // -----------------------------------------------------------------------
    // The service layer as the signed-in user (DB_ACCESS_MODE=user)
    // -----------------------------------------------------------------------

    describe("the service layer in user mode", () => {
        const previousMode = process.env.DB_ACCESS_MODE;
        beforeAll(() => { process.env.DB_ACCESS_MODE = "user"; });
        afterAll(() => {
            if (previousMode === undefined) delete process.env.DB_ACCESS_MODE;
            else process.env.DB_ACCESS_MODE = previousMode;
        });

        it("creates an organization, invites, and the invitee joins and is promoted", async () => {
            const founder = await stack.createUser("svc-founder");
            const joiner = await stack.createUser("svc-joiner");
            const created = await createOrg(asDb(founder.db), { userId: founder.id, name: `Service ${tag}` });
            expect(created.ok).toBe(true);
            const orgId = String((created as unknown as { org: { id: string } }).org.id);

            const invited = await createInvitation(founder.db, { actorId: founder.id, actorEmail: founder.email, orgId, email: joiner.email, role: "member" });
            expect(invited).toMatchObject({ ok: true, invitation: { email: joiner.email, role: "member" } });
            expect(await createInvitation(founder.db, { actorId: founder.id, orgId, email: joiner.email, role: "member" }))
                .toMatchObject({ ok: false, kind: "conflict" });
            expect(await createInvitation(joiner.db, { actorId: joiner.id, orgId, email: "x@test.local", role: "member" }))
                .toMatchObject({ ok: false, kind: "not_found" });

            const roster = await listInvitations(founder.db, { userId: founder.id, orgId });
            expect(roster).toMatchObject({ ok: true, invitations: [expect.objectContaining({ email: joiner.email, invited_by_email: founder.email })] });
            const invitationId = String((roster as { invitations: { id: string }[] }).invitations[0].id);
            expect(await resendInvitation(founder.db, { actorId: founder.id, orgId, invitationId })).toMatchObject({ ok: true });

            const mine = await listMyInvitations(joiner.db, { userEmail: joiner.email });
            expect(mine).toMatchObject({ ok: true, invitations: [expect.objectContaining({ id: invitationId, org_name: `Service ${tag}` })] });
            expect(await acceptInvitation(stranger.db, { userId: stranger.id, userEmail: stranger.email, invitationId }))
                .toMatchObject({ ok: false, kind: "not_found" });
            expect(await acceptInvitation(joiner.db, { userId: joiner.id, userEmail: joiner.email, invitationId }))
                .toEqual({ ok: true, org_id: orgId, role: "member" });
            expect(await declineInvitation(joiner.db, { userId: joiner.id, userEmail: joiner.email, invitationId }))
                .toMatchObject({ ok: false, kind: "conflict" });
            expect(count(`select count(*) from public.audit_events where user_id = ${q(joiner.id)} and action = 'org.invite.accepted' and org_id = ${q(orgId)}`)).toBe(1);

            expect(await updateMember(joiner.db, { actorId: joiner.id, orgId, targetUserId: joiner.id, role: "owner" }))
                .toMatchObject({ ok: false, kind: "forbidden" });
            expect(await updateMember(founder.db, { actorId: founder.id, orgId, targetUserId: joiner.id, role: "admin" }))
                .toMatchObject({ ok: true, member: { role: "admin" } });
            expect(count(`select count(*) from public.audit_events where user_id = ${q(founder.id)} and org_id = ${q(orgId)}`)).toBeGreaterThanOrEqual(3);

            const cancelMe = await createInvitation(joiner.db, { actorId: joiner.id, orgId, email: `later-${tag}@test.local`, role: "member" });
            const cancelId = String((cancelMe as unknown as { invitation: { id: string } }).invitation.id);
            expect(await cancelInvitation(joiner.db, { actorId: joiner.id, orgId, invitationId: cancelId })).toEqual({ ok: true });
            expect(one(`select status from public.org_invitations where id = ${q(cancelId)}`)).toBe("cancelled");
        });

        it("changes the member data policy as an owner, and not as an admin", async () => {
            expect(await setOrgMemberDataPolicy(admin.db, { actorId: admin.id, orgId: orgA, allowExports: true, allowDeletes: false }))
                .toMatchObject({ ok: false });
            expect(await setOrgMemberDataPolicy(owner.db, { actorId: owner.id, orgId: orgA, allowExports: true, allowDeletes: true }))
                .toMatchObject({ ok: true });
            expect(one(`select allow_member_exports::text || allow_member_deletes::text from public.organizations where id = ${q(orgA)}`)).toBe("truetrue");
            sql(`update public.organizations set allow_member_exports = false, allow_member_deletes = false where id = ${q(orgA)}`);
        });

        it("records audit events through the function, as the caller", async () => {
            await insertAuditEvent(member.db, { userId: member.id, orgId: orgA, action: "chat.message", title: "service layer" });
            expect(count(`select count(*) from public.audit_events where user_id = ${q(member.id)} and title = 'service layer'`)).toBe(1);
            await expect(insertAuditEvent(member.db, { userId: owner.id, action: "chat.message" })).rejects.toThrow();
            await expect(insertAuditEvent(member.db, { userId: member.id, orgId: orgB, action: "chat.message" })).rejects.toThrow();
        });

        it("names the organizations on the caller's own audit page", async () => {
            const result = await queryEvents(leaver.db, leaver.id, leaver.email, {
                sortBy: "created_at", sortDirection: "desc", page: 1, limit: 50,
            });
            expect(result.error).toBeNull();
            const rows = (result.data ?? []) as { org_id: string | null; workspace?: string }[];
            expect(rows.some((row) => row.org_id === orgA)).toBe(true);
            expect(JSON.stringify(rows)).toContain(`Org A`);
        });

        it("answers personal-organization questions about any organization", async () => {
            expect(await isPersonalOrg(stranger.db, personalOrgOf(member))).toBe(true);
            expect(await isPersonalOrg(stranger.db, orgA)).toBe(false);
            expect(await teamOrgIdsAmong(stranger.db, [orgA, personalOrgOf(member)])).toEqual(new Set([orgA]));
        });

        it("answers private-content access only about the caller", async () => {
            expect(await hasOrgPrivateContentAccess(plainAdmin.db, orgA, plainAdmin.id, "project", memberProject)).toBe(false);
            expect(await hasOrgPrivateContentAccess(owner.db, orgA, owner.id, "project", memberProject)).toBe(false);
            sql(`insert into public.org_private_content_access (org_id, user_id, kind, item_id) values (${q(orgA)}, ${q(owner.id)}, 'project', ${q(memberProject)})`);
            expect(await hasOrgPrivateContentAccess(owner.db, orgA, owner.id, "project", memberProject)).toBe(true);
            expect(await hasOrgPrivateContentAccess(plainAdmin.db, orgA, owner.id, "project", memberProject)).toBe(false);
            sql(`delete from public.org_private_content_access where item_id = ${q(memberProject)}`);
        });
    });

    // -----------------------------------------------------------------------
    // Internal functions stay internal
    // -----------------------------------------------------------------------

    it.each([
        ["org_private_access_role", () => ({ p_org_id: orgA, p_kind: "project", p_item_id: memberProject, p_user_id: owner.id })],
        ["org_private_document_access", () => ({ p_org_id: orgA, p_document_id: memberProject, p_user_id: owner.id })],
        ["can_access_org_private_content", () => ({ p_org_id: orgA, p_user_id: owner.id })],
        ["org_default_departure_successor", () => ({ p_org_id: orgA, p_departing: [owner.id] })],
        ["prepare_account_org_departures", () => ({ p_user_id: member.id })],
        ["purge_expired_organizations", () => ({ p_limit: 1 })],
        ["expire_org_departure_archives", () => ({ p_limit: 1 })],
        ["assign_org_member_items", () => ({ p_org_id: orgA, p_from_user_id: member.id, p_to_user_id: stranger.id, p_assigned_by: stranger.id })],
        ["ensure_personal_organization", () => ({ p_user_id: stranger.id })],
        ["org_live_member_role", () => ({ p_org_id: orgA, p_user_id: owner.id })],
    ])("keeps %s out of a user's reach", async (name, args) => {
        const { error } = await stranger.db.rpc(name, args());
        expect(error).not.toBeNull();
        expect(roleIn(orgA, member)).toBe("member");
        expect(sql(`select bool_or(has_function_privilege('authenticated', p.oid, 'execute'))
            from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = ${q(name)}`)).toBe("f");
    });

    // -----------------------------------------------------------------------
    // Catalog
    // -----------------------------------------------------------------------

    it("grants authenticated exactly these privileges, and anon none", () => {
        const tables = [
            "organizations", "org_members", "org_invitations", "org_logos", "org_api_keys", "org_router_models",
            "org_departure_archives", "org_departure_events", "org_private_content_access", "audit_events", "active_org_members",
        ];
        const list = tables.map(q).join(",");
        const tableGrants = sql(`select table_name || ':' || privilege_type from information_schema.role_table_grants
            where table_schema = 'public' and grantee = 'authenticated' and table_name in (${list}) order by 1`).split("\n").filter(Boolean);
        expect(tableGrants).toEqual([
            "active_org_members:SELECT",
            "audit_events:SELECT",
            "org_departure_archives:SELECT",
            "org_logos:DELETE",
            "org_logos:SELECT",
            "org_members:SELECT",
            "org_router_models:SELECT",
            "organizations:SELECT",
        ]);
        const columnGrants = sql(`select table_name || '.' || column_name || ':' || privilege_type from information_schema.column_privileges
            where table_schema = 'public' and grantee = 'authenticated' and table_name in (${list}) and privilege_type in ('INSERT', 'UPDATE')
            order by 1`).split("\n").filter(Boolean);
        expect(columnGrants).toEqual([
            "org_logos.content_type:INSERT", "org_logos.content_type:UPDATE",
            "org_logos.data_base64:INSERT", "org_logos.data_base64:UPDATE",
            "org_logos.org_id:INSERT", "org_logos.org_id:UPDATE",
            "org_logos.updated_at:INSERT", "org_logos.updated_at:UPDATE",
            "org_logos.updated_by:INSERT", "org_logos.updated_by:UPDATE",
            "organizations.allow_member_deletes:UPDATE",
            "organizations.allow_member_exports:UPDATE",
            "organizations.memory_curator_model:UPDATE",
            "organizations.name:UPDATE",
            "organizations.quick_actions_visible:UPDATE",
            "organizations.response_details_visible:UPDATE",
            "organizations.subagent_model:UPDATE",
            "organizations.subagent_reasoning:UPDATE",
            "organizations.tabular_model:UPDATE",
            "organizations.title_model:UPDATE",
            "organizations.updated_at:UPDATE",
            "organizations.web_search:UPDATE",
        ]);
        expect(sql(`select count(*) from information_schema.role_table_grants where table_schema = 'public' and grantee in ('anon', 'PUBLIC') and table_name in (${list})`)).toBe("0");
        expect(sql(`select count(*) from information_schema.column_privileges where table_schema = 'public' and grantee in ('anon', 'PUBLIC') and table_name in (${list})`)).toBe("0");
        expect(sql(`select count(*) from pg_class where relnamespace = 'public'::regnamespace and relname in (${list}) and relkind = 'r' and not relrowsecurity`)).toBe("0");
        const policies = sql(`select tablename || ':' || cmd || ':' || policyname from pg_policies where permissive = 'PERMISSIVE' and schemaname = 'public' and tablename in (${list}) order by 1`).split("\n").filter(Boolean);
        expect(policies).toEqual([
            "audit_events:SELECT:audit_events_select_own",
            "org_departure_archives:SELECT:org_departure_archives_select_owner",
            "org_logos:DELETE:org_logos_delete_admin",
            "org_logos:INSERT:org_logos_insert_admin",
            "org_logos:SELECT:org_logos_select_member",
            "org_logos:UPDATE:org_logos_update_admin",
            "org_members:SELECT:org_members_select_member",
            "org_router_models:SELECT:org_router_models_select_member",
            "organizations:SELECT:organizations_select_member",
            "organizations:UPDATE:organizations_update_admin",
        ]);
        expect(sql(`select count(*) from pg_policies where permissive = 'PERMISSIVE' and schemaname = 'public' and tablename in (${list}) and not ('authenticated' = any(roles))`)).toBe("0");
    });

    it("leaves no security-definer function of this domain that takes a user id unguarded", () => {
        const unguarded = sql(`select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.prosecdef and has_function_privilege('authenticated', p.oid, 'execute')
              and p.prorettype <> 'trigger'::regtype
              and pg_get_function_arguments(p.oid) ~ '(p_user_id|p_actor_id|p_saved_by|p_user_email|p_actor_email)\\y'
              and p.prosrc !~ '(assert_actor|actor_email_is|tabular_review_actor_role)'
            order by 1`);
        expect(unguarded).toBe("");
        const unpinned = sql(`select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.prosecdef and has_function_privilege('authenticated', p.oid, 'execute')
              and p.prorettype <> 'trigger'::regtype
              and not coalesce(p.proconfig, '{}') && array['search_path=""', 'search_path=']
              and p.proname ~ '(org|audit|invitation|personal)'
            order by 1`);
        expect(unpinned).toBe("");
    });
});
