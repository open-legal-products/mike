import { rmSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The application's own functions, driven in DB_ACCESS_MODE=user with a real
// signed-in user's client (`user.db`), across the seams between domains:
// tabular review and chat sharing through lib/contentAccess and lib/access,
// a chat-generated document, an organization's API keys through
// lib/providerCredentials, and an invitation through lib/orgs. Each outcome
// is read back over a direct database session, which no policy filters.
const env = vi.hoisted(() => {
    const saved = { ...process.env };
    process.env.DB_ACCESS_MODE = "user";
    process.env.STORAGE_DRIVER = "fs";
    // Read when lib/storage loads; the directory is made on first write.
    process.env.STORAGE_FS_ROOT = `${process.env.TMPDIR ?? "/tmp"}/rls-integration-${Date.now()}`;
    process.env.USER_API_KEYS_ENCRYPTION_SECRET = "test only ".repeat(4);
    process.env.DOWNLOAD_SIGNING_SECRET = "rls-integration-download-secret-0123456789";
    return { saved };
});

import type { Db } from "../../lib/supabase";
import {
    deleteContentGrant,
    getContentGrantRole,
    hasDirectContentGrants,
    listContentGrants,
    upsertContentGrant,
} from "../../lib/contentAccess";
import {
    createSharedRowAccessChecker,
    ensureChatAccess,
    ensureReviewAccess,
} from "../../lib/access";
import { listContentPeople } from "../../lib/resourcePeople";
import {
    getApiKeyStatusFor,
    getEffectiveApiKeys,
    orgKeyOwner,
    saveApiKeyFor,
} from "../../lib/providerCredentials/store";
import { setApiKeyEnabledFor } from "../../lib/providerCredentials/enabled";
import { acceptInvitation, listMyInvitations } from "../../lib/orgs";
import { deleteOrgData } from "../../application/organizations/purgeContent";
import { bootstrapUserProfile, getUserProfile } from "../../modules/user/user.profile.operations";
import {
    createRlsStack,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
} from "../helpers/rlsStack";

const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

// The settings above hold for this file only, whether or not the stack runs.
afterAll(() => {
    for (const key of Object.keys(process.env))
        if (!(key in env.saved)) delete process.env[key];
    Object.assign(process.env, env.saved);
});

const one = (statement: string) => sql(statement).split("\n").pop() ?? "";
const count = (statement: string) => Number(one(statement));
const q = (value: string) => `'${value.replace(/'/g, "''")}'`;
const as = (user: RlsUser) => user.db as unknown as Db;

maybeDescribe("cross-domain application paths as the signed-in user", () => {
    let stack: RlsStack;
    let alice: RlsUser; // owns the review, the chat and the generated document
    let bob: RlsUser; // grantee
    let eve: RlsUser; // stranger
    let orgOwner: RlsUser;
    let orgAdmin: RlsUser;
    let orgMember: RlsUser;
    let invitee: RlsUser;
    let review: string;
    let chat: string;
    let org: string;
    const tag = Math.random().toString(36).slice(2, 8);

    const reviewRow = () => ({ id: review, user_id: alice.id, project_id: null, org_id: null });
    const chatRow = () => ({ id: chat, user_id: alice.id, project_id: null, org_id: null });

    beforeAll(async () => {
        stack = createRlsStack();
        [alice, bob, eve, orgOwner, orgAdmin, orgMember, invitee] = await Promise.all([
            stack.createUser("int-alice"),
            stack.createUser("int-bob"),
            stack.createUser("int-eve"),
            stack.createUser("int-org-owner"),
            stack.createUser("int-org-admin"),
            stack.createUser("int-org-member"),
            stack.createUser("int-invitee"),
        ]);
        review = one(`insert into public.tabular_reviews (user_id, title)
            values (${q(alice.id)}, 'Shared review ${tag}') returning id`);
        chat = one(`insert into public.chats (user_id, title)
            values (${q(alice.id)}, 'Shared chat ${tag}') returning id`);
        org = one(`insert into public.organizations (name, created_by)
            values ('Integration ${tag}', ${q(orgOwner.id)}) returning id`);
        sql(`insert into public.org_members (org_id, user_id, role) values
             (${q(org)}, ${q(orgOwner.id)}, 'owner'),
             (${q(org)}, ${q(orgAdmin.id)}, 'admin'),
             (${q(org)}, ${q(orgMember.id)}, 'member')`);
    }, 120_000);

    afterAll(async () => {
        if (org) {
            sql(`delete from public.org_api_keys where org_id = ${q(org)}`);
            sql(`delete from public.audit_events where org_id = ${q(org)}`);
            sql(`delete from public.organizations where id = ${q(org)}`);
        }
        await stack?.cleanup();
        rmSync(process.env.STORAGE_FS_ROOT!, { recursive: true, force: true });
    }, 120_000);

    const grantsOn = (column: string, id: string, email: string) =>
        sql(`select role from public.${column === "chat_id" ? "chat_access_grants" : "tabular_review_access_grants"}
             where ${column} = ${q(id)} and email = ${q(email)}`);

    // -----------------------------------------------------------------------
    // Tabular review sharing (the grants table is closed to users)
    // -----------------------------------------------------------------------

    describe("a standalone tabular review", () => {
        it("is the owner's alone before it is shared", async () => {
            expect(await ensureReviewAccess(reviewRow(), bob.id, bob.email, as(bob))).toEqual({ ok: false });
            const seen = await bob.db.from("tabular_reviews").select("id").eq("id", review);
            expect(seen.data ?? []).toHaveLength(0);
            expect(await ensureReviewAccess(reviewRow(), alice.id, alice.email, as(alice)))
                .toMatchObject({ ok: true, projectRole: "owner", isCreator: true });
        });

        it("refuses a share from anyone but its owner", async () => {
            const byStranger = await upsertContentGrant(as(eve), {
                kind: "tabular_review",
                resourceId: review,
                email: eve.email,
                role: "owner",
                createdBy: eve.id,
            });
            expect(byStranger.ok).toBe(false);
            // Naming the owner as the actor is refused too.
            const forged = await upsertContentGrant(as(eve), {
                kind: "tabular_review",
                resourceId: review,
                email: eve.email,
                role: "owner",
                createdBy: alice.id,
            });
            expect(forged.ok).toBe(false);
            expect(grantsOn("tabular_review_id", review, eve.email)).toBe("");
        });

        it("lets the owner share it, and the grantee then reaches it", async () => {
            const granted = await upsertContentGrant(as(alice), {
                kind: "tabular_review",
                resourceId: review,
                email: bob.email,
                role: "viewer",
                createdBy: alice.id,
            });
            expect(granted).toMatchObject({ ok: true, grant: { email: bob.email, role: "viewer" } });
            expect(grantsOn("tabular_review_id", review, bob.email)).toBe("viewer");

            const seen = await bob.db.from("tabular_reviews").select("id, user_id, project_id, org_id").eq("id", review);
            expect(seen.error).toBeNull();
            expect(seen.data).toHaveLength(1);
            expect(await ensureReviewAccess(seen.data![0], bob.id, bob.email, as(bob)))
                .toMatchObject({ ok: true, projectRole: "viewer", isCreator: false });
            const check = createSharedRowAccessChecker("tabular_review", bob.id, bob.email, as(bob));
            expect(await check(reviewRow())).toMatchObject({ ok: true, projectRole: "viewer" });
            expect(await getContentGrantRole(as(bob), "tabular_review", review, bob.email, bob.id)).toBe("viewer");
            expect(await hasDirectContentGrants(as(bob), "tabular_review", review, bob.id)).toBe(true);
        });

        it("shows its roster to the owner and the grantee", async () => {
            const listed = await listContentGrants(as(alice), "tabular_review", review, alice.id);
            expect(listed.ok && listed.grants.map((g) => [g.email, g.role])).toEqual([[bob.email, "viewer"]]);
            const people = await listContentPeople(as(bob), "tabular_review", reviewRow(), bob.id);
            expect(people).toMatchObject({
                ok: true,
                scope: "direct",
                owner: { user_id: alice.id, email: alice.email, role: "owner" },
                members: [{ user_id: bob.id, email: bob.email, role: "viewer" }],
            });
        });

        it("tells a stranger nothing", async () => {
            expect(await ensureReviewAccess(reviewRow(), eve.id, eve.email, as(eve))).toEqual({ ok: false });
            const seen = await eve.db.from("tabular_reviews").select("id").eq("id", review);
            expect(seen.data ?? []).toHaveLength(0);
            expect((await listContentGrants(as(eve), "tabular_review", review, eve.id)).ok).toBe(false);
            await expect(hasDirectContentGrants(as(eve), "tabular_review", review, eve.id)).rejects.toThrow();
            expect(await getContentGrantRole(as(eve), "tabular_review", review, eve.email, eve.id)).toBeNull();
            // Asking as the grantee's id is refused outright.
            await expect(getContentGrantRole(as(eve), "tabular_review", review, bob.email, bob.id)).rejects.toThrow();
        });

        it("does not let a viewer re-share or revoke", async () => {
            const reshare = await upsertContentGrant(as(bob), {
                kind: "tabular_review",
                resourceId: review,
                email: eve.email,
                role: "viewer",
                createdBy: bob.id,
            });
            expect(reshare.ok).toBe(false);
            expect(grantsOn("tabular_review_id", review, eve.email)).toBe("");
            const revoke = await deleteContentGrant(as(bob), {
                kind: "tabular_review",
                resourceId: review,
                email: bob.email,
                actorId: bob.id,
            });
            expect(revoke.ok).toBe(false);
            expect(grantsOn("tabular_review_id", review, bob.email)).toBe("viewer");
        });

        it("lets the owner revoke, and the grantee loses access at once", async () => {
            expect(await deleteContentGrant(as(alice), {
                kind: "tabular_review",
                resourceId: review,
                email: bob.email,
                actorId: alice.id,
            })).toEqual({ ok: true, removed: true });
            expect(grantsOn("tabular_review_id", review, bob.email)).toBe("");
            expect(await ensureReviewAccess(reviewRow(), bob.id, bob.email, as(bob))).toEqual({ ok: false });
            const seen = await bob.db.from("tabular_reviews").select("id").eq("id", review);
            expect(seen.data ?? []).toHaveLength(0);
        });
    });

    // -----------------------------------------------------------------------
    // Chat sharing (grants readable to the chat's members)
    // -----------------------------------------------------------------------

    describe("a standalone chat", () => {
        it("is shared, reached and revoked through the same functions", async () => {
            expect(await ensureChatAccess(chatRow(), bob.id, bob.email, as(bob))).toEqual({ ok: false });
            const granted = await upsertContentGrant(as(alice), {
                kind: "chat",
                resourceId: chat,
                email: bob.email,
                role: "editor",
                createdBy: alice.id,
            });
            expect(granted).toMatchObject({ ok: true, grant: { email: bob.email, role: "editor" } });
            expect(grantsOn("chat_id", chat, bob.email)).toBe("editor");
            expect(await ensureChatAccess(chatRow(), bob.id, bob.email, as(bob)))
                .toMatchObject({ ok: true, projectRole: "editor" });
            expect(await ensureChatAccess(chatRow(), eve.id, eve.email, as(eve))).toEqual({ ok: false });

            expect(await deleteContentGrant(as(alice), {
                kind: "chat",
                resourceId: chat,
                email: bob.email,
                actorId: alice.id,
            })).toEqual({ ok: true, removed: true });
            expect(grantsOn("chat_id", chat, bob.email)).toBe("");
            expect(await ensureChatAccess(chatRow(), bob.id, bob.email, as(bob))).toEqual({ ok: false });
        });
    });

    // -----------------------------------------------------------------------
    // A chat-generated document
    // -----------------------------------------------------------------------

    it("stores a generated document under the id the guarded version function accepts", async () => {
        const { generateDocx } = await import("../../modules/chat/engine/tools/documentOps.js");
        const out = (await generateDocx(
            "Memo",
            [{ heading: "One", content: "Body" }],
            alice.id,
            as(alice),
        )) as { error?: string; document_id?: string; storage_path?: string; download_url?: string };
        expect(out.error).toBeUndefined();
        const documentId = out.document_id!;
        expect(out.storage_path).toBe(`generated/${alice.id}/${documentId.replace(/-/g, "")}/generated.docx`);
        expect(out.download_url).toMatch(/^\/download\//);
        expect(one(`select user_id from public.documents where id = ${q(documentId)}`)).toBe(alice.id);
        expect(one(`select d.current_version_id = v.id
            from public.documents d join public.document_versions v on v.document_id = d.id
            where d.id = ${q(documentId)} and v.storage_path = ${q(out.storage_path!)}`)).toBe("t");
    });

    // -----------------------------------------------------------------------
    // An organization's API keys
    // -----------------------------------------------------------------------

    describe("an organization's API key", () => {
        const keyRow = () =>
            sql(`select enabled || '|' || coalesce(updated_by::text, '') from public.org_api_keys
                 where org_id = ${q(org)} and provider = 'claude'`);

        it("is saved by an admin and read back by members", async () => {
            await saveApiKeyFor(orgKeyOwner(org), "claude", "sk-org-integration", as(orgAdmin), {}, orgAdmin.id);
            expect(keyRow()).toBe(`true|${orgAdmin.id}`);
            // The stored value is ciphertext, never the key.
            expect(count(`select count(*) from public.org_api_keys
                where org_id = ${q(org)} and encrypted_key like '%sk-org-integration%'`)).toBe(0);

            const keys = await getEffectiveApiKeys(orgMember.id, org, as(orgMember), { recordUse: false });
            expect(keys.claude).toBe("sk-org-integration");
            expect(keys.keySources?.claude).toBe("org");
            const status = await getApiKeyStatusFor(orgKeyOwner(org), as(orgAdmin));
            expect(JSON.stringify(status)).toContain("claude");
            expect(JSON.stringify(status)).not.toContain("sk-org-integration");
        });

        it("cannot be saved, disabled or deleted by a plain member or an outsider", async () => {
            await expect(
                saveApiKeyFor(orgKeyOwner(org), "claude", "sk-member", as(orgMember), {}, orgMember.id),
            ).rejects.toMatchObject({ code: "42501" });
            await expect(
                saveApiKeyFor(orgKeyOwner(org), "claude", null, as(orgMember)),
            ).rejects.toMatchObject({ code: "42501" });
            await expect(
                saveApiKeyFor(orgKeyOwner(org), "claude", "sk-eve", as(eve), {}, orgAdmin.id),
            ).rejects.toMatchObject({ code: "42501" });
            expect((await setApiKeyEnabledFor(as(orgMember), orgKeyOwner(org), "claude", false)).ok).toBe(false);
            expect(keyRow()).toBe(`true|${orgAdmin.id}`);
            // An outsider sees none of its keys.
            const keys = await getEffectiveApiKeys(eve.id, org, as(eve), { recordUse: false });
            expect(keys.claude ?? null).not.toBe("sk-org-integration");
        });

        it("is disabled and deleted by an admin", async () => {
            const disabled = await setApiKeyEnabledFor(as(orgAdmin), orgKeyOwner(org), "claude", false);
            expect(disabled.ok).toBe(true);
            expect(keyRow()).toBe(`false|${orgAdmin.id}`);
            const keys = await getEffectiveApiKeys(orgMember.id, org, as(orgMember), { recordUse: false });
            expect(keys.claude ?? null).toBeNull();
            expect(keys.disabledProviders).toContain("claude");

            await saveApiKeyFor(orgKeyOwner(org), "claude", null, as(orgAdmin));
            expect(keyRow()).toBe("");
        });
    });

    // -----------------------------------------------------------------------
    // An organization owner's purge
    // -----------------------------------------------------------------------

    it("purges every member's playbooks, private ones included, for the owner only", async () => {
        const playbook = one(`insert into public.playbooks (user_id, org_id, visibility, name, description, content_json)
            values (${q(orgMember.id)}, ${q(org)}, 'private', 'Private ${tag}', '', '{"name":"Rules","rules":[],"topics":[]}')
            returning id`);
        const remaining = () => count(`select count(*) from public.playbooks where org_id = ${q(org)}`);
        expect(remaining()).toBe(1);
        expect(await deleteOrgData(as(orgAdmin), { userId: orgAdmin.id, orgId: org, kind: "playbooks" }))
            .toMatchObject({ ok: false, kind: "owner_required" });
        expect(remaining()).toBe(1);
        // The owner cannot see the member's private playbook, yet the purge reaches it.
        expect((await orgOwner.db.from("playbooks").select("id").eq("id", playbook)).data ?? []).toHaveLength(0);
        expect(await deleteOrgData(as(orgOwner), { userId: orgOwner.id, orgId: org, kind: "playbooks" }))
            .toEqual({ ok: true });
        expect(remaining()).toBe(0);
    });

    it("purges every member's chats, tabular reviews and projects for the owner only", async () => {
        // A member's private work the owner cannot see: an organization chat,
        // a review with its own chat, and a project holding a chat.
        const chat = one(`insert into public.chats (user_id, org_id, title) values (${q(orgMember.id)}, ${q(org)}, 'Private ${tag}') returning id`);
        const review = one(`insert into public.tabular_reviews (user_id, org_id, title) values (${q(orgMember.id)}, ${q(org)}, 'Review ${tag}') returning id`);
        one(`insert into public.tabular_review_chats (review_id, user_id, title) values (${q(review)}, ${q(orgMember.id)}, 'Review chat') returning id`);
        const project = one(`insert into public.projects (name, user_id, org_id, visibility) values ('Purge ${tag}', ${q(orgMember.id)}, ${q(org)}, 'private') returning id`);
        one(`insert into public.chats (user_id, project_id, title) values (${q(orgMember.id)}, ${q(project)}, 'In project') returning id`);
        const personal = one(`insert into public.projects (name, user_id, visibility) values ('Personal ${tag}', ${q(orgMember.id)}, 'private') returning id`);
        expect((await orgOwner.db.from("chats").select("id").eq("id", chat)).data ?? []).toHaveLength(0);
        expect((await orgOwner.db.from("tabular_reviews").select("id").eq("id", review)).data ?? []).toHaveLength(0);

        const left = {
            chats: () => count(`select count(*) from public.chats c where c.org_id = ${q(org)}
                or c.project_id in (select id from public.projects where org_id = ${q(org)})`),
            reviewChats: () => count(`select count(*) from public.tabular_review_chats where review_id = ${q(review)}`),
            reviews: () => count(`select count(*) from public.tabular_reviews where org_id = ${q(org)}`),
            projects: () => count(`select count(*) from public.projects where org_id = ${q(org)}`),
        };
        for (const kind of ["chats", "tabular-reviews", "projects"] as const) {
            expect(await deleteOrgData(as(orgAdmin), { userId: orgAdmin.id, orgId: org, kind }))
                .toMatchObject({ ok: false, kind: "owner_required" });
            expect(await deleteOrgData(as(orgMember), { userId: orgMember.id, orgId: org, kind }))
                .toMatchObject({ ok: false });
        }
        // The functions themselves refuse a non-owner and a forged actor.
        for (const fn of ["purge_org_chats", "purge_org_tabular_reviews", "purge_org_projects"]) {
            expect((await orgAdmin.db.rpc(fn, { p_org_id: org, p_actor_id: orgAdmin.id })).error?.code).toBe("42501");
            expect((await eve.db.rpc(fn, { p_org_id: org, p_actor_id: orgOwner.id })).error?.code).toBe("42501");
        }
        expect(left.chats()).toBeGreaterThanOrEqual(2);
        expect(left.reviewChats()).toBe(1);

        expect(await deleteOrgData(as(orgOwner), { userId: orgOwner.id, orgId: org, kind: "chats" })).toEqual({ ok: true });
        expect(left.chats()).toBe(0);
        expect(left.reviewChats()).toBe(0);
        // The reviews and projects themselves stay until their own purge.
        expect(left.reviews()).toBeGreaterThanOrEqual(1);
        expect(count(`select count(*) from public.projects where id = ${q(project)}`)).toBe(1);

        expect(await deleteOrgData(as(orgOwner), { userId: orgOwner.id, orgId: org, kind: "tabular-reviews" })).toEqual({ ok: true });
        expect(left.reviews()).toBe(0);
        expect(await deleteOrgData(as(orgOwner), { userId: orgOwner.id, orgId: org, kind: "projects" })).toEqual({ ok: true });
        expect(left.projects()).toBe(0);
        // The member's personal project is not the organization's to purge.
        expect(count(`select count(*) from public.projects where id = ${q(personal)}`)).toBe(1);
    });

    // -----------------------------------------------------------------------
    // Signing in with a second factor still owed
    // -----------------------------------------------------------------------

    it("loads the profile, and nothing else, for a session that owes its second factor", async () => {
        const user = await stack.createUser("int-mfa");
        expect((await bootstrapUserProfile(as(user), user.id)).ok).toBe(true);
        sql(`insert into public.user_api_keys (user_id, provider, encrypted_key, iv, auth_tag, enabled)
             values (${q(user.id)}, 'openai', 'ciphertext', 'iv', 'tag', true)`);
        sql(`insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
             values (gen_random_uuid(), ${q(user.id)}, 'int-test', 'totp', 'verified', now(), now(), 'JBSWY3DPEHPK3PXP')`);
        sql(`update public.user_profiles set mfa_on_login = true, display_name = 'Mfa User' where user_id = ${q(user.id)}`);
        try {
            // The password-only session is refused everywhere else.
            expect((await user.db.from("projects").select("id")).error?.message).toBe("mfa_verification_required");

            const profile = await getUserProfile(as(user), user.id);
            expect(profile.ok).toBe(true);
            const body = (profile as { body: Record<string, unknown> }).body;
            expect(body).toMatchObject({ mfaOnLogin: true, displayName: "Mfa User" });
            expect((body.apiKeyStatus as Record<string, unknown>).openai).toBe(true);
            expect((await bootstrapUserProfile(as(user), user.id)).ok).toBe(true);

            // The status carries no key material, and only the caller's own.
            const status = await user.db.rpc("own_api_key_status");
            expect(status.error).toBeNull();
            expect(status.data).toEqual([{ source: "key", provider: "openai", settings: null, enabled: true, has_secret: true }]);
            expect(((await eve.db.rpc("own_api_key_status")).data ?? []) as unknown[]).toHaveLength(0);

            // Ciphertext, writes and every other table stay behind the code.
            const refused = [
                user.db.rpc("user_api_key_rows", { p_user_id: user.id }),
                user.db.rpc("courtlistener_connection_row", { p_user_id: user.id, p_org_id: null }),
                user.db.rpc("set_own_mfa_on_login", { p_user_id: user.id, p_enabled: false }),
                user.db.from("user_profiles").update({ display_name: "x" }).eq("user_id", user.id),
                user.db.from("user_profiles").upsert({ user_id: user.id }),
                user.db.from("user_profiles").delete().eq("user_id", user.id),
                user.db.from("chats").select("id"),
                user.db.from("documents").select("id"),
                user.db.rpc("authz_ping"),
            ];
            for (const call of refused) expect((await call).error?.message).toBe("mfa_verification_required");
            expect(one(`select display_name from public.user_profiles where user_id = ${q(user.id)}`)).toBe("Mfa User");
            // The read is of the caller's own row only.
            expect((await user.db.from("user_profiles").select("user_id")).data).toEqual([{ user_id: user.id }]);
        } finally {
            sql(`update public.user_profiles set mfa_on_login = false where user_id = ${q(user.id)}`);
            sql(`delete from auth.mfa_factors where user_id = ${q(user.id)}`);
        }
    });

    // -----------------------------------------------------------------------
    // An invitation
    // -----------------------------------------------------------------------

    it("lets an invitee list and accept their invitation", async () => {
        const invitation = one(`insert into public.org_invitations (org_id, email, role, invited_by)
            values (${q(org)}, ${q(invitee.email)}, 'member', ${q(orgOwner.id)}) returning id`);
        const listed = await listMyInvitations(as(invitee), { userEmail: invitee.email });
        expect(listed.ok).toBe(true);
        expect(listed.ok && (listed.invitations as { id: string }[]).map((i) => i.id)).toContain(invitation);
        // Someone else's address lists nothing for them.
        const forged = await listMyInvitations(as(eve), { userEmail: invitee.email });
        expect(forged.ok && (forged.invitations as unknown[]).length).toBeFalsy();
        expect((await acceptInvitation(as(eve), { userId: eve.id, userEmail: eve.email, invitationId: invitation })).ok)
            .toBe(false);

        const accepted = await acceptInvitation(as(invitee), {
            userId: invitee.id,
            userEmail: invitee.email,
            invitationId: invitation,
        });
        expect(accepted).toEqual({ ok: true, org_id: org, role: "member" });
        expect(one(`select role from public.org_members where org_id = ${q(org)} and user_id = ${q(invitee.id)}`))
            .toBe("member");
        expect(count(`select count(*) from public.org_members where org_id = ${q(org)} and user_id = ${q(eve.id)}`))
            .toBe(0);
    });
});
