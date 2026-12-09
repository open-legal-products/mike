// Unit tests for the review-chat services: the CRUD endpoints' branching, and
// the prepare step that runs before POST /:reviewId/chat writes its first SSE
// byte. The prepare step is where the interesting invariants live — a chat id
// from another review must not be adoptable, and the user's turn must not be
// stored before the chat row exists.

import { describe, it, expect, vi, beforeEach } from "vitest";

const { ensureReviewAccess, checkProjectAccess, filterAccessibleDocumentIds } =
    vi.hoisted(() => ({
        ensureReviewAccess: vi.fn(),
        checkProjectAccess: vi.fn(),
        filterAccessibleDocumentIds: vi.fn(),
    }));
// Partial: `creatorScopedAllowed` is pure policy and stays real — the chat
// gate's orphaned-creator branch is exactly what it decides — and the user
// facade's graph reads other `lib/access` exports at import time.
vi.mock("../../../lib/access", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../lib/access")>()),
    ensureReviewAccess,
    checkProjectAccess,
    filterAccessibleDocumentIds,
}));

const {
    getUserModelSettings,
    persistLastSelectedChatModel,
    persistLastSelectedReasoningLevel,
} = vi.hoisted(() => ({
    getUserModelSettings: vi.fn(),
    persistLastSelectedChatModel: vi.fn(),
    persistLastSelectedReasoningLevel: vi.fn(),
}));
vi.mock("../../user/user.settings", () => ({
    getUserModelSettings,
    persistLastSelectedChatModel,
    persistLastSelectedReasoningLevel,
}));

const { resolveEffectiveChatModel } = vi.hoisted(() => ({
    resolveEffectiveChatModel: vi.fn(),
}));
vi.mock("../../../lib/modelSelection", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../lib/modelSelection")>()),
    resolveEffectiveChatModel,
}));

const generateChatTitle = vi.hoisted(() => vi.fn());
vi.mock("../tabular.extract", () => ({ generateChatTitle }));

const loadReviewRows = vi.hoisted(() => vi.fn());
// Partial: filterReadableReviewRows is pure policy over the (mocked)
// filterAccessibleDocumentIds verdict and stays real.
vi.mock("../tabular.rows", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../tabular.rows")>()),
    loadReviewRows,
}));

import {
    deleteTabularReviewChat,
    listTabularReviewChatMessages,
    listTabularReviewChats,
    prepareTabularChat,
    titleTabularChat,
    updateTabularReviewChat,
} from "../tabular.chats";
import { callTo, makeFakeDb } from "./fakeDb";

const WHO = { userId: "user-1", userEmail: "me@example.com" };
const REVIEW = {
    id: "rev-1",
    user_id: "user-1",
    project_id: null,
    title: "Lease review",
    columns_config: [{ index: 0, name: "A" }],
};

beforeEach(() => {
    vi.clearAllMocks();
    ensureReviewAccess.mockResolvedValue({
        ok: true,
        isCreator: true,
        orgRole: null,
        projectRole: "owner",
    });
    checkProjectAccess.mockResolvedValue({ ok: false });
    filterAccessibleDocumentIds.mockImplementation(async (ids: string[]) => ids);
    loadReviewRows.mockResolvedValue([
        { id: "row-1", label: "Contract.pdf" },
    ]);
    getUserModelSettings.mockResolvedValue({
        api_keys: {},
        last_selected_chat_model: null,
        last_selected_reasoning_level: null,
        title_model: null,
    });
    resolveEffectiveChatModel.mockResolvedValue({
        ok: true,
        model: "claude-sonnet-5",
    });
    persistLastSelectedChatModel.mockResolvedValue(null);
    persistLastSelectedReasoningLevel.mockResolvedValue(null);
});

describe("listTabularReviewChats", () => {
    it("404s when review access is refused", async () => {
        ensureReviewAccess.mockResolvedValue({ ok: false });
        const { db } = makeFakeDb({
            tables: { tabular_reviews: { data: REVIEW, error: null } },
        });
        const result = await listTabularReviewChats(db, {
            reviewId: "rev-1",
            ...WHO,
        });
        expect(result).toMatchObject({
            ok: false,
            kind: "not_found",
            detail: "Review not found",
        });
    });

    it("returns every member's chats once review access is granted", async () => {
        const { db, calls } = makeFakeDb({
            tables: {
                tabular_reviews: { data: REVIEW, error: null },
                tabular_review_chats: {
                    data: [{ id: "chat-1", user_id: "someone-else" }],
                    error: null,
                },
            },
        });
        const result = await listTabularReviewChats(db, {
            reviewId: "rev-1",
            ...WHO,
        });
        expect(result).toMatchObject({
            ok: true,
            data: [{ id: "chat-1", user_id: "someone-else" }],
        });
        // Scoped by review only — deliberately NOT by requester.
        expect(callTo(calls, "tabular_review_chats")?.filters).toEqual({
            review_id: "rev-1",
        });
    });
});

// Both review-chat writes share one gate: the review in the URL must be
// reachable, the chat must belong to THAT review, and the operation stays
// with the chat's creator (or, once the creator's account is gone, the
// container's owners).
const chatIn = (overrides: Record<string, unknown> = {}) => ({
    tabular_reviews: {
        data: { id: "rev-1", user_id: "user-1", project_id: null },
        error: null,
    },
    tabular_review_chats: {
        data: { id: "chat-1", review_id: "rev-1", user_id: "user-1" },
        error: null,
    },
    ...overrides,
});

describe("deleteTabularReviewChat", () => {
    const remove = (spec = {}) =>
        makeFakeDb(spec) as ReturnType<typeof makeFakeDb>;

    it("scopes the delete to the chat the gate just proved, not the caller", async () => {
        const { db, calls } = remove({ tables: chatIn() });
        const result = await deleteTabularReviewChat(db, {
            reviewId: "rev-1",
            chatId: "chat-1",
            userId: "user-1",
            userEmail: "me@example.com",
        });
        expect(result).toEqual({ ok: true, data: null });
        // No user_id filter: an owner clearing up after a departed colleague
        // must not get a success-shaped 204 that deleted nothing.
        expect(
            calls.find((call) => call.op === "delete"),
        ).toMatchObject({
            table: "tabular_review_chats",
            filters: { id: "chat-1", review_id: "rev-1" },
        });
    });

    it("404s when the chat belongs to a different review", async () => {
        const { db, calls } = remove({
            tables: chatIn({
                tabular_review_chats: {
                    data: { id: "chat-1", review_id: "other", user_id: "user-1" },
                    error: null,
                },
            }),
        });
        const result = await deleteTabularReviewChat(db, {
            reviewId: "rev-1",
            chatId: "chat-1",
            userId: "user-1",
            userEmail: "me@example.com",
        });
        expect(result).toMatchObject({
            ok: false,
            kind: "not_found",
            detail: "Chat not found",
        });
        expect(calls.some((call) => call.op === "delete")).toBe(false);
    });

    it("403s a collaborator who is not the chat's creator", async () => {
        ensureReviewAccess.mockResolvedValue({
            ok: true,
            isCreator: false,
            orgRole: null,
            projectRole: "owner",
        });
        const { db } = remove({
            tables: chatIn({
                tabular_review_chats: {
                    data: { id: "chat-1", review_id: "rev-1", user_id: "other" },
                    error: null,
                },
            }),
        });
        const result = await deleteTabularReviewChat(db, {
            reviewId: "rev-1",
            chatId: "chat-1",
            userId: "user-1",
            userEmail: "me@example.com",
        });
        expect(result).toMatchObject({
            ok: false,
            kind: "forbidden",
            detail: "Only the chat's creator can modify it",
        });
    });

    it("lets an owner act once the chat's creator is gone", async () => {
        // `user_id` is ON DELETE SET NULL, so "only the creator" would
        // otherwise mean nobody — the thread would be stranded.
        ensureReviewAccess.mockResolvedValue({
            ok: true,
            isCreator: false,
            orgRole: "admin",
            projectRole: "owner",
        });
        const { db } = remove({
            tables: chatIn({
                tabular_review_chats: {
                    data: { id: "chat-1", review_id: "rev-1", user_id: null },
                    error: null,
                },
            }),
        });
        const result = await deleteTabularReviewChat(db, {
            reviewId: "rev-1",
            chatId: "chat-1",
            userId: "user-1",
            userEmail: "me@example.com",
        });
        expect(result).toEqual({ ok: true, data: null });
    });
});

describe("updateTabularReviewChat", () => {
    const patch = (body: Record<string, unknown>, spec = {}) =>
        updateTabularReviewChat(makeFakeDb(spec).db, {
            reviewId: "rev-1",
            chatId: "chat-1",
            userId: "user-1",
            userEmail: "me@example.com",
            body,
        });

    it("names the unsupported field it rejected", async () => {
        const result = await patch({ colour: "red" });
        expect(result).toMatchObject({
            ok: false,
            kind: "validation",
            detail: "Unsupported chat field: colour",
        });
    });

    it("rejects an empty patch", async () => {
        const result = await patch({});
        expect(result).toMatchObject({
            ok: false,
            kind: "validation",
            detail: "title, model, or reasoningLevel is required",
        });
    });

    it("rejects a blank title", async () => {
        const result = await patch({ title: "   " });
        expect(result).toMatchObject({
            ok: false,
            kind: "validation",
            detail: "title is required",
        });
    });

    it("404s a chat that does not exist on this review", async () => {
        const result = await patch(
            { title: "New" },
            {
                tables: chatIn({
                    tabular_review_chats: { data: null, error: null },
                }),
            },
        );
        expect(result).toMatchObject({
            ok: false,
            kind: "not_found",
            detail: "Chat not found",
        });
    });

    it("404s an unreachable review before looking at the chat", async () => {
        const result = await patch(
            { title: "New" },
            { tables: chatIn({ tabular_reviews: { data: null, error: null } }) },
        );
        expect(result).toMatchObject({
            ok: false,
            kind: "not_found",
            detail: "Review not found",
        });
    });

    it("truncates a long title and stamps updated_at", async () => {
        const fake = makeFakeDb({
            tables: {
                ...chatIn(),
                tabular_review_chats: [
                    // The gate's binding check…
                    {
                        data: {
                            id: "chat-1",
                            review_id: "rev-1",
                            user_id: "user-1",
                        },
                        error: null,
                    },
                    // …the model read…
                    { data: { id: "chat-1", model: null }, error: null },
                    // …and the update itself.
                    { data: { id: "chat-1", title: "x" }, error: null },
                ],
            },
        });
        const result = await updateTabularReviewChat(fake.db, {
            reviewId: "rev-1",
            chatId: "chat-1",
            userId: "user-1",
            userEmail: "me@example.com",
            body: { title: "t".repeat(500) },
        });
        expect(result.ok).toBe(true);
        const payload = fake.calls.find((c) => c.op === "update")
            ?.payload as Record<string, unknown>;
        expect((payload.title as string).length).toBe(200);
        expect(payload.updated_at).toEqual(expect.any(String));
    });

    it("carries a model-policy rejection through with its status", async () => {
        resolveEffectiveChatModel.mockResolvedValue({
            ok: false,
            status: 422,
            code: "missing_api_key",
            detail: "no key",
        });
        const result = await patch(
            { model: "claude-sonnet-5" },
            {
                tables: chatIn({
                    tabular_review_chats: [
                        {
                            data: {
                                id: "chat-1",
                                review_id: "rev-1",
                                user_id: "user-1",
                            },
                            error: null,
                        },
                        {
                            data: { id: "chat-1", model: null },
                            error: null,
                        },
                    ],
                }),
            },
        );
        expect(result).toMatchObject({
            ok: false,
            kind: "status",
            status: 422,
            body: { code: "missing_api_key", detail: "no key" },
        });
    });
});

describe("listTabularReviewChatMessages", () => {
    it("404s a chat that belongs to a different review", async () => {
        const { db } = makeFakeDb({
            tables: {
                tabular_reviews: { data: REVIEW, error: null },
                tabular_review_chats: {
                    data: { id: "chat-1", review_id: "other-review" },
                    error: null,
                },
            },
        });
        const result = await listTabularReviewChatMessages(db, {
            reviewId: "rev-1",
            chatId: "chat-1",
            ...WHO,
        });
        expect(result).toMatchObject({
            ok: false,
            kind: "not_found",
            detail: "Chat not found",
        });
    });

    it("returns the chat's messages in insertion order", async () => {
        const { db } = makeFakeDb({
            tables: {
                tabular_reviews: { data: REVIEW, error: null },
                tabular_review_chats: {
                    data: { id: "chat-1", review_id: "rev-1" },
                    error: null,
                },
                tabular_review_chat_messages: {
                    data: [{ id: "m1", role: "user" }],
                    error: null,
                },
            },
        });
        const result = await listTabularReviewChatMessages(db, {
            reviewId: "rev-1",
            chatId: "chat-1",
            ...WHO,
        });
        expect(result).toMatchObject({ ok: true, data: [{ id: "m1" }] });
    });
});

describe("prepareTabularChat", () => {
    const base = {
        reviewId: "rev-1",
        ...WHO,
        messages: [{ role: "user" as const, content: "hi" }],
        lastUserContent: "hi",
        chatId: undefined,
        requestedModel: undefined,
        requestedReasoning: undefined,
    };

    it("404s an unreachable review", async () => {
        ensureReviewAccess.mockResolvedValue({ ok: false });
        const { db } = makeFakeDb({
            tables: { tabular_reviews: { data: REVIEW, error: null } },
        });
        const result = await prepareTabularChat(db, base);
        expect(result).toMatchObject({
            ok: false,
            kind: "not_found",
            detail: "Review not found",
        });
    });

    it("returns an internal failure before persisting a chat or input when document access lookup fails", async () => {
        const error = new Error("Document access lookup failed");
        loadReviewRows.mockResolvedValueOnce([
            { id: "row-1", label: "Contract.pdf", source_document_ids: ["doc-1"] },
        ]);
        filterAccessibleDocumentIds.mockRejectedValueOnce(error);
        const fake = makeFakeDb({
            tables: { tabular_reviews: { data: REVIEW, error: null } },
        });
        await expect(prepareTabularChat(fake.db, base)).resolves.toEqual({ ok: false, kind: "error", error });
        expect(fake.calls.some(call => call.op === "insert")).toBe(false);
    });

    it("cache regression: loads a cell only when requested and reuses the slice", async () => {
        const fake = makeFakeDb({
            tables: {
                tabular_reviews: { data: REVIEW, error: null },
                tabular_cells: {
                    data: [
                        {
                            column_index: 0,
                            row_id: "row-1",
                            content: '{"summary":"yes"}',
                        },
                    ],
                    error: null,
                },
                tabular_review_chats: {
                    data: { id: "chat-new", title: null },
                    error: null,
                },
            },
        });
        const result = await prepareTabularChat(fake.db, base);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.data.chatId).toBe("chat-new");
        expect(result.data.nonce).toMatch(/^[0-9a-f]{32}$/);
        expect(JSON.stringify(result.data.apiMessages)).toContain("UNTRUSTED CONTENT POLICY");
        expect((result.data.apiMessages[0] as { content: string }).content).toContain(
            `<untrusted-content nonce="${result.data.nonce}">`,
        );
        expect(result.data.isFirstExchange).toBe(true);
        expect(result.data.model).toBe("claude-sonnet-5");
        expect(callTo(fake.calls, "tabular_cells")).toBeUndefined();
        const store = result.data.tabularStore;
        await store.loadCells!(["row-1"], [0]);
        await store.loadCells!(["row-1"], [0]);
        expect(fake.calls.filter(call => call.table === "tabular_cells")).toHaveLength(1);
        expect(callTo(fake.calls, "tabular_cells")?.filters).toEqual({
            review_id: "rev-1", row_id: ["row-1"], column_index: [0],
        });
        expect(result.data.tabularStore.cells.get("0:row-1")).toMatchObject({
            summary: "yes",
        });
        // The system prompt names the review so the model has its context.
        expect(JSON.stringify(result.data.apiMessages)).toContain(
            "Lease review",
        );
        expect(callTo(fake.calls, "tabular_review_chat_messages")).toMatchObject(
            {
                op: "insert",
                payload: { chat_id: "chat-new", role: "user", content: "hi" },
            },
        );
    });

    it("keeps rows built from documents the caller cannot read out of the model's context", async () => {
        // Review access is not document access: the model answers the
        // caller, so it must not see filenames or extracted text from
        // documents the caller could not open themselves.
        loadReviewRows.mockResolvedValue([
            { id: "row-1", label: "Contract.pdf", source_document_ids: ["d-ok"] },
            {
                id: "row-2",
                label: "Their secret.pdf",
                source_document_ids: ["d-hidden"],
            },
        ]);
        filterAccessibleDocumentIds.mockResolvedValue(["d-ok"]);
        const fake = makeFakeDb({
            tables: {
                tabular_reviews: { data: REVIEW, error: null },
                tabular_cells: {
                    data: [
                        { column_index: 0, row_id: "row-1", content: "visible" },
                        { column_index: 0, row_id: "row-2", content: "secret" },
                    ],
                    error: null,
                },
                tabular_review_chats: {
                    data: { id: "chat-new", title: null },
                    error: null,
                },
            },
        });
        const result = await prepareTabularChat(fake.db, base);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.data.tabularStore.documents).toEqual([
            { id: "row-1", filename: "Contract.pdf" },
        ]);
        await result.data.tabularStore.loadCells!(["row-1"], [0]);
        filterAccessibleDocumentIds.mockResolvedValue([]);
        await expect(result.data.tabularStore.loadCells!(["row-1"], [0])).rejects.toThrow("accessible");
        expect([...result.data.tabularStore.cells.keys()]).toEqual(["0:row-1"]);
        expect(JSON.stringify(result.data.apiMessages)).not.toContain(
            "Their secret",
        );
    });

    it("review regression: reauthorizes the intermediate source behind cached cells", async () => {
        const row = (source: string) => [{ id: "row-1", label: "Contract.pdf", source_document_ids: [source] }];
        loadReviewRows.mockResolvedValue(row("A"));
        filterAccessibleDocumentIds.mockResolvedValue(["A", "B", "C"]);
        const fake = makeFakeDb({ tables: {
            tabular_reviews: { data: REVIEW, error: null },
            tabular_cells: { data: [{ column_index: 0, row_id: "row-1", content: "B secret" }], error: null },
            tabular_review_chats: { data: { id: "chat-new", title: null }, error: null },
        } });
        const result = await prepareTabularChat(fake.db, base);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        loadReviewRows.mockResolvedValue(row("B"));
        await result.data.tabularStore.loadCells!(["row-1"], [0]);
        loadReviewRows.mockResolvedValue(row("C"));
        filterAccessibleDocumentIds.mockResolvedValue(["A", "C"]);
        await expect(result.data.tabularStore.loadCells!(["row-1"], [0])).rejects.toThrow("accessible");
    });

    it("follow-up regression: rejects a source change during the cell fetch before caching", async () => {
        const row = (source: string) => [{ id: "row-1", label: "Contract.pdf", source_document_ids: [source] }];
        loadReviewRows.mockResolvedValueOnce(row("A")).mockResolvedValueOnce(row("A")).mockResolvedValue(row("B"));
        filterAccessibleDocumentIds.mockResolvedValue(["A"]);
        const fake = makeFakeDb({ tables: {
            tabular_reviews: { data: REVIEW, error: null },
            tabular_cells: { data: [{ column_index: 0, row_id: "row-1", content: "B secret" }], error: null },
            tabular_review_chats: { data: { id: "chat-new", title: null }, error: null },
        } });
        const result = await prepareTabularChat(fake.db, base);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        await expect(result.data.tabularStore.loadCells!(["row-1"], [0])).rejects.toThrow("accessible");
        expect(result.data.tabularStore.cells.size).toBe(0);
    });

    it("refuses to adopt a chat id belonging to another review", async () => {
        const fake = makeFakeDb({
            tables: {
                tabular_reviews: { data: REVIEW, error: null },
                tabular_review_chats: [
                    // The lookup of the supplied chat id…
                    {
                        data: {
                            id: "chat-foreign",
                            review_id: "some-other-review",
                            user_id: "user-1",
                        },
                        error: null,
                    },
                    // …then the insert of a fresh one for THIS review.
                    { data: { id: "chat-new", title: null }, error: null },
                ],
            },
        });
        const result = await prepareTabularChat(fake.db, {
            ...base,
            chatId: "chat-foreign",
        });
        expect(result.ok && result.data.chatId).toBe("chat-new");
    });

    it("500s with its own wording when the chat row cannot be created", async () => {
        const { db } = makeFakeDb({
            tables: {
                tabular_reviews: { data: REVIEW, error: null },
                tabular_review_chats: { data: null, error: { m: "boom" } },
            },
        });
        const result = await prepareTabularChat(db, base);
        expect(result).toMatchObject({
            ok: false,
            kind: "status",
            status: 500,
            body: { detail: "Failed to create chat" },
        });
    });
});

describe("titleTabularChat", () => {
    const args = {
        usage: { userId: "user-1", orgId: null },
        chatId: "chat-1",
        titleModel: "claude-haiku-5",
        userContent: "hi",
        reviewTitle: "Lease review",
        projectName: null,
        apiKeys: {},
    };

    it("persists and returns the generated title", async () => {
        generateChatTitle.mockResolvedValue("A good name");
        const fake = makeFakeDb();
        const title = await titleTabularChat(fake.db, args);
        expect(title).toBe("A good name");
        expect(callTo(fake.calls, "tabular_review_chats")).toMatchObject({
            op: "update",
            payload: { title: "A good name" },
            filters: { id: "chat-1" },
        });
    });

    it("leaves the chat untitled when the model declines", async () => {
        generateChatTitle.mockResolvedValue("");
        const fake = makeFakeDb();
        expect(await titleTabularChat(fake.db, args)).toBeNull();
        expect(fake.calls).toEqual([]);
    });
});
