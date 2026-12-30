import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    createRlsStack,
    outcome,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
    expectRefused,
} from "../helpers/rlsStack";

// Row-level security for chats, Word chats and memory
// (migration 20261229_17_rls_chats.sql), proven as real signed-in users
// against a local stack. Every write a user attempts is read back with the
// secret key, so a test sees what really happened, not what the API said.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

const PERMISSION_DENIED = "42501";

const CHAT_TABLES = [
    "chats",
    "chat_access_grants",
    "chat_messages",
    "chat_subagent_runs",
    "word_documents",
    "word_chats",
    "word_chat_messages",
    "word_document_edits",
    "memory_files",
    "memory_consolidation_states",
    "memory_conversation_activity",
    "memory_conversation_turn_leases",
    "memory_consolidation_results",
    "assistant_turn_runs",
] as const;

const CLOSED_TABLES = [
    "memory_consolidation_states",
    "memory_conversation_activity",
    "memory_conversation_turn_leases",
    "memory_consolidation_results",
    "assistant_turn_runs",
] as const;

maybeDescribe("chats, Word chats and memory under row-level security", () => {
    let stack: RlsStack;
    // alice owns the content. bob, carol and dave hold direct grants on her
    // personal chat (editor, viewer, owner). uma's address has a grant but is
    // not confirmed. In the team organization oscar is owner, adam an admin
    // without private access, mia a member with a named grant, alice a member.
    let alice: RlsUser;
    let bob: RlsUser;
    let carol: RlsUser;
    let dave: RlsUser;
    let eve: RlsUser;
    let uma: RlsUser;
    let oscar: RlsUser;
    let adam: RlsUser;
    let mia: RlsUser;

    const teamOrg = randomUUID();
    const deletedOrg = randomUUID();
    const project = randomUUID();
    const personalChat = randomUUID();
    const untitledChat = randomUUID();
    const teamChat = randomUUID();
    const projectChat = randomUUID();
    const archivedChat = randomUUID();
    const deletedOrgChat = randomUUID();
    const aliceMessage = randomUUID();
    const aliceAnswer = randomUUID();

    const admin = () => stack.admin;

    async function must<T>(query: PromiseLike<{ data: T; error: unknown }>): Promise<T> {
        const { data, error } = await query;
        if (error) throw new Error(JSON.stringify(error));
        return data;
    }

    async function adminCount(table: string, column: string, value: string) {
        const { count, error } = await admin()
            .from(table)
            .select("*", { count: "exact", head: true })
            .eq(column, value);
        if (error) throw new Error(JSON.stringify(error));
        return count ?? 0;
    }

    async function chatIdsOf(user: RlsUser): Promise<string[]> {
        const rows = await must(user.db.from("chats").select("id"));
        return (rows as { id: string }[]).map((row) => row.id).sort();
    }

    beforeAll(async () => {
        stack = createRlsStack();
        [alice, bob, carol, dave, eve, oscar, adam, mia] = await Promise.all(
            ["alice", "bob", "carol", "dave", "eve", "oscar", "adam", "mia"].map((label) =>
                stack.createUser(`chats-${label}`),
            ),
        );
        uma = await stack.createUser("chats-uma", { confirmed: false });

        await must(admin().from("organizations").insert([
            { id: teamOrg, name: "RLS chats team", kind: "team", created_by: oscar.id },
            { id: deletedOrg, name: "RLS chats gone", kind: "team", created_by: alice.id },
        ]));
        await must(admin().from("org_members").insert([
            { org_id: teamOrg, user_id: oscar.id, role: "owner" },
            { org_id: teamOrg, user_id: adam.id, role: "admin" },
            { org_id: teamOrg, user_id: mia.id, role: "member" },
            { org_id: teamOrg, user_id: alice.id, role: "member" },
            { org_id: deletedOrg, user_id: alice.id, role: "owner" },
        ]));
        await must(admin().from("projects").insert({
            id: project, user_id: alice.id, name: "RLS chats project", visibility: "private",
        }));
        await must(admin().from("project_access_grants").insert([
            { project_id: project, email: bob.email, role: "editor", created_by: alice.id },
            { project_id: project, email: carol.email, role: "viewer", created_by: alice.id },
        ]));
        await must(admin().from("chats").insert([
            { id: personalChat, user_id: alice.id, title: "Personal" },
            { id: untitledChat, user_id: alice.id, title: null },
            { id: teamChat, user_id: alice.id, org_id: teamOrg, title: "Team" },
            { id: projectChat, user_id: alice.id, project_id: project, title: "Project" },
            { id: archivedChat, user_id: alice.id, title: "Archived", archived_at: new Date().toISOString() },
            { id: deletedOrgChat, user_id: alice.id, org_id: deletedOrg, title: "Gone" },
        ]));
        sql(`update public.organizations set deleted_at = now(), purge_after = now() + interval '30 days' where id = '${deletedOrg}'`);
        await must(admin().from("chat_access_grants").insert([
            { chat_id: personalChat, email: bob.email, role: "editor", created_by: alice.id },
            { chat_id: untitledChat, email: bob.email, role: "editor", created_by: alice.id },
            { chat_id: personalChat, email: carol.email, role: "viewer", created_by: alice.id },
            { chat_id: personalChat, email: dave.email, role: "owner", created_by: alice.id },
            { chat_id: personalChat, email: uma.email, role: "viewer", created_by: alice.id },
            { chat_id: teamChat, email: mia.email, role: "viewer", created_by: alice.id },
        ]));
        await must(admin().from("chat_messages").insert([
            { id: aliceMessage, chat_id: personalChat, role: "user", author_user_id: alice.id, content: [{ type: "text", text: "hi" }] },
            { id: aliceAnswer, chat_id: personalChat, role: "assistant", author_user_id: alice.id, memory_input_message_id: aliceMessage, content: [] },
            { id: randomUUID(), chat_id: projectChat, role: "user", author_user_id: alice.id, content: [] },
            { id: randomUUID(), chat_id: teamChat, role: "user", author_user_id: alice.id, content: [] },
        ]));
    }, 60_000);

    afterAll(async () => {
        await admin().from("chats").delete().in("id", [
            personalChat, untitledChat, teamChat, projectChat, archivedChat, deletedOrgChat,
        ]);
        await admin().from("projects").delete().eq("id", project);
        // Organizations guard their last owner; remove them in one go.
        sql(`begin; set local session_replication_role = replica; delete from public.org_members where org_id in ('${teamOrg}', '${deletedOrg}'); delete from public.organizations where id in ('${teamOrg}', '${deletedOrg}'); commit;`);
        await stack.cleanup();
    }, 60_000);

    // -------------------------------------------------------------------
    describe("the gate", () => {
        it("refuses every table and function without the backend's header", async () => {
            for (const table of CHAT_TABLES) {
                await expectRefused(alice.direct.from(table).select("*"));
            }
            const rpc = await alice.direct.rpc("get_chats_overview", {
                p_user_id: alice.id, p_user_email: alice.email,
            });
            expect(rpc.error?.code).toBe(PERMISSION_DENIED);
        });
    });

    // -------------------------------------------------------------------
    describe("chats", () => {
        it("lists exactly the chats each person may open", async () => {
            expect(await chatIdsOf(alice)).toEqual(
                [personalChat, untitledChat, teamChat, projectChat].sort(),
            );
            expect(await chatIdsOf(bob)).toEqual([personalChat, untitledChat, projectChat].sort());
            expect(await chatIdsOf(carol)).toEqual([personalChat, projectChat].sort());
            expect(await chatIdsOf(dave)).toEqual([personalChat]);
            expect(await chatIdsOf(mia)).toEqual([teamChat]);
            // An org owner or admin without private access, a stranger and an
            // unconfirmed address that matches a grant see nothing.
            expect(await chatIdsOf(oscar)).toEqual([]);
            expect(await chatIdsOf(adam)).toEqual([]);
            expect(await chatIdsOf(eve)).toEqual([]);
            expect(await chatIdsOf(uma)).toEqual([]);
        });

        it("hides archived chats and chats in a deleted organization", async () => {
            for (const id of [archivedChat, deletedOrgChat]) {
                expect((await outcome(alice.db.from("chats").select("id").eq("id", id))).rows).toBe(0);
            }
        });

        it("lets an org owner open private content only after opening it", async () => {
            await must(admin().from("org_members").update({ can_access_private_content: true }).eq("org_id", teamOrg).eq("user_id", adam.id));
            expect(await chatIdsOf(adam)).toEqual([]);
            await must(admin().from("org_private_content_access").insert({
                org_id: teamOrg, user_id: adam.id, kind: "chat", item_id: teamChat,
            }));
            expect(await chatIdsOf(adam)).toEqual([teamChat]);
            const update = await outcome(adam.db.from("chats").update({ model: "x" }).eq("id", teamChat).select("id"));
            expect(update.rows).toBe(0);
            await admin().from("org_private_content_access").delete().eq("user_id", adam.id);
            await admin().from("org_members").update({ can_access_private_content: false }).eq("org_id", teamOrg).eq("user_id", adam.id);
        });

        it("creates chats only as their author, where the author may file them", async () => {
            const own = randomUUID();
            const created = await alice.db.from("chats").insert({ user_id: alice.id, model: "m" }).select("id, user_id, title").single();
            expect(created.error).toBeNull();
            expect((created.data as { user_id: string }).user_id).toBe(alice.id);
            await admin().from("chats").delete().eq("id", (created.data as { id: string }).id);

            // Someone else as the author.
            expect((await outcome(alice.db.from("chats").insert({ user_id: bob.id }))).errorCode).toBe(PERMISSION_DENIED);
            // A team organization the author does not belong to.
            expect((await outcome(eve.db.from("chats").insert({ user_id: eve.id, org_id: teamOrg }))).errorCode).toBe(PERMISSION_DENIED);
            // A project the author may only view.
            expect((await outcome(carol.db.from("chats").insert({ user_id: carol.id, project_id: project }))).errorCode).toBe(PERMISSION_DENIED);
            // Server-owned columns.
            expect((await outcome(alice.db.from("chats").insert({ id: own, user_id: alice.id }))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("chats").insert({ user_id: alice.id, title: "t" }))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("chats").insert({ user_id: alice.id, archived_at: new Date().toISOString() }))).errorCode).toBe(PERMISSION_DENIED);
            expect(await adminCount("chats", "id", own)).toBe(0);

            // A project editor can start a chat in the project; its org comes
            // from the project, whatever the request says.
            const inProject = await bob.db.from("chats").insert({ user_id: bob.id, project_id: project, org_id: teamOrg }).select("id, org_id").single();
            expect(inProject.error).toBeNull();
            expect((inProject.data as { org_id: string | null }).org_id).toBeNull();
            await admin().from("chats").delete().eq("id", (inProject.data as { id: string }).id);

            // A member files in their team organization.
            const inTeam = await mia.db.from("chats").insert({ user_id: mia.id, org_id: teamOrg }).select("id").single();
            expect(inTeam.error).toBeNull();
            await admin().from("chats").delete().eq("id", (inTeam.data as { id: string }).id);
        });

        it("lets editors change settings, and only owners rename a titled chat", async () => {
            const model = await outcome(bob.db.from("chats").update({ model: "bob-model" }).eq("id", personalChat).select("id"));
            expect(model).toEqual({ rows: 1, errorCode: null });

            const rename = await outcome(bob.db.from("chats").update({ title: "bob title" }).eq("id", personalChat));
            expect(rename.errorCode).toBe(PERMISSION_DENIED);
            const firstTitle = await outcome(bob.db.from("chats").update({ title: "first" }).eq("id", untitledChat).select("id"));
            expect(firstTitle).toEqual({ rows: 1, errorCode: null });
            const ownerRename = await outcome(dave.db.from("chats").update({ title: "dave title" }).eq("id", personalChat).select("id"));
            expect(ownerRename).toEqual({ rows: 1, errorCode: null });

            const viewer = await outcome(carol.db.from("chats").update({ model: "carol" }).eq("id", personalChat).select("id"));
            expect(viewer.rows).toBe(0);
            const stranger = await outcome(eve.db.from("chats").update({ model: "eve" }).eq("id", personalChat).select("id"));
            expect(stranger.rows).toBe(0);
            const row = (await must(admin().from("chats").select("model, title").eq("id", personalChat).single())) as { model: string; title: string };
            expect(row).toEqual({ model: "bob-model", title: "dave title" });

            // Owner, project, organization and archive state are never
            // the user's to change.
            for (const patch of [{ user_id: bob.id }, { project_id: project }, { org_id: teamOrg }, { archived_at: new Date().toISOString() }, { updated_at: new Date().toISOString() }]) {
                expect((await outcome(alice.db.from("chats").update(patch).eq("id", personalChat))).errorCode).toBe(PERMISSION_DENIED);
            }
        });

        it("lets owners, and editors who started a chat, delete it", async () => {
            const victim = randomUUID();
            const bobsOwn = randomUUID();
            await must(admin().from("chats").insert([
                { id: victim, user_id: alice.id },
                { id: bobsOwn, user_id: bob.id, project_id: project },
            ]));
            await must(admin().from("chat_access_grants").insert([
                { chat_id: victim, email: bob.email, role: "editor" },
                { chat_id: victim, email: carol.email, role: "viewer" },
                { chat_id: victim, email: dave.email, role: "owner" },
            ]));
            expect((await outcome(carol.db.from("chats").delete().eq("id", victim).select("id"))).rows).toBe(0);
            expect((await outcome(bob.db.from("chats").delete().eq("id", victim).select("id"))).rows).toBe(0);
            expect((await outcome(eve.db.from("chats").delete().eq("id", victim).select("id"))).rows).toBe(0);
            expect(await adminCount("chats", "id", victim)).toBe(1);
            expect((await outcome(dave.db.from("chats").delete().eq("id", victim).select("id"))).rows).toBe(1);
            expect(await adminCount("chats", "id", victim)).toBe(0);
            // carol only views the project; bob edits it and started the chat.
            expect((await outcome(carol.db.from("chats").delete().eq("id", bobsOwn).select("id"))).rows).toBe(0);
            expect((await outcome(bob.db.from("chats").delete().eq("id", bobsOwn).select("id"))).rows).toBe(1);
        });

        it("stops access the moment a grant is revoked or a member leaves", async () => {
            const chat = randomUUID();
            await must(admin().from("chats").insert({ id: chat, user_id: alice.id, org_id: teamOrg }));
            await must(admin().from("chat_access_grants").insert({ chat_id: chat, email: mia.email, role: "editor" }));
            expect(await chatIdsOf(mia)).toContain(chat);
            await must(admin().from("chat_access_grants").delete().eq("chat_id", chat));
            expect(await chatIdsOf(mia)).not.toContain(chat);
            // A grant inside a team org stops working when the member leaves.
            await must(admin().from("chat_access_grants").insert({ chat_id: chat, email: mia.email, role: "editor" }));
            await must(admin().from("org_members").delete().eq("org_id", teamOrg).eq("user_id", mia.id));
            expect(await chatIdsOf(mia)).toEqual([]);
            await must(admin().from("org_members").insert({ org_id: teamOrg, user_id: mia.id, role: "member" }));
            // Leaving removed her named grants in the organization; restore
            // the one later tests rely on.
            await admin().from("chat_access_grants").upsert({ chat_id: teamChat, email: mia.email, role: "viewer" }, { onConflict: "chat_id,email" });
            expect(await chatIdsOf(mia)).toEqual([teamChat]);
            await admin().from("chats").delete().eq("id", chat);
        });
    });

    // -------------------------------------------------------------------
    describe("get_chats_overview", () => {
        it("returns the same rows as the trusted call, for every person", async () => {
            for (const user of [alice, bob, carol, dave, eve, uma, oscar, adam, mia]) {
                const args = { p_user_id: user.id, p_user_email: user === uma ? "" : user.email, p_limit: 100 };
                const mine = await must(user.db.rpc("get_chats_overview", args));
                const trusted = await must(admin().rpc("get_chats_overview", args));
                expect(mine).toEqual(trusted);
            }
            const workspace = { p_user_id: alice.id, p_user_email: alice.email, p_workspace: teamOrg };
            expect(await must(alice.db.rpc("get_chats_overview", workspace))).toEqual(
                await must(admin().rpc("get_chats_overview", workspace)),
            );
        });

        it("refuses another person's id or address, and an unconfirmed address", async () => {
            const asBob = await eve.db.rpc("get_chats_overview", { p_user_id: bob.id, p_user_email: bob.email });
            expect(asBob.error?.code).toBe(PERMISSION_DENIED);
            const bobsEmail = await eve.db.rpc("get_chats_overview", { p_user_id: eve.id, p_user_email: bob.email });
            expect(bobsEmail.error?.code).toBe(PERMISSION_DENIED);
            const unconfirmed = await uma.db.rpc("get_chats_overview", { p_user_id: uma.id, p_user_email: uma.email });
            expect(unconfirmed.error?.code).toBe(PERMISSION_DENIED);
        });

        it("keeps its unguarded body out of reach", async () => {
            const body = await eve.db.rpc("chats_overview_rows", { p_user_id: bob.id, p_user_email: bob.email });
            expect(body.error).not.toBeNull();
            expect(body.data).toBeNull();
        });
    });

    // -------------------------------------------------------------------
    describe("chat_access_grants", () => {
        it("shows a chat's roster to its readers only", async () => {
            expect((await outcome(alice.db.from("chat_access_grants").select("id").eq("chat_id", personalChat))).rows).toBe(4);
            expect((await outcome(carol.db.from("chat_access_grants").select("id").eq("chat_id", personalChat))).rows).toBe(4);
            expect((await outcome(eve.db.from("chat_access_grants").select("id"))).rows).toBe(0);
            expect((await outcome(uma.db.from("chat_access_grants").select("id"))).rows).toBe(0);
            // Unfiltered: exactly the grants on chats bob can open.
            expect((await outcome(bob.db.from("chat_access_grants").select("id"))).rows).toBe(5);
        });

        it("refuses every direct write, even by an owner", async () => {
            expect((await outcome(alice.db.from("chat_access_grants").insert({ chat_id: personalChat, email: eve.email, role: "viewer" }))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("chat_access_grants").update({ role: "owner" }).eq("chat_id", personalChat))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(bob.db.from("chat_access_grants").delete().eq("chat_id", personalChat))).errorCode).toBe(PERMISSION_DENIED);
            expect(await adminCount("chat_access_grants", "chat_id", personalChat)).toBe(4);
        });

        it("grants and revokes only through the owner's functions, with the API's checks", async () => {
            const grant = (user: RlsUser, chat: string, email: string, role = "viewer", actor = user.id) =>
                user.db.rpc("set_chat_access_grant", { p_resource_id: chat, p_email: email, p_role: role, p_actor_id: actor });

            const added = await grant(alice, personalChat, eve.email.toUpperCase());
            expect(added.error).toBeNull();
            expect((added.data as { email: string; role: string }).email).toBe(eve.email);
            expect(await chatIdsOf(eve)).toEqual([personalChat]);
            // Owner by grant manages access too.
            expect((await grant(dave, personalChat, eve.email, "editor")).error).toBeNull();

            // An editor, a viewer and a stranger cannot; nor can anyone act
            // as the owner.
            expect((await grant(bob, personalChat, eve.email, "owner")).error?.code).toBe(PERMISSION_DENIED);
            expect((await grant(carol, personalChat, eve.email, "owner")).error?.code).toBe(PERMISSION_DENIED);
            expect((await grant(eve, personalChat, eve.email, "owner")).error?.code).toBe(PERMISSION_DENIED);
            expect((await grant(eve, personalChat, eve.email, "owner", alice.id)).error?.code).toBe(PERMISSION_DENIED);

            // The API's validation.
            expect((await grant(alice, personalChat, "not-an-email")).error?.code).toBe("22023");
            expect((await grant(alice, personalChat, eve.email, "admin")).error?.code).toBe("22023");
            expect((await grant(dave, personalChat, alice.email)).error?.message).toBe("The chat creator already has owner access");
            expect((await grant(alice, personalChat, "nobody@test.local")).error?.message).toBe("nobody@test.local does not belong to a Mike user.");
            expect((await grant(alice, teamChat, eve.email)).error?.message).toBe(`${eve.email} is not a member of this organization.`);
            expect((await grant(alice, projectChat, eve.email)).error?.code).toBe("23514");
            expect((await grant(alice, personalChat, alice.email)).error?.code).toBe("22023");
            expect((await grant(alice, teamChat, oscar.email)).error).toBeNull();
            const roles = (await must(admin().from("chat_access_grants").select("email, role").eq("chat_id", personalChat).eq("email", eve.email))) as { role: string }[];
            expect(roles).toEqual([{ email: eve.email, role: "editor" }]);

            const remove = (user: RlsUser, chat: string, email: string, actor = user.id) =>
                user.db.rpc("remove_chat_access_grant", { p_resource_id: chat, p_email: email, p_actor_id: actor });
            expect((await remove(carol, personalChat, eve.email)).error?.code).toBe(PERMISSION_DENIED);
            expect((await remove(eve, personalChat, eve.email, alice.id)).error?.code).toBe(PERMISSION_DENIED);
            expect((await remove(alice, personalChat, eve.email)).data).toBe(true);
            expect((await remove(alice, teamChat, oscar.email)).data).toBe(true);
            expect(await chatIdsOf(eve)).toEqual([]);
        });

        it("lets a recipient leave only their own editor or viewer grant", async () => {
            const chat = randomUUID();
            await must(admin().from("chats").insert({ id: chat, user_id: alice.id }));
            await must(admin().from("chat_access_grants").insert([
                { chat_id: chat, email: carol.email, role: "viewer" },
                { chat_id: chat, email: dave.email, role: "owner" },
            ]));
            const leave = (user: RlsUser, id: string, email: string) =>
                user.db.rpc("leave_chat", { p_chat_id: chat, p_user_id: id, p_user_email: email });
            expect((await leave(eve, carol.id, carol.email)).error?.code).toBe(PERMISSION_DENIED);
            expect((await leave(eve, eve.id, carol.email)).error?.code).toBe(PERMISSION_DENIED);
            expect((await leave(dave, dave.id, dave.email)).data).toBe(false);
            expect((await leave(carol, carol.id, carol.email)).data).toBe(true);
            expect(await adminCount("chat_access_grants", "chat_id", chat)).toBe(1);
            await admin().from("chats").delete().eq("id", chat);
        });
    });

    // -------------------------------------------------------------------
    describe("chat_messages", () => {
        it("reads messages with the chat", async () => {
            expect((await outcome(bob.db.from("chat_messages").select("id").eq("chat_id", personalChat))).rows).toBeGreaterThanOrEqual(2);
            expect((await outcome(eve.db.from("chat_messages").select("id"))).rows).toBe(0);
            expect((await outcome(uma.db.from("chat_messages").select("id"))).rows).toBe(0);
            expect((await outcome(mia.db.from("chat_messages").select("id"))).rows).toBe(1);
        });

        it("accepts only the caller's own user message, in a chat they may write to", async () => {
            const id = randomUUID();
            const own = await outcome(bob.db.from("chat_messages").insert({ id, chat_id: personalChat, role: "user", author_user_id: bob.id, content: [] }).select("id").single());
            expect(own).toEqual({ rows: 1, errorCode: null });

            const denied = [
                carol.db.from("chat_messages").insert({ chat_id: personalChat, role: "user", author_user_id: carol.id }),
                eve.db.from("chat_messages").insert({ chat_id: personalChat, role: "user", author_user_id: eve.id }),
                bob.db.from("chat_messages").insert({ chat_id: personalChat, role: "assistant", author_user_id: bob.id }),
                bob.db.from("chat_messages").insert({ chat_id: personalChat, role: "user", author_user_id: alice.id }),
                bob.db.from("chat_messages").insert({ chat_id: personalChat, role: "user", author_user_id: bob.id, citations: [] }),
                bob.db.from("chat_messages").insert({ chat_id: personalChat, role: "user", author_user_id: bob.id, memory_input_message_id: aliceMessage }),
                bob.db.from("chat_messages").insert({ chat_id: personalChat, role: "user", author_user_id: bob.id, created_at: "2000-01-01T00:00:00Z" }),
            ];
            for (const query of denied) expect((await outcome(query)).errorCode).toBe(PERMISSION_DENIED);
        });

        it("never lets a user edit or delete a message directly", async () => {
            expect((await outcome(alice.db.from("chat_messages").update({ content: [] }).eq("id", aliceAnswer))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("chat_messages").delete().eq("id", aliceMessage))).errorCode).toBe(PERMISSION_DENIED);
            expect(await adminCount("chat_messages", "id", aliceMessage)).toBe(1);
        });

        it("discards only the caller's own unanswered input", async () => {
            const input = randomUUID();
            await must(bob.db.from("chat_messages").insert({ id: input, chat_id: personalChat, role: "user", author_user_id: bob.id }));
            const discard = (user: RlsUser, message: string, actor = user.id) =>
                user.db.rpc("discard_rejected_chat_input", { p_chat_id: personalChat, p_message_id: message, p_user_id: actor });
            expect((await discard(eve, input, bob.id)).error?.code).toBe(PERMISSION_DENIED);
            expect((await discard(bob, aliceMessage)).data).toBe(false);
            expect((await discard(alice, aliceMessage)).data).toBe(false); // answered
            expect((await discard(bob, input)).data).toBe(true);
            expect(await adminCount("chat_messages", "id", input)).toBe(0);
        });
    });

    // -------------------------------------------------------------------
    describe("assistant turns bound to a run", () => {
        const open = (user: RlsUser, chat: string, message: string, input: string | null, actor = user.id, surface = "chat") =>
            user.db.rpc("open_assistant_turn", { p_surface: surface, p_chat_id: chat, p_message_id: message, p_input_message_id: input, p_author_user_id: actor });
        const save = (user: RlsUser, chat: string, message: string, content: unknown, surface = "chat") =>
            user.db.rpc("save_assistant_turn", { p_surface: surface, p_chat_id: chat, p_message_id: message, p_content: content, p_citations: [] });

        it("saves an answer only into a turn the caller opened and has not closed", async () => {
            const input = randomUUID();
            const answer = randomUUID();
            await must(bob.db.from("chat_messages").insert({ id: input, chat_id: personalChat, role: "user", author_user_id: bob.id }));

            // Not as someone else; not by a viewer; not answering someone
            // else's message.
            expect((await open(eve, personalChat, answer, input, bob.id)).error?.code).toBe(PERMISSION_DENIED);
            expect((await open(carol, personalChat, answer, null)).error?.code).toBe(PERMISSION_DENIED);
            expect((await open(bob, personalChat, answer, aliceMessage)).error?.code).toBe(PERMISSION_DENIED);
            expect((await open(bob, teamChat, answer, input)).error?.code).toBe(PERMISSION_DENIED);
            expect(await adminCount("chat_messages", "id", answer)).toBe(0);

            expect((await open(bob, personalChat, answer, input)).error).toBeNull();
            const reserved = (await must(admin().from("chat_messages").select("role, content, author_user_id, memory_input_message_id").eq("id", answer).single())) as Record<string, unknown>;
            expect(reserved).toEqual({ role: "assistant", content: null, author_user_id: bob.id, memory_input_message_id: input });
            // A second open of the same message fails.
            expect((await open(bob, personalChat, answer, input)).error).not.toBeNull();

            expect((await save(alice, personalChat, answer, [{ type: "text", text: "forged" }])).error?.code).toBe(PERMISSION_DENIED);
            expect((await save(bob, personalChat, answer, { not: "an array" })).error?.code).toBe("22023");
            expect((await save(bob, personalChat, answer, [{ type: "text", text: "answer" }])).data).toBe("saved");

            // Appending is bound to the run too.
            const events = { p_chat_id: personalChat, p_message_id: answer, p_events: [{ type: "text", text: "more" }], p_citations: [] };
            expect((await eve.db.rpc("append_chat_assistant_events", { ...events, p_author_user_id: bob.id })).error?.code).toBe(PERMISSION_DENIED);
            expect((await bob.db.rpc("append_chat_assistant_events", { ...events, p_author_user_id: bob.id })).data).toBe("appended");
            expect((await alice.db.rpc("append_chat_assistant_events", { ...events, p_message_id: aliceAnswer, p_author_user_id: alice.id })).data).toBe("forbidden");

            expect((await eve.db.rpc("close_assistant_turn", { p_message_id: answer })).data).toBe(false);
            expect((await bob.db.rpc("close_assistant_turn", { p_message_id: answer })).data).toBe(true);
            expect((await save(bob, personalChat, answer, [])).error?.code).toBe(PERMISSION_DENIED);
            expect((await bob.db.rpc("append_chat_assistant_events", { ...events, p_author_user_id: bob.id })).data).toBe("forbidden");

            const stored = (await must(admin().from("chat_messages").select("content").eq("id", answer).single())) as { content: unknown[] };
            expect(stored.content).toEqual([{ type: "text", text: "answer" }, { type: "text", text: "more" }]);
        });

        it("writes nothing more into a running turn once the caller's write access is revoked", async () => {
            const answer = randomUUID();
            expect((await open(bob, personalChat, answer, null)).error).toBeNull();
            expect((await save(bob, personalChat, answer, [{ type: "text", text: "partial" }])).data).toBe("saved");
            await must(admin().from("chat_access_grants").update({ role: "viewer" }).eq("chat_id", personalChat).eq("email", bob.email));
            try {
                expect((await save(bob, personalChat, answer, [{ type: "text", text: "after" }])).data).toBe("stale");
                const events = { p_chat_id: personalChat, p_message_id: answer, p_author_user_id: bob.id, p_events: [{ type: "text", text: "more" }], p_citations: [] };
                expect((await bob.db.rpc("append_chat_assistant_events", events)).data).toBe("forbidden");
                const subagent = { chat_id: personalChat, message_id: answer, delegation_id: "revoked", user_id: bob.id, status: "completed", transcript: [] };
                expect((await outcome(bob.db.from("chat_subagent_runs").insert(subagent))).errorCode).toBe(PERMISSION_DENIED);
                const stored = (await must(admin().from("chat_messages").select("content").eq("id", answer).single())) as { content: unknown[] };
                expect(stored.content).toEqual([{ type: "text", text: "partial" }]);
            } finally {
                await must(admin().from("chat_access_grants").update({ role: "editor" }).eq("chat_id", personalChat).eq("email", bob.email));
                await bob.db.rpc("close_assistant_turn", { p_message_id: answer });
            }
        });

        it("reopens a paused turn only for the caller's own ask_inputs answer", async () => {
            const answer = randomUUID();
            await must(admin().from("chat_messages").insert({
                id: answer, chat_id: personalChat, role: "assistant", author_user_id: bob.id,
                content: [{ type: "ask_inputs", event_id: "ask-1" }],
            }));
            const response = (author: string) => ({
                type: "ask_inputs_response", ask_event_id: "ask-1", assistant_message_id: answer, author_user_id: author, responses: [],
            });
            const call = (user: RlsUser, actor: string, author = actor) =>
                user.db.rpc("append_chat_ask_inputs_response", {
                    p_chat_id: personalChat, p_message_id: answer, p_author_user_id: actor, p_ask_event_id: "ask-1", p_response: response(author),
                });
            expect((await call(eve, bob.id)).error?.code).toBe(PERMISSION_DENIED);
            expect((await call(bob, bob.id, alice.id)).error?.code).toBe("22023");
            expect((await call(carol, carol.id)).data).toBe("forbidden");
            expect((await call(bob, bob.id)).data).toBe("appended");
            expect((await save(bob, personalChat, answer, [{ type: "text", text: "continued" }])).data).toBe("saved");
            await bob.db.rpc("close_assistant_turn", { p_message_id: answer });
        });

        it("keeps the run table closed", async () => {
            expect((await outcome(bob.db.from("assistant_turn_runs").select("*"))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(bob.db.from("assistant_turn_runs").insert({ message_id: aliceAnswer, surface: "chat", chat_id: personalChat, user_id: bob.id, expires_at: "2100-01-01" }))).errorCode).toBe(PERMISSION_DENIED);
        });
    });

    // -------------------------------------------------------------------
    describe("chat_subagent_runs", () => {
        it("stores a transcript only in the caller's open turn, and shows it only to them", async () => {
            const answer = randomUUID();
            await must(bob.db.rpc("open_assistant_turn", { p_surface: "chat", p_chat_id: personalChat, p_message_id: answer, p_input_message_id: null, p_author_user_id: bob.id }));
            const row = (user: string, delegation: string, chat = personalChat, message = answer) => ({
                chat_id: chat, message_id: message, delegation_id: delegation, user_id: user, status: "completed", transcript: [],
            });
            expect((await outcome(bob.db.from("chat_subagent_runs").insert(row(bob.id, "d1")))).errorCode).toBeNull();
            expect((await outcome(bob.db.from("chat_subagent_runs").insert(row(alice.id, "d2")))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("chat_subagent_runs").insert(row(alice.id, "d3")))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(bob.db.from("chat_subagent_runs").insert(row(bob.id, "d4", projectChat)))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(bob.db.from("chat_subagent_runs").insert({ ...row(bob.id, "d5"), expires_at: "2100-01-01" }))).errorCode).toBe(PERMISSION_DENIED);

            expect((await outcome(bob.db.from("chat_subagent_runs").select("id"))).rows).toBe(1);
            expect((await outcome(alice.db.from("chat_subagent_runs").select("id"))).rows).toBe(0);
            expect((await outcome(bob.db.from("chat_subagent_runs").delete().eq("message_id", answer))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(bob.db.from("chat_subagent_runs").update({ status: "incomplete" }).eq("message_id", answer))).errorCode).toBe(PERMISSION_DENIED);

            await bob.db.rpc("close_assistant_turn", { p_message_id: answer });
            expect((await outcome(bob.db.from("chat_subagent_runs").insert(row(bob.id, "d6")))).errorCode).toBe(PERMISSION_DENIED);
            expect(await adminCount("chat_subagent_runs", "message_id", answer)).toBe(1);
        });
    });

    // -------------------------------------------------------------------
    describe("Word add-in", () => {
        let aliceDoc: string;
        let aliceWordChat: string;
        let teamWordChat: string;
        let aliceWordAnswer: string;

        beforeAll(async () => {
            const doc = await alice.db.from("word_documents").upsert(
                { user_id: alice.id, client_document_id: randomUUID(), updated_at: new Date().toISOString() },
                { onConflict: "user_id,client_document_id" },
            ).select("id").single();
            if (doc.error) throw new Error(JSON.stringify(doc.error));
            aliceDoc = (doc.data as { id: string }).id;
        });

        it("keeps documents to their owner", async () => {
            expect((await outcome(alice.db.from("word_documents").select("id"))).rows).toBe(1);
            expect((await outcome(eve.db.from("word_documents").select("id"))).rows).toBe(0);
            expect((await outcome(eve.db.from("word_documents").insert({ user_id: alice.id, client_document_id: randomUUID() }))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(eve.db.from("word_documents").update({ updated_at: new Date().toISOString() }).eq("id", aliceDoc).select("id"))).rows).toBe(0);
            expect((await outcome(alice.db.from("word_documents").update({ user_id: eve.id }).eq("id", aliceDoc))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(eve.db.from("word_documents").delete().eq("id", aliceDoc).select("id"))).rows).toBe(0);
        });

        it("creates Word chats only on the caller's own document and workspace", async () => {
            const own = await alice.db.from("word_chats").insert({ word_document_id: aliceDoc, user_id: alice.id }).select("id").single();
            expect(own.error).toBeNull();
            aliceWordChat = (own.data as { id: string }).id;
            const team = await alice.db.from("word_chats").insert({ word_document_id: aliceDoc, user_id: alice.id, org_id: teamOrg }).select("id").single();
            expect(team.error).toBeNull();
            teamWordChat = (team.data as { id: string }).id;

            expect((await outcome(eve.db.from("word_chats").insert({ word_document_id: aliceDoc, user_id: eve.id }))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(eve.db.from("word_chats").insert({ word_document_id: aliceDoc, user_id: alice.id }))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("word_chats").insert({ word_document_id: aliceDoc, user_id: alice.id, org_id: deletedOrg }))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("word_chats").insert({ word_document_id: aliceDoc, user_id: alice.id, title: "t" }))).errorCode).toBe(PERMISSION_DENIED);
        });

        it("shows a Word chat only to its author, while they can reach its workspace", async () => {
            expect((await outcome(alice.db.from("word_chats").select("id"))).rows).toBe(2);
            expect((await outcome(eve.db.from("word_chats").select("id"))).rows).toBe(0);
            // Its author deletes a document only once no chat is left about it.
            expect((await outcome(alice.db.from("word_documents").delete().eq("id", aliceDoc).select("id"))).rows).toBe(0);
            expect((await outcome(oscar.db.from("word_chats").select("id"))).rows).toBe(0);
            await must(admin().from("org_members").delete().eq("org_id", teamOrg).eq("user_id", alice.id));
            expect((await outcome(alice.db.from("word_chats").select("id"))).rows).toBe(1);
            expect((await outcome(alice.db.from("word_chats").update({ title: "x" }).eq("id", teamWordChat).select("id"))).rows).toBe(0);
            await must(admin().from("org_members").insert({ org_id: teamOrg, user_id: alice.id, role: "member" }));
        });

        it("lets the author change settings but never owner, document or workspace", async () => {
            expect((await outcome(alice.db.from("word_chats").update({ model: "m", updated_at: new Date().toISOString() }).eq("id", aliceWordChat).select("id"))).rows).toBe(1);
            expect((await outcome(eve.db.from("word_chats").update({ model: "m" }).eq("id", aliceWordChat).select("id"))).rows).toBe(0);
            for (const patch of [{ user_id: eve.id }, { org_id: teamOrg }, { word_document_id: randomUUID() }]) {
                expect((await outcome(alice.db.from("word_chats").update(patch).eq("id", aliceWordChat))).errorCode).toBe(PERMISSION_DENIED);
            }
            expect((await outcome(eve.db.from("word_chats").delete().eq("id", aliceWordChat).select("id"))).rows).toBe(0);
        });

        it("accepts only the author's own user messages, and answers through a turn", async () => {
            const input = randomUUID();
            expect((await outcome(alice.db.from("word_chat_messages").insert({ id: input, chat_id: aliceWordChat, role: "user", author_user_id: alice.id }))).errorCode).toBeNull();
            expect((await outcome(alice.db.from("word_chat_messages").insert({ chat_id: aliceWordChat, role: "assistant", author_user_id: alice.id }))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(eve.db.from("word_chat_messages").insert({ chat_id: aliceWordChat, role: "user", author_user_id: eve.id }))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(eve.db.from("word_chat_messages").select("id"))).rows).toBe(0);
            expect((await outcome(alice.db.from("word_chat_messages").update({ content: [] }).eq("id", input))).errorCode).toBe(PERMISSION_DENIED);

            aliceWordAnswer = randomUUID();
            const turn = { p_surface: "word", p_chat_id: aliceWordChat, p_message_id: aliceWordAnswer, p_input_message_id: input };
            expect((await eve.db.rpc("open_assistant_turn", { ...turn, p_author_user_id: alice.id })).error?.code).toBe(PERMISSION_DENIED);
            expect((await eve.db.rpc("open_assistant_turn", { ...turn, p_input_message_id: null, p_author_user_id: eve.id })).error?.code).toBe(PERMISSION_DENIED);
            expect((await alice.db.rpc("open_assistant_turn", { ...turn, p_author_user_id: alice.id })).error).toBeNull();
            expect((await alice.db.rpc("save_assistant_turn", { p_surface: "word", p_chat_id: aliceWordChat, p_message_id: aliceWordAnswer, p_content: [], p_citations: [] })).data).toBe("saved");
        });

        it("records proposed edits on the author's own answers, and only their outcome changes", async () => {
            const edit = { word_chat_message_id: aliceWordAnswer, block_index: 0, original_text: "a", replacement_text: "b", apply_mode: "approval" };
            const inserted = await alice.db.from("word_document_edits").upsert(edit, { onConflict: "word_chat_message_id,block_index", ignoreDuplicates: true }).select("id");
            expect(inserted.error).toBeNull();
            expect((await outcome(eve.db.from("word_document_edits").insert({ ...edit, block_index: 1 }))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("word_document_edits").insert({ ...edit, block_index: 2, apply_status: "applied" }))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(eve.db.from("word_document_edits").select("id"))).rows).toBe(0);

            expect((await outcome(alice.db.from("word_document_edits").update({ apply_status: "applied", applied_at: new Date().toISOString() }).eq("word_chat_message_id", aliceWordAnswer).select("id"))).rows).toBe(1);
            expect((await outcome(eve.db.from("word_document_edits").update({ apply_status: "failed" }).eq("word_chat_message_id", aliceWordAnswer).select("id"))).rows).toBe(0);
            expect((await outcome(alice.db.from("word_document_edits").update({ replacement_text: "evil" }).eq("word_chat_message_id", aliceWordAnswer))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("word_document_edits").delete().eq("word_chat_message_id", aliceWordAnswer))).errorCode).toBe(PERMISSION_DENIED);
            const stored = (await must(admin().from("word_document_edits").select("apply_status, replacement_text").eq("word_chat_message_id", aliceWordAnswer))) as unknown[];
            expect(stored).toEqual([{ apply_status: "applied", replacement_text: "b" }]);
        });

        it("deletes the author's own Word chat", async () => {
            expect((await outcome(alice.db.from("word_chats").delete().eq("id", teamWordChat).select("id"))).rows).toBe(1);
            expect(await adminCount("word_chats", "id", teamWordChat)).toBe(0);
        });
    });

    // -------------------------------------------------------------------
    describe("memory", () => {
        let aliceFile: { id: string; revision: number; epoch: number };
        let projectFile: { id: string; revision: number; epoch: number };

        beforeAll(async () => {
            const own = await must(alice.db.rpc("ensure_user_memory_file", { p_user_id: alice.id, p_org_id: null }));
            aliceFile = (own as typeof aliceFile[]).at(0)!;
            const proj = await must(carol.db.rpc("ensure_project_memory_file", { p_project_id: project }));
            projectFile = (proj as typeof projectFile[]).at(0)!;
        });

        it("keeps personal memory to its person and project memory to the project", async () => {
            expect((await outcome(alice.db.from("memory_files").select("id").eq("id", aliceFile.id))).rows).toBe(1);
            expect((await outcome(bob.db.from("memory_files").select("id").eq("id", aliceFile.id))).rows).toBe(0);
            expect((await outcome(carol.db.from("memory_files").select("id").eq("id", projectFile.id))).rows).toBe(1);
            expect((await outcome(eve.db.from("memory_files").select("id").eq("scope", "project"))).rows).toBe(0);
            // Unfiltered: eve sees exactly her own files.
            const eveRows = (await must(eve.db.from("memory_files").select("user_id"))) as { user_id: string }[];
            expect(eveRows.every((row) => row.user_id === eve.id)).toBe(true);
            expect((await eve.db.rpc("ensure_project_memory_file", { p_project_id: project })).error?.code).toBe(PERMISSION_DENIED);
        });

        it("hides a workspace's personal memory once its person leaves the workspace", async () => {
            const teamFile = (await must(mia.db.rpc("ensure_user_memory_file", { p_user_id: mia.id, p_org_id: teamOrg })) as { id: string }[])[0];
            expect((await outcome(mia.db.from("memory_files").select("id").eq("id", teamFile.id))).rows).toBe(1);
            await must(admin().from("org_members").delete().eq("org_id", teamOrg).eq("user_id", mia.id));
            expect((await outcome(mia.db.from("memory_files").select("id").eq("id", teamFile.id))).rows).toBe(0);
            await must(admin().from("org_members").insert({ org_id: teamOrg, user_id: mia.id, role: "member" }));
        });

        it("refuses every direct write", async () => {
            expect((await outcome(alice.db.from("memory_files").insert({ scope: "user", user_id: alice.id, org_id: teamOrg }))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("memory_files").update({ content: "x" }).eq("id", aliceFile.id))).errorCode).toBe(PERMISSION_DENIED);
            expect((await outcome(alice.db.from("memory_files").delete().eq("id", aliceFile.id))).errorCode).toBe(PERMISSION_DENIED);
        });

        it("writes memory by hand only as the caller, into memory they may edit", async () => {
            const write = (user: RlsUser, file: typeof aliceFile, extra: Record<string, unknown> = {}, actor = user.id) =>
                user.db.rpc("write_memory_file", {
                    p_memory_file_id: file.id, p_expected_revision: file.revision, p_expected_epoch: file.epoch,
                    p_content: "note", p_content_sha256: "0".repeat(64), p_size_bytes: 4, p_source: "manual", p_updated_by: actor, ...extra,
                });
            expect((await write(bob, aliceFile)).error?.code).toBe(PERMISSION_DENIED);
            expect((await write(bob, aliceFile, {}, alice.id)).error?.code).toBe(PERMISSION_DENIED);
            expect((await write(alice, aliceFile, { p_source: "curator" })).error?.code).toBe(PERMISSION_DENIED);
            expect((await write(alice, aliceFile, { p_source_job_id: randomUUID() })).error?.code).toBe(PERMISSION_DENIED);
            expect((await write(carol, projectFile)).error?.code).toBe(PERMISSION_DENIED);
            expect((await write(alice, aliceFile)).error).toBeNull();
            expect((await write(bob, projectFile)).error).toBeNull();
            const stored = (await must(admin().from("memory_files").select("content, updated_by").eq("id", projectFile.id).single())) as Record<string, unknown>;
            expect(stored).toEqual({ content: "note", updated_by: bob.id });
        });

        it("wipes and re-enables only memory the caller manages", async () => {
            const wipe = (user: RlsUser, file: string, actor = user.id) =>
                user.db.rpc("wipe_memory_file", { p_memory_file_id: file, p_enabled: false, p_updated_by: actor, p_source: "settings" });
            expect((await wipe(bob, aliceFile.id)).error?.code).toBe(PERMISSION_DENIED);
            expect((await wipe(bob, projectFile.id)).error?.code).toBe(PERMISSION_DENIED);
            expect((await wipe(eve, aliceFile.id, alice.id)).error?.code).toBe(PERMISSION_DENIED);
            expect((await bob.db.rpc("wipe_memory_files", { p_ids: [aliceFile.id], p_enabled: null, p_updated_by: bob.id })).error?.code).toBe(PERMISSION_DENIED);
            expect((await bob.db.rpc("enable_memory_file", { p_memory_file_id: projectFile.id, p_updated_by: bob.id })).error?.code).toBe(PERMISSION_DENIED);
            expect((await eve.db.rpc("enable_memory_file", { p_memory_file_id: aliceFile.id, p_updated_by: alice.id })).error?.code).toBe(PERMISSION_DENIED);
            const stored = (await must(admin().from("memory_files").select("content").eq("id", projectFile.id).single())) as { content: string };
            expect(stored.content).toBe("note");

            expect((await wipe(alice, projectFile.id)).error).toBeNull();
            expect((await wipe(alice, aliceFile.id)).error).toBeNull();
            expect((await alice.db.rpc("enable_memory_file", { p_memory_file_id: aliceFile.id, p_updated_by: alice.id })).error).toBeNull();
        });

        it("binds every memory function's actor to the caller", async () => {
            const calls = [
                eve.db.rpc("ensure_user_memory_file", { p_user_id: alice.id, p_org_id: null }),
                eve.db.rpc("delete_user_private_memories", { p_user_id: alice.id, p_org_id: null }),
                eve.db.rpc("begin_memory_conversation_turn", { p_surface: "chat", p_conversation_id: personalChat, p_actor_user_id: alice.id, p_activity_id: randomUUID(), p_lease_seconds: 60, p_quiet_seconds: 1 }),
                eve.db.rpc("schedule_memory_consolidation", { p_surface: "chat", p_conversation_id: personalChat, p_actor_user_id: alice.id, p_project_id: null, p_turn_id: aliceAnswer, p_activity_id: randomUUID(), p_quiet_seconds: 1 }),
                eve.db.rpc("purge_org_chats", { p_org_id: teamOrg, p_actor_id: oscar.id }),
                eve.db.rpc("wipe_org_memories", { p_org_id: teamOrg, p_actor_id: oscar.id }),
            ];
            for (const call of calls) expect((await call).error?.code).toBe(PERMISSION_DENIED);
        });

        it("tracks turns only in conversations the caller may write to", async () => {
            const turn = (user: RlsUser, chat: string, activity: string) =>
                user.db.rpc("begin_memory_conversation_turn", { p_surface: "chat", p_conversation_id: chat, p_actor_user_id: user.id, p_activity_id: activity, p_lease_seconds: 60, p_quiet_seconds: 1 });
            expect((await turn(carol, personalChat, randomUUID())).error?.code).toBe(PERMISSION_DENIED);
            expect((await turn(eve, personalChat, randomUUID())).error?.code).toBe(PERMISSION_DENIED);
            const activity = randomUUID();
            expect((await turn(bob, personalChat, activity)).error).toBeNull();
            // Someone else cannot release bob's lease, or take it over.
            const release = (user: RlsUser) => user.db.rpc("release_memory_conversation_turn", { p_surface: "chat", p_conversation_id: personalChat, p_activity_id: activity, p_quiet_seconds: 1 });
            expect((await release(alice)).data).toBe(false);
            expect((await turn(alice, personalChat, activity)).error).toBeNull();
            expect(sql(`select actor_user_id from public.memory_conversation_turn_leases where activity_id = '${activity}'`)).toBe(bob.id);
            expect((await release(bob)).data).toBe(true);

            // Naming a project to curate needs edit rights on it.
            const sched = await carol.db.rpc("schedule_memory_consolidation", { p_surface: "chat", p_conversation_id: projectChat, p_actor_user_id: carol.id, p_project_id: project, p_turn_id: aliceAnswer, p_activity_id: randomUUID(), p_quiet_seconds: 1 });
            expect(sched.error?.code).toBe(PERMISSION_DENIED);
        });

        it("purges an organization's content only for its owner", async () => {
            const orgChat = randomUUID();
            await must(admin().from("chats").insert({ id: orgChat, user_id: mia.id, org_id: teamOrg }));
            expect((await mia.db.rpc("purge_org_chats", { p_org_id: teamOrg, p_actor_id: mia.id })).error?.code).toBe(PERMISSION_DENIED);
            expect((await adam.db.rpc("wipe_org_memories", { p_org_id: teamOrg, p_actor_id: adam.id })).error?.code).toBe(PERMISSION_DENIED);
            expect(await adminCount("chats", "id", orgChat)).toBe(1);
            expect((await oscar.db.rpc("wipe_org_memories", { p_org_id: teamOrg, p_actor_id: oscar.id })).error).toBeNull();
            const purged = await oscar.db.rpc("purge_org_chats", { p_org_id: teamOrg, p_actor_id: oscar.id });
            expect(purged.error).toBeNull();
            expect(await adminCount("chats", "id", orgChat)).toBe(0);
            expect(await adminCount("chats", "id", teamChat)).toBe(0);
        });
    });

    // -------------------------------------------------------------------
    describe("closed tables and internal functions", () => {
        it("refuses all access to the curator's and the run's tables", async () => {
            for (const table of CLOSED_TABLES) {
                expect((await outcome(alice.db.from(table).select("*"))).errorCode).toBe(PERMISSION_DENIED);
                expect((await outcome(alice.db.from(table).insert({}))).errorCode).toBe(PERMISSION_DENIED);
                const key = table === "assistant_turn_runs" ? "message_id" : table === "memory_consolidation_results" ? "job_id" : table === "memory_conversation_turn_leases" ? "activity_id" : table === "memory_conversation_activity" ? "conversation_id" : "id";
                expect((await outcome(alice.db.from(table).delete().not(key, "is", null))).errorCode).toBe(PERMISSION_DENIED);
            }
        });

        it("keeps unguarded and worker-only functions away from users", async () => {
            const internal: [string, Record<string, unknown>][] = [
                ["ensure_user_memory_file_unchecked", { p_user_id: bob.id, p_org_id: null }],
                ["wipe_memory_file_unchecked", { p_memory_file_id: randomUUID(), p_enabled: null }],
                ["lock_memory_conversation_source", { p_surface: "chat", p_conversation_id: personalChat, p_actor_user_id: bob.id }],
                ["set_memory_consolidation_status", { p_state_id: randomUUID(), p_generation: 1, p_status: "idle", p_error_code: null, p_processed: false }],
                ["chat_access_role", { p_chat_id: personalChat, p_chat_user_id: alice.id, p_project_id: null, p_org_id: null, p_user_id: bob.id, p_user_email: bob.email }],
                ["set_chat_updated_at", {}],
                ["touch_chat_from_message", {}],
            ];
            for (const [name, args] of internal) {
                const result = await eve.db.rpc(name, args);
                expect(result.error, name).not.toBeNull();
            }
        });
    });

    // -------------------------------------------------------------------
    describe("catalog", () => {
        const expected: Record<string, string[]> = {
            chats: [
                "SELECT", "DELETE",
                "INSERT(model)", "INSERT(org_id)", "INSERT(project_id)", "INSERT(reasoning_level)", "INSERT(user_id)",
                "UPDATE(model)", "UPDATE(reasoning_level)", "UPDATE(title)",
            ],
            chat_access_grants: ["SELECT"],
            chat_messages: [
                "SELECT",
                "INSERT(author_user_id)", "INSERT(chat_id)", "INSERT(content)", "INSERT(files)", "INSERT(id)", "INSERT(playbook)", "INSERT(role)", "INSERT(skill)",
            ],
            chat_subagent_runs: [
                "SELECT",
                "INSERT(chat_id)", "INSERT(delegation_id)", "INSERT(message_id)", "INSERT(status)", "INSERT(transcript)", "INSERT(user_id)",
            ],
            word_documents: [
                "SELECT", "DELETE",
                "INSERT(client_document_id)", "INSERT(updated_at)", "INSERT(user_id)",
                "UPDATE(client_document_id)", "UPDATE(updated_at)", "UPDATE(user_id)",
            ],
            word_chats: [
                "SELECT", "DELETE",
                "INSERT(model)", "INSERT(org_id)", "INSERT(reasoning_level)", "INSERT(user_id)", "INSERT(word_document_id)",
                "UPDATE(model)", "UPDATE(reasoning_level)", "UPDATE(title)", "UPDATE(updated_at)",
            ],
            word_chat_messages: [
                "SELECT",
                "INSERT(author_user_id)", "INSERT(chat_id)", "INSERT(content)", "INSERT(files)", "INSERT(id)", "INSERT(playbook)", "INSERT(role)", "INSERT(skill)",
            ],
            word_document_edits: [
                "SELECT",
                "INSERT(apply_mode)", "INSERT(block_index)", "INSERT(formats)", "INSERT(occurrence)", "INSERT(original_text)", "INSERT(reason)", "INSERT(replacement_text)", "INSERT(word_chat_message_id)",
                "UPDATE(applied_at)", "UPDATE(applied_occurrences)", "UPDATE(apply_status)", "UPDATE(error_code)", "UPDATE(error_message)", "UPDATE(matched_occurrences)", "UPDATE(resolution_status)", "UPDATE(resolved_at)", "UPDATE(updated_at)",
            ],
            memory_files: ["SELECT"],
            memory_consolidation_states: [],
            memory_conversation_activity: [],
            memory_conversation_turn_leases: [],
            memory_consolidation_results: [],
            assistant_turn_runs: [],
        };

        function privileges(role: string, table: string): string[] {
            const tablePrivs = sql(`select privilege_type from information_schema.role_table_grants where table_schema = 'public' and table_name = '${table}' and grantee = '${role}'`);
            const columnPrivs = sql(`select privilege_type || '(' || column_name || ')' from information_schema.column_privileges where table_schema = 'public' and table_name = '${table}' and grantee = '${role}' and privilege_type in ('INSERT', 'UPDATE')`);
            const whole = tablePrivs.split("\n").filter(Boolean);
            // A whole-table grant also shows up per column; keep only
            // column grants the table grant does not cover.
            const columns = columnPrivs.split("\n").filter(Boolean).filter((p) => !whole.includes(p.split("(")[0]));
            return [...whole, ...columns].sort();
        }

        it("grants authenticated exactly what the policies cover, and anon nothing", () => {
            for (const table of CHAT_TABLES) {
                expect(privileges("authenticated", table), table).toEqual([...expected[table]].sort());
                expect(privileges("anon", table), table).toEqual([]);
            }
        });

        it("enables row-level security and has one policy per granted command", () => {
            for (const table of CHAT_TABLES) {
                expect(sql(`select relrowsecurity from pg_class where oid = 'public.${table}'::regclass`), table).toBe("t");
                const commands = sql(`select cmd from pg_policies where permissive = 'PERMISSIVE' and schemaname = 'public' and tablename = '${table}' order by cmd`).split("\n").filter(Boolean);
                const granted = [...new Set(expected[table].map((p) => p.split("(")[0]))].sort();
                expect(commands, table).toEqual(granted);
                const roles = sql(`select distinct roles::text from pg_policies where permissive = 'PERMISSIVE' and schemaname = 'public' and tablename = '${table}'`);
                if (commands.length) expect(roles, table).toBe("{authenticated}");
            }
        });

        it("exposes the guarded functions to signed-in users and never to anon", () => {
            const exposed = [
                "get_chats_overview", "open_assistant_turn", "save_assistant_turn", "close_assistant_turn",
                "discard_rejected_chat_input", "append_chat_assistant_events", "append_chat_ask_inputs_response",
                "set_chat_access_grant", "remove_chat_access_grant", "leave_chat",
                "ensure_user_memory_file", "ensure_project_memory_file", "write_memory_file", "wipe_memory_file",
                "wipe_memory_files", "enable_memory_file", "delete_user_private_memories",
                "begin_memory_conversation_turn", "release_memory_conversation_turn", "schedule_memory_consolidation",
                "purge_org_chats", "wipe_org_memories",
            ];
            for (const name of exposed) {
                const row = sql(`select bool_and(has_function_privilege('authenticated', p.oid, 'execute')) || ',' || bool_or(has_function_privilege('anon', p.oid, 'execute')) || ',' || bool_and(p.prosecdef) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = '${name}'`);
                expect(row, name).toBe("true,false,true");
            }
            const internal = ["chats_overview_rows", "ensure_user_memory_file_unchecked", "wipe_memory_file_unchecked", "chat_access_role", "lock_memory_conversation_source"];
            for (const name of internal) {
                const row = sql(`select bool_or(has_function_privilege('authenticated', p.oid, 'execute')) or bool_or(has_function_privilege('anon', p.oid, 'execute')) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = '${name}'`);
                expect(row, name).toBe("f");
            }
        });
    });
});
