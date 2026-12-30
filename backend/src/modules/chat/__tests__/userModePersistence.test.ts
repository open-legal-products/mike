import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    closeAssistantTurn,
    createReservedAssistantMessageUpdater,
    reserveAssistantMessage,
} from "../engine/routeStreaming";
import { discardRejectedChatInput } from "../chat.crud";
import { deleteContentGrant, upsertContentGrant } from "../../../lib/contentAccess";
import {
    insertAssistantMessage,
    openProjectAssistantTurn,
} from "../../project-chat/projectChat.service";

// As the signed-in user (DB_ACCESS_MODE=user) a user cannot write assistant
// rows, delete messages or write grant rows: these paths go through the
// guarded database functions instead. With the secret key nothing changes.

function rpcDb(result: { data?: unknown; error?: unknown } = {}) {
    const rpc = vi.fn(async () => ({ data: result.data ?? null, error: result.error ?? null }));
    const from = vi.fn(() => {
        throw new Error("no direct table access in user mode");
    });
    return { db: { rpc, from } as never, rpc, from };
}

describe("persistence in user mode", () => {
    beforeEach(() => vi.stubEnv("DB_ACCESS_MODE", "user"));
    afterEach(() => vi.unstubAllEnvs());

    it("reserves an assistant row by opening a turn", async () => {
        const { db, rpc } = rpcDb();
        await expect(reserveAssistantMessage({
            db, table: "word_chat_messages", id: "m1", chatId: "c1", inputMessageId: "u1", authorUserId: "user-1",
        })).resolves.toBeNull();
        expect(rpc).toHaveBeenCalledWith("open_assistant_turn", {
            p_surface: "word", p_chat_id: "c1", p_message_id: "m1", p_input_message_id: "u1", p_author_user_id: "user-1",
        });
    });

    it("saves into the open turn, and closes it", async () => {
        const { db, rpc } = rpcDb({ data: "saved" });
        const save = createReservedAssistantMessageUpdater({ db, table: "chat_messages", id: "m1", chatId: "c1", enabled: true });
        await expect(save([{ type: "content", text: "hi" }] as never, [])).resolves.toBeNull();
        expect(rpc).toHaveBeenCalledWith("save_assistant_turn", expect.objectContaining({
            p_surface: "chat", p_chat_id: "c1", p_message_id: "m1",
        }));
        await closeAssistantTurn(db, "m1");
        expect(rpc).toHaveBeenLastCalledWith("close_assistant_turn", { p_message_id: "m1" });
    });

    it("discards a rejected input through its function", async () => {
        const { db, rpc } = rpcDb({ data: true });
        await expect(discardRejectedChatInput(db, { chatId: "c1", inputMessageId: "u1", userId: "user-1" })).resolves.toEqual({ ok: true });
        expect(rpc).toHaveBeenCalledWith("discard_rejected_chat_input", { p_chat_id: "c1", p_message_id: "u1", p_user_id: "user-1" });
    });

    it("writes chat grants through the owner's functions and keeps their messages", async () => {
        const grant = { chat_id: "c1", email: "b@x.test", role: "viewer" };
        const ok = rpcDb({ data: [grant] });
        await expect(upsertContentGrant(ok.db, {
            kind: "chat", resourceId: "c1", email: "B@x.test", role: "viewer", createdBy: "user-1",
        })).resolves.toEqual({ ok: true, grant });
        expect(ok.rpc).toHaveBeenCalledWith("set_chat_access_grant", {
            p_resource_id: "c1", p_email: "b@x.test", p_role: "viewer", p_actor_id: "user-1",
        });

        const invalid = rpcDb({ error: { code: "22023", message: "b@x.test does not belong to a Mike user." } });
        await expect(upsertContentGrant(invalid.db, {
            kind: "chat", resourceId: "c1", email: "b@x.test", role: "viewer", createdBy: "user-1",
        })).resolves.toEqual({ ok: false, kind: "validation", detail: "b@x.test does not belong to a Mike user." });

        const removed = rpcDb({ data: true });
        await expect(deleteContentGrant(removed.db, { kind: "chat", resourceId: "c1", email: "b@x.test", actorId: "user-1" }))
            .resolves.toEqual({ ok: true, removed: true });
        expect(removed.rpc).toHaveBeenCalledWith("remove_chat_access_grant", { p_resource_id: "c1", p_email: "b@x.test", p_actor_id: "user-1" });
        await expect(deleteContentGrant(removed.db, { kind: "chat", resourceId: "c1", email: "b@x.test" }))
            .resolves.toMatchObject({ ok: false });
    });

    it("saves a project chat answer into the turn opened at its start", async () => {
        const { db, rpc } = rpcDb({ data: "saved" });
        await expect(openProjectAssistantTurn(db, { chatId: "c1", assistantMessageId: "m1", inputMessageId: "u1", authorUserId: "user-1" })).resolves.toBeNull();
        expect(rpc).toHaveBeenCalledWith("open_assistant_turn", expect.objectContaining({ p_message_id: "m1", p_surface: "chat" }));
        await expect(insertAssistantMessage(db, {
            chatId: "c1", assistantMessageId: "m1", events: [], citations: [], authorUserId: "user-1", inputMessageId: "u1",
        })).resolves.toEqual({ ok: true });
        expect(rpc).toHaveBeenLastCalledWith("save_assistant_turn", {
            p_surface: "chat", p_chat_id: "c1", p_message_id: "m1", p_content: null, p_citations: null,
        });
    });
});

describe("persistence with the secret key", () => {
    it("opens no turn and closes none", async () => {
        const { db, rpc } = rpcDb();
        await expect(openProjectAssistantTurn(db, { chatId: "c1", assistantMessageId: "m1", inputMessageId: null, authorUserId: "u" })).resolves.toBeNull();
        await closeAssistantTurn(db, "m1");
        expect(rpc).not.toHaveBeenCalled();
    });
});
