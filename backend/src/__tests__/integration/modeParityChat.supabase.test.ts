import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    discardRejectedChatInput,
    getAccessibleChat,
    grantChatAccess,
    leaveChat,
    revokeChatAccess,
} from "../../modules/chat/chat.service";
import {
    closeAssistantTurn,
    createReservedAssistantMessageUpdater,
    reserveAssistantMessage,
} from "../../modules/chat/engine/routeStreaming";
import type { Db } from "../../lib/supabase";
import { expectSameInBothModes } from "../helpers/modeParity";
import { createRlsStack, rlsStackAvailable, sql, type RlsStack, type RlsUser } from "../helpers/rlsStack";

// Chat sharing, leaving and the discarded input answer the same with the
// deployment's own handle and as the signed-in user. Runs against a real stack.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

maybeDescribe("chats answer the same in both database access modes", () => {
    let stack: RlsStack;
    let alice: RlsUser; // creator
    let vic: RlsUser; // somebody to share with
    let sam: RlsUser; // outside the organization
    let mia: RlsUser; // member of the organization
    let teamOrg: string;
    let known: Record<string, string>;

    async function chat(fields: Record<string, unknown> = {}): Promise<string> {
        const { data, error } = await stack.admin
            .from("chats")
            .insert({ user_id: alice.id, title: "Parity", ...fields })
            .select("id")
            .single();
        if (error || !data) throw error ?? new Error("seed failed");
        return data.id as string;
    }
    async function sharedWith(user: RlsUser, role: string, fields: Record<string, unknown> = {}) {
        const chatId = await chat(fields);
        const { error } = await stack.admin
            .from("chat_access_grants")
            .insert({ chat_id: chatId, email: user.email, role, created_by: alice.id });
        if (error) throw error;
        return chatId;
    }
    const grants = async (chatId: string) => {
        const { data, error } = await stack.admin
            .from("chat_access_grants")
            .select("email, role, created_by")
            .eq("chat_id", chatId)
            .order("email");
        if (error) throw error;
        return data;
    };

    /** As POST /chat/:chatId/access does: the chat is read first, then shared. */
    const share = (seed: () => Promise<string>, email: unknown, role: unknown, actor: RlsUser = alice) =>
        expectSameInBothModes(stack, {
            actor,
            known,
            seed,
            act: async (db: Db, chatId) => {
                const access = await getAccessibleChat(db, { chatId, userId: actor.id, userEmail: actor.email });
                if (!access.ok) return access;
                return grantChatAccess(db, { chatId, userId: actor.id, email, role });
            },
            state: grants,
        });

    beforeAll(async () => {
        stack = createRlsStack();
        [alice, vic, sam, mia] = await Promise.all(
            ["alice", "vic", "sam", "mia"].map((label) => stack.createUser(`parity-chat-${label}`)),
        );
        teamOrg = randomUUID();
        sql(`
            insert into public.organizations (id, name, kind) values ('${teamOrg}', 'Parity Chat Team', 'team');
            insert into public.org_members (org_id, user_id, role) values
              ('${teamOrg}', '${alice.id}', 'owner'),
              ('${teamOrg}', '${mia.id}', 'member');
        `);
        known = { alice: alice.id, vic: vic.id, sam: sam.id, mia: mia.id, teamOrg };
    }, 120_000);

    afterAll(async () => {
        if (!stack) return;
        if (alice) sql(`delete from public.chats where user_id = '${alice.id}'`);
        if (teamOrg) sql(`delete from public.organizations where id = '${teamOrg}'`);
        await stack.cleanup();
    });

    describe("sharing a chat", () => {
        it("gives somebody a role, and changes it", async () => {
            const given = await share(chat, ` ${vic.email.toUpperCase()} `, "editor");
            expect(given.answer).toMatchObject({ ok: true, grant: { email: vic.email, role: "editor", created_by: "<alice>" } });
            expect(given.state).toEqual([{ email: vic.email, role: "editor", created_by: "<alice>" }]);
            const changed = await share(() => sharedWith(vic, "viewer"), vic.email, "owner");
            expect(changed.state).toEqual([{ email: vic.email, role: "owner", created_by: "<alice>" }]);
        });

        it.each([
            ["no address", () => "", "viewer", "A valid email address is required"],
            ["something that is not an address", () => "vic", "viewer", "A valid email address is required"],
            ["a role that does not exist", () => vic.email, "manager", "role must be owner, editor or viewer"],
            ["an address that is nobody's", () => "nobody@parity.test", "viewer", "nobody@parity.test does not belong to a Mike user."],
        ])("refuses %s and writes nothing", async (_name, email, role, detail) => {
            const outcome = await share(chat, email(), role);
            expect(outcome).toEqual({ answer: { ok: false, kind: "validation", detail }, state: [] });
        });

        it("refuses to give the creator a grant, whoever asks", async () => {
            const outcome = await share(() => sharedWith(vic, "owner"), alice.email, "viewer", vic);
            expect(outcome.answer).toEqual({ ok: false, kind: "validation", detail: "The chat creator already has owner access" });
            expect(outcome.state).toHaveLength(1);
        });

        it("keeps an organization's chat inside the organization", async () => {
            const inOrg = () => chat({ org_id: teamOrg });
            const outsider = await share(inOrg, sam.email, "viewer");
            expect(outsider).toEqual({
                answer: { ok: false, kind: "validation", detail: `${sam.email} is not a member of this organization.` },
                state: [],
            });
            const member = await share(inOrg, mia.email, "viewer");
            expect(member.answer).toMatchObject({ ok: true });
        });
    });

    describe("taking a chat's share back", () => {
        const revoke = (seed: () => Promise<string>, email: string) =>
            expectSameInBothModes(stack, {
                actor: alice,
                known,
                seed,
                act: (db, chatId) => revokeChatAccess(db, { chatId, email, userId: alice.id }),
                state: grants,
            });

        it("removes the grant, and says when there was none", async () => {
            expect(await revoke(() => sharedWith(vic, "editor"), ` ${vic.email.toUpperCase()}`)).toEqual({
                answer: { ok: true, removed: true },
                state: [],
            });
            expect((await revoke(() => sharedWith(vic, "editor"), sam.email)).answer).toEqual({ ok: true, removed: false });
            expect((await revoke(chat, "  ")).answer).toEqual({ ok: true, removed: false });
        });
    });

    describe("leaving a chat", () => {
        const leave = (actor: RlsUser, seed: () => Promise<string>) =>
            expectSameInBothModes(stack, {
                actor,
                known,
                seed,
                act: (db, chatId) => leaveChat(db, { chatId, userId: actor.id, userEmail: actor.email }),
                state: grants,
            });

        it("removes the caller's own editor or viewer grant", async () => {
            expect(await leave(vic, () => sharedWith(vic, "viewer"))).toEqual({ answer: { ok: true }, state: [] });
            expect(await leave(vic, () => sharedWith(vic, "editor"))).toEqual({ answer: { ok: true }, state: [] });
        });

        it("refuses an owner, the creator and a stranger", async () => {
            const owner = await leave(vic, () => sharedWith(vic, "owner"));
            expect(owner.answer).toMatchObject({ ok: false, kind: "forbidden", detail: "Owners cannot leave their chat." });
            expect(owner.state).toHaveLength(1);
            expect((await leave(alice, chat)).answer).toMatchObject({ ok: false, kind: "forbidden" });
            expect((await leave(sam, () => sharedWith(vic, "viewer"))).answer).toMatchObject({ ok: false, kind: "not_found" });
        });
    });

    describe("discarding an input the run did not take", () => {
        async function input(author: RlsUser, answered: boolean) {
            const chatId = await chat();
            const messageId = randomUUID();
            const { error } = await stack.admin.from("chat_messages").insert([
                { id: messageId, chat_id: chatId, role: "user", content: [{ type: "text", text: "hello" }], author_user_id: author.id },
                ...(answered
                    ? [{ chat_id: chatId, role: "assistant", content: null, author_user_id: author.id, memory_input_message_id: messageId }]
                    : []),
            ]);
            if (error) throw error;
            return { chatId, messageId };
        }
        const discard = (actor: RlsUser, seed: () => Promise<{ chatId: string; messageId: string }>) =>
            expectSameInBothModes(stack, {
                actor,
                known,
                seed,
                act: (db, seeded) =>
                    discardRejectedChatInput(db, { chatId: seeded.chatId, inputMessageId: seeded.messageId, userId: actor.id }),
                state: async (seeded) => {
                    const { data, error } = await stack.admin
                        .from("chat_messages")
                        .select("role")
                        .eq("chat_id", seeded.chatId)
                        .order("role");
                    if (error) throw error;
                    return data;
                },
            });

        it("removes the caller's own unanswered message", async () => {
            expect(await discard(alice, () => input(alice, false))).toEqual({ answer: { ok: true }, state: [] });
        });

        it("leaves somebody else's message", async () => {
            const outcome = await discard(alice, () => input(vic, false));
            expect(outcome).toEqual({ answer: { ok: true }, state: [{ role: "user" }] });
        });
    });

    // Kept as two paths: the secret key writes the assistant row itself; a
    // signed-in user's answer is bound to a run the database opens and closes.
    describe("writing an answer", () => {
        it("leaves the same assistant message either way", async () => {
            const outcome = await expectSameInBothModes(stack, {
                actor: alice,
                known,
                seed: async () => {
                    const chatId = await chat();
                    const inputId = randomUUID();
                    const { error } = await stack.admin.from("chat_messages").insert({
                        id: inputId,
                        chat_id: chatId,
                        role: "user",
                        content: [{ type: "text", text: "hello" }],
                        author_user_id: alice.id,
                    });
                    if (error) throw error;
                    return { chatId, inputId };
                },
                act: async (db, seeded) => {
                    const turn = { db, table: "chat_messages" as const, id: randomUUID(), chatId: seeded.chatId };
                    const reserved = await reserveAssistantMessage({ ...turn, inputMessageId: seeded.inputId, authorUserId: alice.id });
                    const saved = await createReservedAssistantMessageUpdater(turn)([{ type: "text", text: "answer" }], [{ n: 1 }]);
                    await closeAssistantTurn(db, turn.id);
                    return { reserved, saved };
                },
                state: async (seeded) => {
                    const { data, error } = await stack.admin
                        .from("chat_messages")
                        .select("role, content, citations, author_user_id, memory_input_message_id")
                        .eq("chat_id", seeded.chatId)
                        .eq("role", "assistant");
                    if (error) throw error;
                    return data;
                },
            });
            expect(outcome).toEqual({
                answer: { reserved: null, saved: null },
                state: [
                    {
                        role: "assistant",
                        content: [{ type: "text", text: "answer" }],
                        citations: [{ n: 1 }],
                        author_user_id: "<alice>",
                        memory_input_message_id: "<id 1>",
                    },
                ],
            });
        });
    });
});
