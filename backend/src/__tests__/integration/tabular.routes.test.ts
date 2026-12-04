import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";

// This route suite exceeds the production chat request budget. Rate limits
// have separate tests; avoid turning lifecycle assertions into HTTP 429s.
vi.hoisted(() => { process.env.RATE_LIMIT_CHAT_MAX = "1000"; });

// ---------------------------------------------------------------------------
// Hoisted mock fns reconfigured per-test. Access helpers + model settings are
// mocked so the tests drive review-access decisions, document-access filtering
// and the missing-API-key guard without touching real Supabase / LLM IO. The
// streaming endpoints (chat/generate) are only exercised up to their GUARDS —
// the SSE loop itself is never reached in these tests.
// ---------------------------------------------------------------------------
const {
    ensureReviewAccess,
    checkProjectAccess,
    filterAccessibleDocumentIds,
    getUserModelSettings,
    resolveContentOrgId,
    resolveStandaloneOrgId,
    runLLMStream,
    extractRowColumns,
    beginMemoryConversationTurn,
    releaseMemoryConversationTurn,
    scheduleMemoryConsolidation,
    generateChatTitle,
} = vi.hoisted(() => ({
    ensureReviewAccess: vi.fn(),
    checkProjectAccess: vi.fn(),
    filterAccessibleDocumentIds: vi.fn(),
    getUserModelSettings: vi.fn(),
    resolveContentOrgId: vi.fn(),
    resolveStandaloneOrgId: vi.fn(),
    runLLMStream: vi.fn(),
    // The synchronous generate loop's one slow call. Mocked so the route's
    // run lifecycle (detach, resume, stop) can be driven frame by frame
    // without a model, storage or the extraction pipeline.
    extractRowColumns: vi.fn(),
    beginMemoryConversationTurn: vi.fn().mockResolvedValue({
        activityId: "activity-1",
    }),
    releaseMemoryConversationTurn: vi.fn().mockResolvedValue(undefined),
    scheduleMemoryConsolidation: vi.fn().mockResolvedValue({
        job_id: "job-1",
        generation: 1,
    }),
    // A chat's first exchange is titled by a model call; no title by default.
    generateChatTitle: vi.fn().mockResolvedValue(null),
}));

// ---------------------------------------------------------------------------
// Configurable Supabase stub (mirrors projects.routes.test). Each test seeds
// `supabaseState` in beforeEach; terminal query operations resolve to the
// per-table result, rpc() resolves to a per-call result. Insert payloads are
// recorded so tests can assert on what got persisted.
// ---------------------------------------------------------------------------
type QueryResult = { data: unknown; error: unknown };

// A table entry may be a queue of results: each query consumes the next one,
// and the last repeats (same idiom as user.routes.test). Lets a test drive a
// route that hits the SAME table twice with different outcomes — e.g. DELETE
// /tabular-review/:reviewId, which now reads the row to derive the caller's
// role before deleting it.
let supabaseState: {
    rpc: QueryResult;
    rpcCalls: { fn: string; args: unknown }[];
    operations: string[];
    tables: Record<string, QueryResult | QueryResult[]>;
    inserts: { table: string; payload: unknown }[];
    updates: { table: string; payload: unknown }[];
    assistantInsertGate: Promise<void> | null;
};

function resetSupabaseState() {
    supabaseState = {
        rpc: { data: [], error: null },
        rpcCalls: [],
        operations: [],
        tables: {},
        inserts: [],
        updates: [],
        assistantInsertGate: null,
    };
}
resetSupabaseState();

function resultForTable(table: string): QueryResult {
    const entry = supabaseState.tables[table];
    const resolved = Array.isArray(entry)
        ? entry.length > 1
            ? (entry.shift() as QueryResult)
            : (entry[0] ?? { data: null, error: null })
        : (entry ?? { data: null, error: null });
    if (
        table === "tabular_reviews" &&
        resolved.data &&
        typeof resolved.data === "object" &&
        !Array.isArray(resolved.data) &&
        !("model" in resolved.data)
    ) {
        return {
            ...resolved,
            data: { ...resolved.data, model: "claude-sonnet-5-5" },
        };
    }
    return resolved;
}

function makeQuery(table: string) {
    const q: Record<string, unknown> = {};
    const chain = [
    "select",
    "delete",
    "upsert",
    "eq",
    "neq",
    "in",
    "is",
    "or",
    "not",
    "lt",
    "gt",
    "gte",
    "lte",
    "filter",
    "order",
    "limit",
    "range",
    "contains",
    ];
    for (const m of chain) q[m] = vi.fn(() => q);
    let assistantInsert = false;
    q.insert = vi.fn((payload: unknown) => {
        supabaseState.inserts.push({ table, payload });
        assistantInsert =
            table === "tabular_review_chat_messages" &&
            (payload as { role?: unknown }).role === "assistant";
        return q;
    });
    // Update payloads are recorded alongside inserts: what a route writes on
    // a mutation is exactly as much a part of its contract as what it writes
    // on a create, and a denormalized column can only be checked here.
    q.update = vi.fn((payload: unknown) => {
        supabaseState.updates.push({ table, payload });
        return q;
    });
    q.single = vi.fn(() => Promise.resolve(resultForTable(table)));
    q.maybeSingle = vi.fn(() => Promise.resolve(resultForTable(table)));
  q.then = (
    resolve: (v: unknown) => unknown,
    reject?: (e: unknown) => unknown,
  ) => {
    // A test can hold the assistant answer's insert open to land a Stop
    // while the turn is being saved.
    const gate = assistantInsert ? supabaseState.assistantInsertGate : null;
    return (gate ?? Promise.resolve())
      .then(() => resultForTable(table))
      .then(resolve, reject);
  };
    return q;
}

function mockSupabase() {
    return {
        from: vi.fn((table: string) => {
            supabaseState.operations.push(`from:${table}`);
            return makeQuery(table);
        }),
        rpc: vi.fn((fn: string, args: unknown) => {
            supabaseState.operations.push(`rpc:${fn}`);
            supabaseState.rpcCalls.push({ fn, args });
            return Promise.resolve(supabaseState.rpc);
        }),
        auth: {
            getUser: () =>
                Promise.resolve({ data: { user: { id: "u1" } }, error: null }),
        },
    };
}

vi.mock("../../lib/supabase", () => ({
    createServerSupabase: vi.fn(() => mockSupabase()),
}));

// The auth stub is the one in ../helpers/authMock, shared with the other route
// suites. The Supabase stub below is NOT: this suite needs per-table result
// QUEUES, an update recorder, and the tabular_reviews model default, none of
// which the shared one carries.
vi.mock("../../middleware/auth", async () => {
    const { authMock } = await import("../helpers/authMock.js");
    return authMock();
});

vi.mock("../../modules/chat/engine/index", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../modules/chat/engine/index")>()),
    runLLMStream: (...args: unknown[]) => runLLMStream(...args),
}));

// Only `extractRowColumns` is replaced: `finalizeCell` stays real so the
// "stopped cells go back to pending" write lands in the Supabase stub.
vi.mock("../../modules/tabular/tabular.extractRow", async (importOriginal) => ({
    ...(await importOriginal<
        typeof import("../../modules/tabular/tabular.extractRow")
    >()),
    extractRowColumns: (...args: unknown[]) => extractRowColumns(...args),
}));

vi.mock("../../modules/tabular/tabular.extract", async (importOriginal) => ({
    ...(await importOriginal<
        typeof import("../../modules/tabular/tabular.extract")
    >()),
    generateChatTitle: (...args: unknown[]) => generateChatTitle(...args),
}));

vi.mock("../../lib/memory/schedule", () => ({
    beginMemoryConversationTurn: (...args: unknown[]) =>
        beginMemoryConversationTurn(...args),
    releaseMemoryConversationTurn: (...args: unknown[]) =>
        releaseMemoryConversationTurn(...args),
    scheduleMemoryConsolidation: (...args: unknown[]) =>
        scheduleMemoryConsolidation(...args),
}));

vi.mock("../../lib/access", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../lib/access")>()),
    ensureReviewAccess: (...args: unknown[]) => ensureReviewAccess(...args),
    checkProjectAccess: (...args: unknown[]) => checkProjectAccess(...args),
    filterAccessibleDocumentIds: (...args: unknown[]) =>
        filterAccessibleDocumentIds(...args),
    ensureDocAccess: vi.fn(async () => ({ ok: true, isCreator: true })),
    listAccessibleProjectIds: vi.fn(async () => []),
    getOrgRole: vi.fn(async () => null),
    resolveContentOrgId: (...args: unknown[]) => resolveContentOrgId(...args),
    resolveStandaloneOrgId: (...args: unknown[]) =>
        resolveStandaloneOrgId(...args),
}));
// Which organizations are team ones is the database's to say; here every
// org_id a fixture carries names a team organization.
vi.mock("../../lib/personalOrgs", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../lib/personalOrgs")>()),
    teamOrgIdOf: async (_db: unknown, orgId: string | null | undefined) =>
        orgId ?? null,
}));

vi.mock("../../modules/user/user.settings", () => ({
    getUserModelSettings: (...args: unknown[]) => getUserModelSettings(...args),
    persistLastSelectedChatModel: vi.fn(async () => null),
    persistLastSelectedReasoningLevel: vi.fn(async () => null),
}));

// Version-path enrichment hits the DB in real life; no-op it so route
// responses are driven purely by the table stubs.
vi.mock("../../lib/documentVersions", () => ({
    attachActiveVersionPaths: vi.fn(async () => {}),
    attachLatestVersionNumbers: vi.fn(async () => {}),
}));

import { app } from "../../app";
import {
    MAX_STREAM_RUNS,
    resetStreamRunsForTests,
    startStreamRun,
} from "../../lib/streamRuns";
import { REVIEW_EDIT_FORBIDDEN } from "../../modules/tabular/tabular.service";

const AUTH = ["Authorization", "Bearer test"] as const;

describe("tabular.routes", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        resetSupabaseState();
        // Default: caller is the owner with full access.
        ensureReviewAccess.mockResolvedValue({
            ok: true,
            isCreator: true,
            orgRole: null,
            projectRole: "owner",
        });
        checkProjectAccess.mockResolvedValue({
            ok: true,
            isCreator: true,
            orgRole: null,
            projectRole: "owner",
            project: { id: "p1", user_id: "u1" },
        });
        // Default: personal content — no tenant to inherit.
        resolveContentOrgId.mockResolvedValue({ ok: true, orgId: null });
        resolveStandaloneOrgId.mockResolvedValue({ ok: true, orgId: null });
        // Default: every requested doc is accessible (identity passthrough).
        filterAccessibleDocumentIds.mockImplementation(
            async (ids: string[]) => ids,
        );
        getUserModelSettings.mockResolvedValue({
            title_model: "claude-haiku-4-5",
            tabular_model: "claude-sonnet-5-5",
            last_selected_chat_model: "claude-sonnet-5-5",
            last_selected_reasoning_level: "high",
            legal_research_us: false,
            api_keys: { claude: "sk-test" },
        });
        runLLMStream.mockResolvedValue({
            fullText: "Answer",
            events: [{ type: "content", text: "Answer" }],
            citations: [],
        });
        // Default: nothing outstanding, so a route that reaches the loop
        // finishes immediately. Tests that care drive it themselves.
        extractRowColumns.mockResolvedValue({
            processed: [],
            received: new Set<number>(),
            missing: [],
        });
    });

    // ── GET /tabular-review/creators ──────────────────────────────────────
    describe("GET /tabular-review/creators", () => {
        it("lists each person who created a review in the project once", async () => {
            supabaseState.tables.tabular_reviews = {
                data: [{ user_id: "u2" }, { user_id: "u2" }, { user_id: "u1" }],
                error: null,
            };
            supabaseState.tables.user_profiles = {
                data: [{ user_id: "u2", display_name: "Ada", email: "ada@test.local", profile_photo: "data:image/png;base64,AAAA" }],
                error: null,
            };
            const res = await request(app)
                .get("/tabular-review/creators?project_id=p1")
                .set(...AUTH);
            expect(res.status).toBe(200);
            // Names and photos only: the review list does not expose emails.
            expect(res.body).toEqual([
                { user_id: "u2", display_name: "Ada", email: null, profile_photo: "data:image/png;base64,AAAA" },
                { user_id: "u1", display_name: null, email: null, profile_photo: null },
            ]);
        });

        it("refuses a project the caller cannot open", async () => {
            checkProjectAccess.mockResolvedValue({ ok: false });
            const res = await request(app)
                .get("/tabular-review/creators?project_id=p1")
                .set(...AUTH);
            expect(res.status).toBe(404);
            expect(supabaseState.operations).not.toContain("from:tabular_reviews");
        });

        it("requires a project", async () => {
            const res = await request(app).get("/tabular-review/creators").set(...AUTH);
            expect(res.status).toBe(400);
        });
    });

    // ── GET /tabular-review (overview) ────────────────────────────────────
    describe("GET /tabular-review", () => {
        it("requests all workspace reviews by update time for History", async () => {
            const res = await request(app)
                .get("/tabular-review?workspace=personal&sort_key=updated&sort_direction=desc&limit=31")
                .set(...AUTH);
            expect(res.status).toBe(200);
            expect(supabaseState.rpcCalls).toContainEqual({
                fn: "get_tabular_reviews_overview",
                args: expect.objectContaining({
                    p_workspace: "personal", p_project_id: null, p_scope: "all",
                    p_sort_key: "updated", p_sort_direction: "desc", p_limit: 31,
                }),
            });
        });
        it("returns the overview rows from the RPC", async () => {
            supabaseState.rpc = {
                data: [{ id: "r1", title: "Alpha" }],
                error: null,
            };

      const res = await request(app)
        .get("/tabular-review")
        .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual([{ id: "r1", title: "Alpha" }]);
        });

        it("labels a project's reviews with each creator's name and photo", async () => {
            supabaseState.rpc = {
                data: [{ id: "r1", user_id: "u2" }, { id: "r2", user_id: null }],
                error: null,
            };
            supabaseState.tables.user_profiles = {
                data: [{ user_id: "u2", display_name: " Ada ", profile_photo: "data:image/png;base64,AAAA" }],
                error: null,
            };
            const res = await request(app)
                .get("/tabular-review?project_id=p1")
                .set(...AUTH);
            expect(res.status).toBe(200);
            expect(res.body).toEqual([
                { id: "r1", user_id: "u2", owner_display_name: "Ada", owner_profile_photo: "data:image/png;base64,AAAA" },
                { id: "r2", user_id: null },
            ]);
        });

        it("filters the list and select-all ids by creator", async () => {
            await request(app)
                .get("/tabular-review?project_id=p1&owner_user_id=u2")
                .set(...AUTH);
            await request(app)
                .get("/tabular-review/ids?project_id=p1&owner_user_id=u2")
                .set(...AUTH);
            expect(supabaseState.rpcCalls).toContainEqual({
                fn: "get_tabular_reviews_overview",
                args: expect.objectContaining({ p_project_id: "p1", p_owner_user_id: "u2" }),
            });
            expect(supabaseState.rpcCalls).toContainEqual({
                fn: "get_tabular_review_ids_overview",
                args: expect.objectContaining({ p_project_id: "p1", p_owner_user_id: "u2" }),
            });
        });

        it("omits the creator argument when unfiltered", async () => {
            await request(app).get("/tabular-review?project_id=p1").set(...AUTH);
            expect(supabaseState.rpcCalls[0].args).not.toHaveProperty("p_owner_user_id");
        });

        it("labels the cross-project list's reviews with each creator", async () => {
            supabaseState.rpc = { data: [{ id: "r1", user_id: "u2" }], error: null };
            supabaseState.tables.user_profiles = {
                data: [{ user_id: "u2", display_name: "Ada", profile_photo: null }],
                error: null,
            };
            const res = await request(app)
                .get("/tabular-review")
                .set(...AUTH);
            expect(res.status).toBe(200);
            expect(res.body).toEqual([
                { id: "r1", user_id: "u2", owner_display_name: "Ada", owner_profile_photo: null },
            ]);
        });

        it("returns 500 with detail when the RPC errors", async () => {
            supabaseState.rpc = { data: null, error: { message: "boom" } };

      const res = await request(app)
        .get("/tabular-review")
        .set(...AUTH);

            expect(res.status).toBe(500);
            expect(res.body.detail).toBe("Something went wrong. Please try again.");
        });
    });

    describe("GET /tabular-review/history-status", () => {
        const id = "11111111-1111-4111-8111-111111111111";
        it("uses the authenticated identity and only returns authorized status snapshots", async () => {
            supabaseState.rpc = { data: [{ id, is_running: true, is_complete: false }], error: null };
            const res = await request(app).get(`/tabular-review/history-status?ids=${id}`).set(...AUTH);
            expect(res.status).toBe(200);
            expect(res.body).toEqual([{ id, is_running: true, is_complete: false }]);
            expect(supabaseState.rpcCalls).toContainEqual({
                fn: "get_tabular_review_history_status",
                args: { p_user_id: "u1", p_user_email: "u1@test.local", p_review_ids: [id] },
            });
        });
        it.each(["", "invalid", Array(101).fill(id).join(",")])("rejects invalid or oversized id lists", async (ids) => {
            const res = await request(app).get(`/tabular-review/history-status?ids=${ids}`).set(...AUTH);
            expect(res.status).toBe(400);
            expect(supabaseState.rpcCalls).toEqual([]);
        });
    });

    // ── POST /tabular-review (create) ─────────────────────────────────────
    describe("POST /tabular-review", () => {
        it("rejects creation without an explicit model", async () => {
            const res = await request(app)
                .post("/tabular-review")
                .set(...AUTH)
                .send({ document_ids: [], columns_config: [] });

            expect(res.status).toBe(400);
            expect(res.body.code).toBe("model_required");
            expect(
                supabaseState.inserts.some(
                    (insert) => insert.table === "tabular_reviews",
                ),
            ).toBe(false);
        });

        it("400s an organization the caller does not belong to, and writes nothing", async () => {
            resolveStandaloneOrgId.mockResolvedValue({
                ok: false,
                detail: "You are not a member of that organization.",
            });
            const res = await request(app)
                .post("/tabular-review")
                .set(...AUTH)
                .send({
                    title: "Firm review",
                    document_ids: [],
                    columns_config: [],
                    model: "claude-sonnet-5-5",
                    org_id: "org-1",
                });

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe(
                "You are not a member of that organization.",
            );
            expect(
                supabaseState.inserts.some(
                    (insert) => insert.table === "tabular_reviews",
                ),
            ).toBe(false);
        });

        it("passes the workspace's organization through from the request body", async () => {
            resolveStandaloneOrgId.mockResolvedValue({
                ok: true,
                orgId: "org-1",
            });
            await request(app)
                .post("/tabular-review")
                .set(...AUTH)
                .send({
                    title: "Firm review",
                    document_ids: [],
                    columns_config: [],
                    model: "claude-sonnet-5-5",
                    org_id: "org-1",
                });

            expect(resolveStandaloneOrgId).toHaveBeenCalledWith(
                expect.anything(),
                { userId: "u1", orgId: "org-1" },
            );
            expect(
                supabaseState.inserts.find(
                    (insert) => insert.table === "tabular_reviews",
                )?.payload,
            ).toMatchObject({ org_id: "org-1", project_id: null });
        });

        it("creates a review (201) and only persists accessible documents", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r9", title: "Gamma", document_ids: ["d1"] },
                error: null,
            };
            supabaseState.tables.documents = {
                data: [
                    {
                        id: "d1",
                        filename: "Agreement.pdf",
                        file_type: "pdf",
                        folder_id: null,
                    },
                ],
                error: null,
            };
            supabaseState.tables.tabular_review_rows = {
                data: [
                    {
                        id: "row-1",
                        review_id: "r9",
                        label: "Agreement.pdf",
                        row_type: "document",
                        folder_id: null,
                        document_id: "d1",
                        sort_index: 0,
                    },
                ],
                error: null,
            };
            // d2 is not accessible — it must be filtered out of the insert.
            filterAccessibleDocumentIds.mockResolvedValue(["d1"]);

            const res = await request(app)
                .post("/tabular-review")
                .set(...AUTH)
                .send({
                    title: "Gamma",
                    document_ids: ["d1", "d2"],
                    columns_config: [{ index: 0, name: "Col", prompt: "p" }],
                    model: "claude-sonnet-5-5",
                });

            expect(res.status).toBe(201);
            expect(res.body).toMatchObject({ id: "r9" });

            const reviewInsert = supabaseState.inserts.find(
                (i) => i.table === "tabular_reviews",
            );
            expect(reviewInsert?.payload).toMatchObject({
                document_ids: ["d1"],
                org_id: null,
            });
            // Cells are created for accessible review rows × columns only (1 × 1).
            const cellInsert = supabaseState.inserts.find(
                (i) => i.table === "tabular_cells",
            );
            expect(cellInsert?.payload).toEqual([
                {
                    review_id: "r9",
                    row_id: "row-1",
                    document_id: "d1",
                    column_index: 0,
                    status: "pending",
                },
            ]);
        });

        it("groups project-folder documents into one review row", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r10", title: "Grouped", document_ids: ["d1", "d2", "d3"] },
                error: null,
            };
            supabaseState.tables.documents = {
                data: [
          {
            id: "d1",
            filename: "A.pdf",
            file_type: "pdf",
            project_id: "p1",
            folder_id: "f1",
          },
          {
            id: "d2",
            filename: "B.pdf",
            file_type: "pdf",
            project_id: "p1",
            folder_id: "f1",
          },
          {
            id: "d3",
            filename: "Loose.pdf",
            file_type: "pdf",
            project_id: "p1",
            folder_id: null,
          },
                ],
                error: null,
            };
            supabaseState.tables.project_subfolders = {
                data: [{ id: "f1", name: "Contracts", parent_folder_id: null, project_id: "p1" }],
                error: null,
            };
            supabaseState.tables.tabular_review_rows = {
                data: [
                    {
                        id: "row-folder",
                        review_id: "r10",
                        label: "Contracts",
                        row_type: "folder",
                        folder_id: "f1",
                        library_folder_id: null,
                        document_id: null,
                        sort_index: 0,
                    },
                    {
                        id: "row-document",
                        review_id: "r10",
                        label: "Loose.pdf",
                        row_type: "document",
                        folder_id: null,
                        library_folder_id: null,
                        document_id: "d3",
                        sort_index: 1,
                    },
                ],
                error: null,
            };

            const res = await request(app)
                .post("/tabular-review")
                .set(...AUTH)
                .send({
                    title: "Grouped",
                    project_id: "p1",
                    document_ids: ["d1", "d2", "d3"],
                    document_grouping: "folder",
                    columns_config: [{ index: 0, name: "Col", prompt: "p" }],
                    model: "claude-sonnet-5-5",
                });

            expect(res.status).toBe(201);
      expect(
        supabaseState.inserts.find((i) => i.table === "tabular_reviews")
          ?.payload,
      ).toMatchObject({ document_grouping: "folder" });
      expect(
        supabaseState.inserts.find((i) => i.table === "tabular_review_rows")
          ?.payload,
      ).toEqual([
                    {
                        review_id: "r10",
                        label: "Contracts",
                        row_type: "folder",
                        folder_id: "f1",
                        library_folder_id: null,
                        document_id: null,
                        sort_index: 0,
                    },
                    {
                        review_id: "r10",
                        label: "Loose.pdf",
                        row_type: "document",
                        folder_id: null,
                        library_folder_id: null,
                        document_id: "d3",
                        sort_index: 1,
                    },
                ]);
      expect(
        supabaseState.inserts.find(
          (i) => i.table === "tabular_review_row_sources",
        )?.payload,
      ).toEqual([
                    { row_id: "row-folder", document_id: "d1", sort_index: 0 },
                    { row_id: "row-folder", document_id: "d2", sort_index: 1 },
                    { row_id: "row-document", document_id: "d3", sort_index: 0 },
                ]);
      expect(
        supabaseState.inserts.find((i) => i.table === "tabular_cells")?.payload,
      ).toEqual([
                    {
                        review_id: "r10",
                        row_id: "row-folder",
                        document_id: null,
                        column_index: 0,
                        status: "pending",
                    },
                    {
                        review_id: "r10",
                        row_id: "row-document",
                        document_id: "d3",
                        column_index: 0,
                        status: "pending",
                    },
                ]);
        });

        it("groups library file-folder documents into one review row", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r11", title: "Library grouped" },
                error: null,
            };
            supabaseState.tables.documents = {
                data: [
                    {
                        id: "d1",
                        filename: "A.pdf",
                        file_type: "pdf",
                        project_id: null,
                        folder_id: null,
                        library_folder_id: "lf1",
                    },
                    {
                        id: "d2",
                        filename: "B.pdf",
                        file_type: "pdf",
                        project_id: null,
                        folder_id: null,
                        library_folder_id: "lf1",
                    },
                ],
                error: null,
            };
            supabaseState.tables.library_folders = {
                data: [
                    {
                        id: "lf1",
                        name: "Precedents",
                        parent_folder_id: null,
                    },
                ],
                error: null,
            };
            supabaseState.tables.tabular_review_rows = {
                data: [
                    {
                        id: "row-library-folder",
                        review_id: "r11",
                        label: "Precedents",
                        row_type: "folder",
                        folder_id: null,
                        library_folder_id: "lf1",
                        document_id: null,
                        sort_index: 0,
                    },
                ],
                error: null,
            };

            const res = await request(app)
                .post("/tabular-review")
                .set(...AUTH)
                .send({
                    title: "Library grouped",
                    document_ids: ["d1", "d2"],
                    document_grouping: "folder",
                    columns_config: [{ index: 0, name: "Col", prompt: "p" }],
                    model: "claude-sonnet-5-5",
                });

            expect(res.status).toBe(201);
            expect(
                supabaseState.inserts.find(
                    (insert) => insert.table === "tabular_review_rows",
                )?.payload,
            ).toEqual([
                {
                    review_id: "r11",
                    label: "Precedents",
                    row_type: "folder",
                    folder_id: null,
                    library_folder_id: "lf1",
                    document_id: null,
                    sort_index: 0,
                },
            ]);
            expect(
                supabaseState.inserts.find(
                    (insert) => insert.table === "tabular_review_row_sources",
                )?.payload,
            ).toEqual([
                {
                    row_id: "row-library-folder",
                    document_id: "d1",
                    sort_index: 0,
                },
                {
                    row_id: "row-library-folder",
                    document_id: "d2",
                    sort_index: 1,
                },
            ]);
        });

        it("returns 404 when project access is denied", async () => {
            checkProjectAccess.mockResolvedValue({ ok: false });

            const res = await request(app)
                .post("/tabular-review")
                .set(...AUTH)
                .send({
                    project_id: "p-nope",
                    document_ids: [],
                    columns_config: [],
                    model: "claude-sonnet-5-5",
                });

            expect(res.status).toBe(404);
            expect(res.body.detail).toBe("Project not found");
        });

        it("returns 500 when the review insert errors", async () => {
            supabaseState.tables.tabular_reviews = {
                data: null,
                error: { message: "insert failed" },
            };

            const res = await request(app)
                .post("/tabular-review")
                .set(...AUTH)
                .send({
                    document_ids: [],
                    columns_config: [],
                    model: "claude-sonnet-5-5",
                });

            expect(res.status).toBe(500);
            expect(res.body.detail).toBe("Something went wrong. Please try again.");
        });
    });

    // ── GET /tabular-review/:reviewId (detail) ────────────────────────────
    describe("GET /tabular-review/:reviewId", () => {
        it("returns 404 when the review does not exist", async () => {
            supabaseState.tables.tabular_reviews = { data: null, error: null };

            const res = await request(app)
                .get("/tabular-review/r1")
                .set(...AUTH);

            expect(res.status).toBe(404);
            expect(res.body.detail).toBe("Review not found");
        });

        it("returns 404 when review access is denied", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "other", project_id: null },
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({ ok: false });

            const res = await request(app)
                .get("/tabular-review/r1")
                .set(...AUTH);

            expect(res.status).toBe(404);
            expect(res.body.detail).toBe("Review not found");
        });

        it("returns 200 with review/cells/documents + is_owner", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    document_ids: ["d1"],
                    columns_config: [],
                    active_generation_id: "generation-1",
                    generation_lease_expires_at: "2099-01-01T00:00:00.000Z",
                },
                error: null,
            };
            supabaseState.tables.tabular_review_rows = {
                data: [
                    {
                        id: "row-1",
                        review_id: "r1",
                        label: "Agreement.pdf",
                        row_type: "document",
                        folder_id: null,
                        document_id: "d1",
                        sort_index: 0,
                    },
                ],
                error: null,
            };
            supabaseState.tables.tabular_cells = {
                data: [
                    {
                        id: "c1",
                        row_id: "row-1",
                        document_id: "d1",
                        column_index: 0,
                        content: null,
                        status: "pending",
                    },
                ],
                error: null,
            };
            supabaseState.tables.documents = {
                data: [{ id: "d1", current_version_id: null }],
                error: null,
            };

            const res = await request(app)
                .get("/tabular-review/r1")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body.review).toMatchObject({
                id: "r1",
                is_owner: true,
                is_running: true,
            });
            expect(res.body.cells).toHaveLength(1);
            expect(res.body.documents).toEqual([
                { id: "d1", current_version_id: null },
            ]);
        });

        it("withholds rows and cells built from documents the caller cannot read", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    document_ids: ["d1"],
                    columns_config: [],
                },
                error: null,
            };
            supabaseState.tables.tabular_review_rows = {
                data: [
                    {
                        id: "row-1",
                        review_id: "r1",
                        label: "Agreement.pdf",
                        row_type: "document",
                        folder_id: null,
                        document_id: "d1",
                        sort_index: 0,
                    },
                ],
                error: null,
            };
            supabaseState.tables.tabular_cells = {
                data: [
                    {
                        id: "c1",
                        row_id: "row-1",
                        document_id: "d1",
                        column_index: 0,
                        content: "extracted text",
                        status: "done",
                    },
                ],
                error: null,
            };
            filterAccessibleDocumentIds.mockResolvedValue([]);

            const res = await request(app)
                .get("/tabular-review/r1")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body.rows).toEqual([]);
            expect(res.body.cells).toEqual([]);
            expect(res.body.documents).toEqual([]);
        });
    });

    describe("tabular review access grants", () => {
        it("returns the role-aware grant list to an admin", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    org_id: null,
                },
                error: null,
            };
            supabaseState.tables.tabular_review_access_grants = {
                data: [
                    {
                        id: "rg1",
                        tabular_review_id: "r1",
                        email: "viewer@example.com",
                        role: "viewer",
                    },
                ],
                error: null,
            };

            const res = await request(app)
                .get("/tabular-review/r1/access")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body.grants).toEqual([
                expect.objectContaining({
                    email: "viewer@example.com",
                    role: "viewer",
                }),
            ]);
        });

        it("rejects a grant addressed to the caller", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    org_id: null,
                },
                error: null,
            };

            const res = await request(app)
                .post("/tabular-review/r1/access")
                .set(...AUTH)
                .send({ email: " U1@Test.Local ", role: "editor" });

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe(
                "You cannot share a tabular review with yourself.",
            );
        });
    });

    // ── PATCH /tabular-review/:reviewId ───────────────────────────────────
    describe("PATCH /tabular-review/:reviewId", () => {
        it("returns 400 when project_id is an invalid type", async () => {
            const res = await request(app)
                .patch("/tabular-review/r1")
                .set(...AUTH)
                .send({ project_id: 123 });

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe(
                "project_id must be a non-empty string or null",
            );
        });

        it("rejects the retired shared_with input", async () => {
            const res = await request(app)
                .patch("/tabular-review/r1")
                .set(...AUTH)
                .send({ shared_with: ["U1@Test.Local"] });

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe(
                "shared_with is no longer supported; use the tabular review access endpoints.",
            );
        });

        it("returns 404 when the review does not exist", async () => {
            supabaseState.tables.tabular_reviews = { data: null, error: null };

            const res = await request(app)
                .patch("/tabular-review/r1")
                .set(...AUTH)
                .send({ title: "Renamed" });

            expect(res.status).toBe(404);
            expect(res.body.detail).toBe("Review not found");
        });

        it("returns 403 when a viewer edits columns_config", async () => {
            // Reshaping a review's grid is content work, so members may do it
            // (Will's review: members "use chats and reviews"). Only viewers,
            // who are read-only by definition, are refused.
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "other", project_id: "p1" },
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: false,
                orgRole: null,
                projectRole: "viewer",
            });

            const res = await request(app)
                .patch("/tabular-review/r1")
                .set(...AUTH)
                .send({ columns_config: [{ index: 0, name: "X", prompt: "p" }] });

            expect(res.status).toBe(403);
            expect(res.body.detail).toBe("Only a review editor can change columns");
        });

        // `tabular_reviews.org_id` is a denormalized copy of the project's
        // tenant for lifecycle handling. Access comes from the project, but a
        // stale copy can still cause account cleanup to retain or delete the
        // wrong data.
        const seedMove = (reviewOrgId: string | null) => {
            supabaseState.tables.tabular_reviews = [
                {
                    data: {
                        id: "r1",
                        user_id: "u1",
                        project_id: "p-from",
                        org_id: reviewOrgId,
                    },
                    error: null,
                },
                {
                    data: {
                        id: "r1",
                        user_id: "u1",
                        project_id: "p-to",
                        document_ids: [],
                        columns_config: [],
                    },
                    error: null,
                },
            ];
            checkProjectAccess.mockResolvedValue({
                ok: true,
                isCreator: true,
                orgRole: null,
                projectRole: "owner",
            });
        };
        const movePayload = () =>
            supabaseState.updates.find((u) => u.table === "tabular_reviews")
                ?.payload as Record<string, unknown> | undefined;

        it("400s moving an organization's review into a personal project", async () => {
            // What belongs to an organization stays in it: carried into
            // somebody's personal project, the firm's review would become
            // that person's property.
            seedMove("org-1");
            resolveContentOrgId.mockResolvedValue({ ok: true, orgId: null });

            const res = await request(app)
                .patch("/tabular-review/r1")
                .set(...AUTH)
                .send({ project_id: "p-to" });

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe(
                "This review belongs to an organization and can only be moved to a project in the same organization.",
            );
            expect(movePayload()).toBeUndefined();
        });

        it("refuses the move when the tenant lookup fails, instead of guessing", async () => {
            // ok:false must never collapse into "personal": org_id null is
            // the encoding of personal content, and a mis-stamped review
            // either leaks to an org it left or hides from the org that owns
            // it — and personal content is what account deletion destroys.
            seedMove("org-1");
            resolveContentOrgId.mockResolvedValue({
                ok: false,
                detail: "connection reset",
            });

            const res = await request(app)
                .patch("/tabular-review/r1")
                .set(...AUTH)
                .send({ project_id: "p-to" });

            expect(res.status).toBe(500);
            expect(res.body.detail).not.toContain("connection reset");
            expect(movePayload()).toBeUndefined();
        });

        it("restamps org_id from the destination project", async () => {
            seedMove(null);
            resolveContentOrgId.mockResolvedValue({ ok: true, orgId: "org-2" });

            const res = await request(app)
                .patch("/tabular-review/r1")
                .set(...AUTH)
                .send({ project_id: "p-to" });

            expect(res.status).toBe(200);
            expect(movePayload()).toMatchObject({
                project_id: "p-to",
                org_id: "org-2",
            });
            expect(resolveContentOrgId).toHaveBeenCalledWith(
                expect.anything(),
                { projectId: "p-to" },
            );
        });

        it("leaves org_id alone when the move is not part of the request", async () => {
            // Only a move restamps. A rename must not silently re-derive the
            // tenant, or an unrelated PATCH becomes a permission change.
            seedMove("org-1");

            const res = await request(app)
                .patch("/tabular-review/r1")
                .set(...AUTH)
                .send({ title: "Renamed" });

            expect(res.status).toBe(200);
            expect(movePayload()).not.toHaveProperty("org_id");
        });
    });

    // ── DELETE /tabular-review/:reviewId ──────────────────────────────────
    // Pins the `container.delete` row of the matrix on the review container:
    // owner tier deletes, everything below it is refused. The allow case is
    // the one the old `.eq("user_id", userId)` filter got wrong.
    describe("DELETE /tabular-review/:reviewId", () => {
        const seedReview = (rows: QueryResult[]) => {
            supabaseState.tables.tabular_reviews = rows;
        };
        const ownedRow = {
            data: { id: "r1", user_id: "u1", project_id: "p1" },
            error: null,
        };

        it("returns 204 when the review's own owner deletes it", async () => {
            seedReview([ownedRow, { data: null, error: null }]);
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: true,
                orgRole: null,
                projectRole: "owner",
            });

            const res = await request(app)
                .delete("/tabular-review/r1")
                .set(...AUTH);

            expect(res.status).toBe(204);
        });

        it("returns 204 when the project owner deletes a member's review", async () => {
            // Review row belongs to someone else, but the caller owns the
            // project it lives in — ensureReviewAccess hands back "owner", so
            // container.delete passes and the delete is NOT scoped to the
            // caller's user_id (the old filter made this a silent no-op).
            seedReview([
                {
                    data: { id: "r1", user_id: "member", project_id: "p1" },
                    error: null,
                },
                { data: null, error: null },
            ]);
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: false,
                orgRole: null,
                projectRole: "owner",
            });

            const res = await request(app)
                .delete("/tabular-review/r1")
                .set(...AUTH);

            expect(res.status).toBe(204);
        });

        it.each(["manager", "editor", "viewer"] as const)(
            "returns 403 when a %s tries to delete the review",
            async (projectRole) => {
                seedReview([
                    {
                        data: { id: "r1", user_id: "other", project_id: "p1" },
                        error: null,
                    },
                    { data: null, error: null },
                ]);
                ensureReviewAccess.mockResolvedValue({
                    ok: true,
                    isCreator: false,
                    orgRole: null,
                    projectRole,
                });

                const res = await request(app)
                    .delete("/tabular-review/r1")
                    .set(...AUTH);

                expect(res.status).toBe(403);
                expect(res.body.detail).toBe(
                    "You do not have permission to delete this review",
                );
                // Refused before any destructive statement ran.
                expect(supabaseState.operations).toEqual(["from:tabular_reviews"]);
            },
        );

        it("returns 404 when the review is missing", async () => {
            seedReview([{ data: null, error: null }]);

            const res = await request(app)
                .delete("/tabular-review/r1")
                .set(...AUTH);

            expect(res.status).toBe(404);
            expect(res.body.detail).toBe("Review not found");
        });

        it("returns 404 when the caller has no access at all", async () => {
            seedReview([ownedRow, { data: null, error: null }]);
            ensureReviewAccess.mockResolvedValue({ ok: false });

            const res = await request(app)
                .delete("/tabular-review/r1")
                .set(...AUTH);

            expect(res.status).toBe(404);
            expect(res.body.detail).toBe("Review not found");
        });

        it("returns 500 when the delete errors", async () => {
            seedReview([
                ownedRow,
                { data: null, error: { message: "delete failed" } },
            ]);
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: true,
                orgRole: null,
                projectRole: "owner",
            });

            const res = await request(app)
                .delete("/tabular-review/r1")
                .set(...AUTH);

            expect(res.status).toBe(500);
            expect(res.body.detail).toBe("Something went wrong. Please try again.");
        });
    });

    // ── POST /tabular-review/:reviewId/clear-cells ────────────────────────
    describe("POST /tabular-review/:reviewId/clear-cells", () => {
        it("returns 400 when row_ids is missing", async () => {
            const res = await request(app)
                .post("/tabular-review/r1/clear-cells")
                .set(...AUTH)
                .send({});

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe("row_ids is required");
        });

        it("returns 404 when review access is denied", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "other", project_id: null },
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({ ok: false });

            const res = await request(app)
                .post("/tabular-review/r1/clear-cells")
                .set(...AUTH)
                .send({ row_ids: ["row-1"] });

            expect(res.status).toBe(404);
            expect(res.body.detail).toBe("Review not found");
        });

        it("returns 403 for a viewer — clearing cells is member+", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "other", project_id: "p1" },
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: false,
                orgRole: null,
                projectRole: "viewer",
            });

            const res = await request(app)
                .post("/tabular-review/r1/clear-cells")
                .set(...AUTH)
                .send({ row_ids: ["row-1"] });

            expect(res.status).toBe(403);
            expect(res.body.detail).toBe("Only a review editor can clear cells");
        });

        it("rejects clearing cells while generation holds the review lease", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    active_generation_id: "00000000-0000-4000-8000-000000000001",
                    generation_lease_expires_at: "2099-01-01T00:00:00.000Z",
                },
                error: null,
            };

            const res = await request(app)
                .post("/tabular-review/r1/clear-cells")
                .set(...AUTH)
                .send({ row_ids: ["row-1"] });

            expect(res.status).toBe(409);
            expect(res.body).toEqual({
                code: "review_running",
                detail: "This tabular review is currently running.",
            });
            expect(supabaseState.operations).not.toContain("from:tabular_cells");
        });

        it("atomically rejects clearing when a run starts after the review read", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    updated_at: "2026-08-22T10:00:00.000Z",
                },
                error: null,
            };
            supabaseState.rpc = { data: "running", error: null };

            const res = await request(app)
                .post("/tabular-review/r1/clear-cells")
                .set(...AUTH)
                .send({ row_ids: ["row-1"] });

            expect(res.status).toBe(409);
            expect(res.body.code).toBe("review_running");
            expect(supabaseState.rpcCalls[0]?.fn).toBe(
                "begin_tabular_review_generation",
            );
            expect(supabaseState.operations).not.toContain("from:tabular_cells");
        });

        it("returns 204 on success", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    updated_at: "2026-08-22T10:00:00.000Z",
                },
                error: null,
            };
            supabaseState.rpc = { data: "started", error: null };

            const res = await request(app)
                .post("/tabular-review/r1/clear-cells")
                .set(...AUTH)
                .send({ row_ids: ["row-1"] });

            expect(res.status).toBe(204);
            expect(supabaseState.rpcCalls.map(({ fn }) => fn)).toEqual([
                "begin_tabular_review_generation",
                "finish_tabular_review_generation",
            ]);
        });
    });

    // ── POST /tabular-review/:reviewId/regenerate-cell ────────────────────
    describe("POST /tabular-review/:reviewId/regenerate-cell", () => {
        it("returns 400 when row_id / column_index are missing", async () => {
            const res = await request(app)
                .post("/tabular-review/r1/regenerate-cell")
                .set(...AUTH)
                .send({});

            expect(res.status).toBe(400);
      expect(res.body.detail).toBe("row_id and column_index are required");
        });

        it("returns 404 when review access is denied", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "other", project_id: null },
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({ ok: false });

            const res = await request(app)
                .post("/tabular-review/r1/regenerate-cell")
                .set(...AUTH)
                .send({ row_id: "row-1", column_index: 0 });

            expect(res.status).toBe(404);
            expect(res.body.detail).toBe("Review not found");
        });

        it("rejects cell regeneration while generation holds the review lease", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    active_generation_id: "00000000-0000-4000-8000-000000000001",
                    generation_lease_expires_at: "2099-01-01T00:00:00.000Z",
                    columns_config: [{ index: 0, name: "Col", prompt: "p" }],
                },
                error: null,
            };

            const res = await request(app)
                .post("/tabular-review/r1/regenerate-cell")
                .set(...AUTH)
                .send({ row_id: "row-1", column_index: 0 });

            expect(res.status).toBe(409);
            expect(res.body).toEqual({
                code: "review_running",
                detail: "This tabular review is currently running.",
            });
            expect(supabaseState.operations).not.toContain(
                "from:tabular_review_rows",
            );
        });

        it("atomically rejects regeneration when a run starts after the review read", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    updated_at: "2026-08-22T10:00:00.000Z",
                    columns_config: [{ index: 0, name: "Col", prompt: "p" }],
                },
                error: null,
            };
            supabaseState.tables.tabular_review_rows = {
                data: [
                    {
                        id: "row-1",
                        review_id: "r1",
                        label: "Document",
                        row_type: "document",
                        document_id: "d1",
                        sort_index: 0,
                    },
                ],
                error: null,
            };
            supabaseState.tables.tabular_review_row_sources = {
                data: [{ row_id: "row-1", document_id: "d1" }],
                error: null,
            };
            supabaseState.rpc = { data: "running", error: null };

            const res = await request(app)
                .post("/tabular-review/r1/regenerate-cell")
                .set(...AUTH)
                .send({ row_id: "row-1", column_index: 0 });

            expect(res.status).toBe(409);
            expect(res.body.code).toBe("review_running");
            expect(supabaseState.rpcCalls[0]?.fn).toBe(
                "begin_tabular_review_generation",
            );
            expect(supabaseState.operations).not.toContain("from:tabular_cells");
        });

        it("returns 400 when the column is not configured", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    columns_config: [{ index: 5, name: "Other", prompt: "p" }],
                },
                error: null,
            };

            const res = await request(app)
                .post("/tabular-review/r1/regenerate-cell")
                .set(...AUTH)
                .send({ row_id: "row-1", column_index: 0 });

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe("Column not found");
        });

        it("returns 404 when a row source document is not accessible", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    columns_config: [{ index: 0, name: "Col", prompt: "p" }],
                },
                error: null,
            };
            supabaseState.tables.tabular_review_rows = {
                data: [
                    {
                        id: "row-forbidden",
                        review_id: "r1",
                        label: "Forbidden",
                        row_type: "document",
                        document_id: "d-forbidden",
                        sort_index: 0,
                    },
                ],
                error: null,
            };
            supabaseState.tables.tabular_review_row_sources = {
                data: [
                    {
                        row_id: "row-forbidden",
                        document_id: "d-forbidden",
                    },
                ],
                error: null,
            };
            filterAccessibleDocumentIds.mockResolvedValue([]);

            const res = await request(app)
                .post("/tabular-review/r1/regenerate-cell")
                .set(...AUTH)
                .send({ row_id: "row-forbidden", column_index: 0 });

            expect(res.status).toBe(404);
            expect(res.body.detail).toBe("Review row not found");
        });

        it("returns 422 with missing_api_key when the model key is absent", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    columns_config: [{ index: 0, name: "Col", prompt: "p" }],
                },
                error: null,
            };
            supabaseState.tables.tabular_review_rows = {
                data: [
                    {
                        id: "row-1",
                        review_id: "r1",
                        label: "Document",
                        row_type: "document",
                        document_id: "d1",
                        sort_index: 0,
                    },
                ],
                error: null,
            };
            supabaseState.tables.tabular_review_row_sources = {
                data: [{ row_id: "row-1", document_id: "d1" }],
                error: null,
            };
            getUserModelSettings.mockResolvedValue({
                title_model: "claude-haiku-4-5",
                tabular_model: "claude-sonnet-5-5",
                legal_research_us: false,
                api_keys: {},
            });

            const res = await request(app)
                .post("/tabular-review/r1/regenerate-cell")
                .set(...AUTH)
                .send({ row_id: "row-1", column_index: 0 });

            expect(res.status).toBe(422);
            expect(res.body.code).toBe("missing_api_key");
            expect(res.body.provider).toBe("claude");
        });
    });

    // ── POST /tabular-review/:reviewId/generate (streaming GUARDS only) ───
    describe("POST /tabular-review/:reviewId/generate", () => {
        it("returns 404 when the review does not exist", async () => {
            supabaseState.tables.tabular_reviews = { data: null, error: null };

            const res = await request(app)
                .post("/tabular-review/r1/generate")
                .set(...AUTH);

            expect(res.status).toBe(404);
            expect(res.body.detail).toBe("Review not found");
        });

        it("returns 404 when review access is denied", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "other", project_id: null },
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({ ok: false });

            const res = await request(app)
                .post("/tabular-review/r1/generate")
                .set(...AUTH);

            expect(res.status).toBe(404);
            expect(res.body.detail).toBe("Review not found");
        });

        // ── the write gate ────────────────────────────────────────────────
        // GENERATION IS A WRITE: it claims the review's generation lease,
        // spends the caller's model credit, persists a cell per column per
        // row and stamps an audit event in the caller's name. `access.ok`
        // alone let a review VIEWER do all of that.
        it("refuses a viewer with 403, not 404, and starts nothing", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "other",
                    project_id: "p1",
                    columns_config: [{ index: 0, name: "Col", prompt: "p" }],
                },
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: false,
                orgRole: "member",
                projectRole: "viewer",
            });

            const res = await request(app)
                .post("/tabular-review/r1/generate")
                .set(...AUTH)
                .send({ expected_updated_at: new Date().toISOString() });

            // 403 with a reason, because the viewer CAN see this review —
            // telling them it does not exist is a lie the UI then repeats.
            expect(res.status).toBe(403);
            expect(res.body.detail).toBe(REVIEW_EDIT_FORBIDDEN);
            // And no side effects: no generation lease, no cells, no audit.
            expect(supabaseState.rpcCalls).toEqual([]);
            expect(supabaseState.inserts).toEqual([]);
            expect(supabaseState.updates).toEqual([]);
        });

        it("lets an editor past the gate", async () => {
            // Empty columns_config, so the next guard in prepareTabularGenerate
            // answers — which is how the test proves the WRITE gate was
            // passed without entering the streaming loop.
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "other",
                    project_id: "p1",
                    columns_config: [],
                },
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: false,
                orgRole: "member",
                projectRole: "editor",
            });

            const res = await request(app)
                .post("/tabular-review/r1/generate")
                .set(...AUTH);

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe("No columns configured");
        });

        it("still answers 404 to a caller with no verdict at all", async () => {
            // The split must keep the 404 for a non-member: 403 would confirm
            // the review exists to somebody who cannot see it.
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "other",
                    project_id: "p1",
                    columns_config: [{ index: 0, name: "Col", prompt: "p" }],
                },
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({ ok: false });

            const res = await request(app)
                .post("/tabular-review/r1/generate")
                .set(...AUTH);

            expect(res.status).toBe(404);
            expect(res.body.detail).toBe("Review not found");
        });

        it("refuses a viewer on the reconnect stream as well", async () => {
            // The reconnect stream resumes a run this caller was entitled to
            // START, and a viewer never was. Leaving it open would have made
            // the POST gate cosmetic: the same generation channel, one URL
            // away.
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "other",
                    project_id: "p1",
                    columns_config: [{ index: 0, name: "Col", prompt: "p" }],
                },
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: false,
                orgRole: "member",
                projectRole: "viewer",
            });

            const res = await request(app)
                .get("/tabular-review/r1/generate/stream")
                .set(...AUTH);

            expect(res.status).toBe(403);
            expect(res.body.detail).toBe(REVIEW_EDIT_FORBIDDEN);
            expect(supabaseState.rpcCalls).toEqual([]);
        });

        it("blocks a run when the review has no selected model", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    columns_config: [{ index: 0, name: "Col", prompt: "p" }],
                    model: null,
                },
                error: null,
            };

            const res = await request(app)
                .post("/tabular-review/r1/generate")
                .set(...AUTH)
                .send({ expected_updated_at: new Date().toISOString() });

            expect(res.status).toBe(409);
            expect(res.body.code).toBe("model_required");
            expect(supabaseState.rpcCalls).toHaveLength(0);
        });

        it("returns 400 when no columns are configured", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    columns_config: [],
                },
                error: null,
            };

            const res = await request(app)
                .post("/tabular-review/r1/generate")
                .set(...AUTH);

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe("No columns configured");
        });

        it("returns 422 missing_api_key before streaming when the key is absent", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    columns_config: [{ index: 0, name: "Col", prompt: "p" }],
                },
                error: null,
            };
            supabaseState.tables.tabular_cells = { data: [], error: null };
            getUserModelSettings.mockResolvedValue({
                title_model: "claude-haiku-4-5",
                tabular_model: "claude-sonnet-5-5",
                legal_research_us: false,
                api_keys: {},
            });

            const res = await request(app)
                .post("/tabular-review/r1/generate")
                .set(...AUTH);

            expect(res.status).toBe(422);
            expect(res.body.code).toBe("missing_api_key");
        });

        it("requires the version currently loaded by the client", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    updated_at: "2026-08-22T10:00:00.000Z",
                    columns_config: [{ index: 0, name: "Col", prompt: "p" }],
                },
                error: null,
            };
            supabaseState.tables.tabular_cells = { data: [], error: null };

            const res = await request(app)
                .post("/tabular-review/r1/generate")
                .set(...AUTH)
                .send({});

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe(
                "expected_updated_at must be a valid timestamp",
            );
        });

        it("claims the lease before loading rows and cells", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    updated_at: "2026-08-22T10:00:00.000Z",
                    columns_config: [{ index: 0, name: "Col", prompt: "p" }],
                },
                error: null,
            };
            supabaseState.tables.tabular_review_rows = {
                data: [],
                error: null,
            };
            supabaseState.tables.tabular_cells = {
                data: null,
                error: { message: "cell snapshot failed" },
            };
            supabaseState.rpc = { data: "started", error: null };

            const res = await request(app)
                .post("/tabular-review/r1/generate")
                .set(...AUTH)
                .send({
                    expected_updated_at: "2026-08-22T10:00:00.000Z",
                });

            expect(res.status).toBe(500);
            expect(res.body.detail).toBe(
                "Something went wrong. Please try again.",
            );
            const beginIndex = supabaseState.operations.indexOf(
                "rpc:begin_tabular_review_generation",
            );
            const rowsIndex = supabaseState.operations.indexOf(
                "from:tabular_review_rows",
            );
            const cellsIndex = supabaseState.operations.indexOf(
                "from:tabular_cells",
            );
            expect(beginIndex).toBeGreaterThanOrEqual(0);
            expect(rowsIndex).toBeGreaterThan(beginIndex);
            expect(cellsIndex).toBeGreaterThan(rowsIndex);
            expect(supabaseState.rpcCalls.at(-1)?.fn).toBe(
                "finish_tabular_review_generation",
            );
        });

        it.each([
            [
                "running",
                "review_running",
                "This tabular review is already running elsewhere.",
            ],
            [
                "stale",
                "review_stale",
                "A newer version of this tabular review is available.",
            ],
        ])(
            "returns a distinct conflict when the atomic start result is %s",
            async (startResult, code, detail) => {
                supabaseState.tables.tabular_reviews = {
                    data: {
                        id: "r1",
                        user_id: "u1",
                        project_id: null,
                        updated_at: "2026-08-22T10:00:00.000Z",
                        columns_config: [
                            { index: 0, name: "Col", prompt: "p" },
                        ],
                    },
                    error: null,
                };
                supabaseState.tables.tabular_cells = {
                    data: [],
                    error: null,
                };
                supabaseState.rpc = { data: startResult, error: null };

                const res = await request(app)
                    .post("/tabular-review/r1/generate")
                    .set(...AUTH)
                    .send({
                        expected_updated_at: "2026-08-22T10:00:00.000Z",
                    });

                expect(res.status).toBe(409);
                expect(res.body).toEqual({ code, detail });
                expect(supabaseState.rpcCalls[0]).toMatchObject({
                    fn: "begin_tabular_review_generation",
                    args: {
                        target_review_id: "r1",
                        expected_updated_at: "2026-08-22T10:00:00.000Z",
                    },
                });
            },
        );
    });

    // ── server-owned generation: detach, resume, stop ─────────────────────
    //
    // Mirrors chat.routes.test's "server-owned turns" block. The synchronous
    // generation is a run registered in lib/streamRuns: it survives the
    // requesting socket closing, any response can attach to it and replay
    // from a sequence number, and only the Stop endpoint aborts it.
    describe("server-owned tabular generation", () => {
        const records = (text: string) =>
            text.split("\n\n").filter((record) => record.includes("data: "));

        /** A review with one row and one column, ready to generate. */
        function seedRunnableReview() {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    updated_at: "2026-09-22T10:00:00.000Z",
                    columns_config: [{ index: 0, name: "Col", prompt: "p" }],
                },
                error: null,
            };
            supabaseState.tables.tabular_review_rows = {
                data: [
                    {
                        id: "row-1",
                        review_id: "r1",
                        label: "Contract.pdf",
                        row_type: "document",
                        folder_id: null,
                        library_folder_id: null,
                        document_id: "d1",
                        sort_index: 0,
                    },
                ],
                error: null,
            };
            supabaseState.tables.tabular_cells = { data: [], error: null };
            supabaseState.rpc = { data: "started", error: null };
        }

        const startGeneration = () =>
            request(app)
                .post("/tabular-review/r1/generate")
                .set(...AUTH)
                .send({ expected_updated_at: "2026-09-22T10:00:00.000Z" });

        type ExtractArgs = {
            row: { id: string };
            columns: { index: number }[];
            abortSignal: AbortSignal;
            sink: {
                generating: (rowId: string, columnIndex: number) => void;
                done: (
                    rowId: string,
                    columnIndex: number,
                    result: unknown,
                ) => void;
            };
        };

        /**
         * An extraction the test releases by hand — the stand-in for a slow
         * model call. A stop resolves it too, so the route reaches its
         * "missing columns go back to pending" path exactly as in production.
         */
        function heldExtraction() {
            const held = {
                release: () => {},
                started: new Promise<ExtractArgs>((resolve) => {
                    extractRowColumns.mockImplementation(async (raw: unknown) => {
                        const args = raw as ExtractArgs;
                        await args.sink.generating(args.row.id, 0);
                        resolve(args);
                        await new Promise<void>((done) => {
                            held.release = done;
                            args.abortSignal.addEventListener(
                                "abort",
                                () => done(),
                                { once: true },
                            );
                        });
                        if (args.abortSignal.aborted)
                            return {
                                processed: args.columns,
                                received: new Set<number>(),
                                missing: [0],
                            };
                        await args.sink.done(args.row.id, 0, { value: "Yes" });
                        return {
                            processed: args.columns,
                            received: new Set([0]),
                            missing: [],
                        };
                    });
                }),
            };
            return held;
        }

        const rpcNames = () => supabaseState.rpcCalls.map((call) => call.fn);

        beforeEach(() => {
            resetStreamRunsForTests();
            seedRunnableReview();
        });
        afterEach(() => {
            resetStreamRunsForTests();
        });

        it("returns a safe internal error and releases the claimed lease when document access lookup fails", async () => {
            filterAccessibleDocumentIds.mockRejectedValueOnce(new Error("Document access lookup failed: private database detail"));

            const res = await startGeneration();

            expect(res.status).toBe(500);
            expect(res.body).toMatchObject({
                code: "internal_error", detail: "Something went wrong. Please try again.",
            });
            expect(res.text).not.toContain("private database detail");
            expect(rpcNames()).toEqual([
                "begin_tabular_review_generation", "finish_tabular_review_generation",
            ]);
            expect(extractRowColumns).not.toHaveBeenCalled();
        });

        it("owns a terminal generation failure once in the final envelope and the error frame", async () => {
            const Sentry = await import("@sentry/node");
            const { resetSentryForTests, scrubEvent } = await import("../../lib/observability/sentry.js");
            const { privacyBoundaryIntegration } = await import("../../lib/observability/sentryPrivacy.js");
            const sent: import("@sentry/node").Event[] = [];
            resetSentryForTests("official", { initialized: true });
            Sentry.init({
                dsn: "https://test@sentry.invalid/1", defaultIntegrations: false,
                integrations: [Sentry.linkedErrorsIntegration(), privacyBoundaryIntegration(), Sentry.captureConsoleIntegration({ levels: ["error"] })],
                beforeSend: scrubEvent,
                transport: () => ({ send: async envelope => {
                    for (const [header, payload] of envelope[1]) if (header.type === "event") sent.push(payload as import("@sentry/node").Event);
                    return { statusCode: 200 };
                }, flush: async () => true }),
            });
            try {
                const original = new TypeError("PRIVATE_SOURCE_DOCUMENT");
                original.stack = "TypeError: PRIVATE_SOURCE_DOCUMENT\n    at extractRow (backend/src/modules/tabular/tabular.extractRow.ts:42:7)";
                extractRowColumns.mockRejectedValueOnce(original);
                const res = await startGeneration();
                expect(res.status).toBe(200);
                expect(res.text).toContain('"reporting_owner":"backend"');
                expect(res.text).toContain("data: [DONE]");
                expect(res.text).not.toContain("PRIVATE_SOURCE_DOCUMENT");
                await Sentry.flush(2000);
                expect(sent).toHaveLength(1);
                expect(sent[0]?.tags).toMatchObject({ operation: "tabular.generate", stage: "generation-stream" });
                expect(sent[0]?.exception?.values?.some(value => value.stacktrace?.frames?.some(frame => frame.lineno === 42))).toBe(true);
                expect(JSON.stringify(sent)).not.toContain("PRIVATE_SOURCE_DOCUMENT");
            } finally {
                await Sentry.close();
                resetSentryForTests();
            }
        });

        it("tells the grid a rejected key is the key, using the provider layer's real error", async () => {
            const { APICallError } = await import("ai");
            const { toProviderStreamError } = await import("../../lib/llm/providerErrors.js");
            const rejected = toProviderStreamError(
                new APICallError({
                    message: "PRIVATE provider text: invalid x-api-key",
                    url: "https://api.example.test/v1/messages",
                    requestBodyValues: {},
                    statusCode: 401,
                }),
                { label: "Anthropic", modelId: "claude-sonnet-5-5", keySource: "user" },
            );
            extractRowColumns.mockImplementationOnce(async (raw: unknown) => {
                const args = raw as ExtractArgs;
                return { processed: args.columns, received: new Set<number>(), missing: [0], error: rejected };
            });

            const res = await startGeneration();

            expect(res.status).toBe(200);
            const errorRecord = records(res.text).find((record) => record.includes('"type":"error"'));
            expect(errorRecord).toBeDefined();
            expect(JSON.parse(errorRecord!.slice(errorRecord!.indexOf("data: ") + 6))).toMatchObject({
                type: "error",
                message: rejected.message,
                safe_to_display: true,
                code: "invalid_api_key",
            });
            expect(res.text).not.toContain("PRIVATE provider text");
        });

        it("keeps extracting after the requesting socket closes, and a reload attaches from where it left off", async () => {
            const held = heldExtraction();
            const first = startGeneration();
            const firstSettled = first.then(
                () => "ended",
                () => "aborted",
            );
            const args = await held.started;

            // The refresh: the caller's socket goes away mid-run.
            first.abort();
            expect(await firstSettled).toBe("aborted");
            await new Promise((resolve) => setTimeout(resolve, 20));
            // The generation is the server's, not the socket's.
            expect(args.abortSignal.aborted).toBe(false);
            // And the lease is still held — releasing it here would let a
            // second tab start a competing run over the same cells.
            expect(rpcNames()).not.toContain(
                "finish_tabular_review_generation",
            );

            // What a reloaded page sees: the review plus the live run.
            const loaded = await request(app)
                .get("/tabular-review/r1")
                .set(...AUTH);
            expect(loaded.status).toBe(200);
            expect(loaded.body.active_generation).toMatchObject({
                id: expect.any(String),
            });
            expect(loaded.body.active_generation.seq).toBeGreaterThanOrEqual(1);
            expect(loaded.body.review.is_running).toBe(false);

            // Attaching replays what the closed socket had already seen, then
            // tails the live frames to the end.
            const tail = request(app)
                .get("/tabular-review/r1/generate/stream?from=1")
                .set(...AUTH);
            setTimeout(() => held.release(), 30);
            const resumed = await tail;
            expect(resumed.status).toBe(200);
            expect(resumed.headers["content-type"]).toContain(
                "text/event-stream",
            );
            const lines = records(resumed.text);
            expect(lines[0]).toBe(
                'id: 1\ndata: {"type":"cell_update","row_id":"row-1","column_index":0,"content":null,"status":"generating"}',
            );
            const done = lines.findIndex((line) => line.includes('"done"'));
            expect(done).toBeGreaterThan(0);
            expect(lines[done]).toMatch(/^id: \d+\ndata: /);
            expect(resumed.text).toContain("data: [DONE]");
            expect(resumed.text).not.toContain('"type":"cancelled"');

            // The run ended on its own: lease released, nothing left active.
            expect(rpcNames()).toContain("finish_tabular_review_generation");
            const after = await request(app)
                .get("/tabular-review/r1")
                .set(...AUTH);
            expect(after.body.active_generation).toBeNull();
        });

        it("replays only from the requested sequence number", async () => {
            const held = heldExtraction();
            const first = startGeneration();
            const firstDone = first.then((res) => res);
            await held.started;

            const tail = request(app)
                .get("/tabular-review/r1/generate/stream?from=2")
                .set(...AUTH);
            setTimeout(() => held.release(), 30);
            const resumed = await tail;
            // Frame 1 was the "generating" spinner the client already has.
            expect(resumed.text).not.toContain('"status":"generating"');
            expect(resumed.text).toContain('"status":"done"');
            await firstDone;
        });

        // Review access is not document access: GET /tabular-review/:id
        // hides a row whose source document the caller cannot open. A
        // run's frames are the starter's, so a co-editor attaching to it
        // must get the same narrowing, or the replay hands them text
        // extracted from a document they cannot open.
        describe("replay narrowed to the attaching viewer's documents", () => {
            /** row-1 reads d1, row-2 reads d2; both extract until released. */
            function startTwoRowRun() {
                supabaseState.tables.tabular_review_rows = {
                    data: ["d1", "d2"].map((documentId, index) => ({
                        id: `row-${index + 1}`,
                        review_id: "r1",
                        label: `${documentId}.pdf`,
                        row_type: "document",
                        folder_id: null,
                        library_folder_id: null,
                        document_id: documentId,
                        sort_index: index,
                    })),
                    error: null,
                };
                let release = () => {};
                const gate = new Promise<void>((done) => {
                    release = done;
                });
                let generating = 0;
                let bothGenerating = () => {};
                const started = new Promise<void>((done) => {
                    bothGenerating = done;
                });
                extractRowColumns.mockImplementation(async (raw: unknown) => {
                    const args = raw as ExtractArgs;
                    await args.sink.generating(args.row.id, 0);
                    if (++generating === 2) bothGenerating();
                    await gate;
                    await args.sink.done(args.row.id, 0, {
                        value: `extracted from ${args.row.id}`,
                    });
                    return {
                        processed: args.columns,
                        received: new Set([0]),
                        missing: [],
                    };
                });
                const run = startGeneration().then((res) => res);
                return { run, started, release };
            }

            const attach = () =>
                request(app)
                    .get("/tabular-review/r1/generate/stream?from=1")
                    .set(...AUTH);

            it("drops frames for rows whose documents the viewer cannot open", async () => {
                const { run, started, release } = startTwoRowRun();
                await started;

                // From here on the caller is a co-editor who can open d1
                // but not d2: the same inputs under which the review read
                // returns row-1 only.
                ensureReviewAccess.mockResolvedValue({
                    ok: true,
                    isCreator: false,
                    orgRole: null,
                    projectRole: "editor",
                });
                filterAccessibleDocumentIds.mockImplementation(
                    async (ids: string[]) => ids.filter((id) => id !== "d2"),
                );
                const read = await request(app)
                    .get("/tabular-review/r1")
                    .set(...AUTH);
                expect(read.body.rows.map((row: { id: string }) => row.id)).toEqual(["row-1"]);

                const tail = attach();
                setTimeout(release, 30);
                const viewer = records((await tail).text);
                const starter = records((await run).text);

                expect(viewer.join("\n")).not.toContain("row-2");
                // Everything else arrives, in the run's order, with the
                // run's own sequence numbers.
                expect(viewer).toEqual(
                    starter.filter((record) => !record.includes("row-2")),
                );
                expect(viewer.join("\n")).toContain("extracted from row-1");
                expect(viewer.at(-1)).toMatch(/data: \[DONE\]$/);
            });

            it("still replays every frame, in order, to a viewer who can open every document", async () => {
                const { run, started, release } = startTwoRowRun();
                await started;

                const tail = attach();
                setTimeout(release, 30);
                const viewer = records((await tail).text);
                const starter = records((await run).text);

                expect(viewer).toEqual(starter);
                expect(viewer.join("\n")).toContain("extracted from row-1");
                expect(viewer.join("\n")).toContain("extracted from row-2");
            });
        });

        it("stops a run through the endpoint: readers see cancelled then [DONE], cells go back to pending", async () => {
            const held = heldExtraction();
            const first = startGeneration();
            const firstDone = first.then((res) => res);
            const args = await held.started;

            const stopped = await request(app)
                .post("/tabular-review/r1/generate/stop")
                .set(...AUTH);
            expect(stopped.status).toBe(200);
            expect(stopped.body).toEqual({ stopped: true, finished: false });
            expect(args.abortSignal.aborted).toBe(true);

            const text = (await firstDone).text;
            expect(text).toContain('"status":"pending"');
            expect(text).toContain('"type":"cancelled"');
            expect(text).toContain("data: [DONE]");
            // The stopped cell is persisted back to pending, not left
            // "generating" for the next reader to puzzle over.
            expect(
                supabaseState.updates.filter(
                    (update) =>
                        update.table === "tabular_cells" &&
                        (update.payload as { status?: string }).status ===
                            "pending",
                ),
            ).toHaveLength(1);
            // And the lease is back, so the review can be run again.
            expect(rpcNames()).toContain("finish_tabular_review_generation");

            // Stopping again says so rather than pretending: the run is kept
            // briefly for late readers.
            const again = await request(app)
                .post("/tabular-review/r1/generate/stop")
                .set(...AUTH);
            expect(again.status).toBe(200);
            expect(again.body).toEqual({ stopped: false, finished: true });
        });

        it("answers 404 generation_not_found when nothing is running", async () => {
            const res = await request(app)
                .post("/tabular-review/r1/generate/stop")
                .set(...AUTH);

            expect(res.status).toBe(404);
            expect(res.body).toEqual({
                code: "generation_not_found",
                detail: "No generation is running for this review.",
            });
        });

        it("refuses a viewer on stop, with the same 403 generate gives", async () => {
            // Stopping is a write: it ends a run that is spending the review's
            // budget and rewriting its cells. A viewer never could start one.
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: false,
                orgRole: "member",
                projectRole: "viewer",
            });

            const res = await request(app)
                .post("/tabular-review/r1/generate/stop")
                .set(...AUTH);

            expect(res.status).toBe(403);
            expect(res.body.detail).toBe(REVIEW_EDIT_FORBIDDEN);
        });

        it("lets an editor stop a run even when they hold no key for the review's model", async () => {
            // Stop spends nothing, so it must not reuse the start gate: the run
            // may have been started by a collaborator with their own keys, and
            // the review's model may not resolve for this caller. Without the
            // dedicated gate this answered 422 missing_api_key and the run
            // kept extracting with nobody able to stop it.
            const held = heldExtraction();
            const first = startGeneration();
            const firstDone = first.then((res) => res);
            const args = await held.started;
            getUserModelSettings.mockResolvedValue({
                title_model: "claude-haiku-4-5",
                tabular_model: "claude-sonnet-5-5",
                legal_research_us: false,
                api_keys: {},
            });

            const stopped = await request(app)
                .post("/tabular-review/r1/generate/stop")
                .set(...AUTH);
            expect(stopped.status).toBe(200);
            expect(stopped.body).toEqual({ stopped: true, finished: false });
            expect(args.abortSignal.aborted).toBe(true);
            await firstDone;
        });

        it("refuses a second generation while one is still streaming into the review", async () => {
            const held = heldExtraction();
            const first = startGeneration();
            const firstDone = first.then((res) => res);
            await held.started;

            const second = await startGeneration();
            expect(second.status).toBe(409);
            expect(second.body).toEqual({
                code: "review_running",
                detail: "This tabular review is already running elsewhere.",
            });
            // The loser released the lease it had just claimed instead of
            // leaving the review wedged until the lease expired.
            expect(rpcNames()).toContain("finish_tabular_review_generation");
            expect(extractRowColumns).toHaveBeenCalledTimes(1);

            held.release();
            expect((await firstDone).text).toContain("data: [DONE]");
        });

        it("refuses a generation with server_busy, and hands the lease back, when no run can be registered", async () => {
            for (let i = 0; i < MAX_STREAM_RUNS; i++) {
                startStreamRun({ id: `filler-${i}`, key: `filler:${i}`, userId: "u9", forcedStopFrames: [] });
            }
            const res = await startGeneration();
            expect(res.status).toBe(429);
            expect(res.body).toEqual({
                code: "server_busy",
                detail: "Mike is answering too many requests right now. Try again in a minute.",
            });
            expect(rpcNames()).toContain("finish_tabular_review_generation");
            expect(extractRowColumns).not.toHaveBeenCalled();
        });
    });

    // ── POST /tabular-review/:reviewId/chat (streaming GUARDS only) ───────
    describe("POST /tabular-review/:reviewId/chat", () => {
        it("returns 400 when no user message is present", async () => {
            const res = await request(app)
                .post("/tabular-review/r1/chat")
                .set(...AUTH)
                .send({ messages: [{ role: "assistant", content: "hi" }] });

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe("messages must include a user message");
        });

        it("returns 404 when review access is denied", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "other", project_id: null },
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({ ok: false });

            const res = await request(app)
                .post("/tabular-review/r1/chat")
                .set(...AUTH)
                .send({ messages: [{ role: "user", content: "hello" }] });

            expect(res.status).toBe(404);
            expect(res.body.detail).toBe("Review not found");
        });

        it("refuses a viewer with 403 rather than claiming the review is gone", async () => {
            // Review chat writes: it persists messages and can reshape the
            // review. A viewer used to be told "Review not found" for a
            // review sitting open on their screen.
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "other", project_id: "p1" },
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: false,
                orgRole: "member",
                projectRole: "viewer",
            });

            const res = await request(app)
                .post("/tabular-review/r1/chat")
                .set(...AUTH)
                .send({ messages: [{ role: "user", content: "hello" }] });

            expect(res.status).toBe(403);
            expect(res.body.detail).toBe(REVIEW_EDIT_FORBIDDEN);
            expect(supabaseState.inserts).toEqual([]);
        });

        it("returns 422 missing_api_key before streaming when the key is absent", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    columns_config: [],
                },
                error: null,
            };
            supabaseState.tables.tabular_cells = { data: [], error: null };
            getUserModelSettings.mockResolvedValue({
                title_model: "claude-haiku-4-5",
                tabular_model: "claude-sonnet-5-5",
                legal_research_us: false,
                api_keys: {},
            });

            const res = await request(app)
                .post("/tabular-review/r1/chat")
                .set(...AUTH)
                .send({
                    messages: [{ role: "user", content: "hello" }],
                    model: "claude-sonnet-5-5",
                });

            expect(res.status).toBe(422);
            expect(res.body.code).toBe("missing_api_key");
        });

        it("schedules app memory but not project memory for a direct review grant", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "other",
                    project_id: "p1",
                    title: "Shared review",
                    columns_config: [],
                },
                error: null,
            };
            supabaseState.tables.tabular_cells = { data: [], error: null };
            supabaseState.tables.tabular_review_rows = {
                data: [],
                error: null,
            };
            supabaseState.tables.tabular_review_chats = {
                data: {
                    id: "review-chat-1",
                    title: "Existing title",
                    review_id: "r1",
                    user_id: "u1",
                    model: "claude-sonnet-5-5",
                    reasoning_level: "high",
                },
                error: null,
            };
            supabaseState.tables.tabular_review_chat_messages = {
                data: null,
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: false,
                orgRole: null,
                projectRole: "editor",
            });
            checkProjectAccess.mockResolvedValue({
                ok: true,
                isCreator: false,
                orgRole: null,
                projectRole: "viewer",
                project: { id: "p1", user_id: "other" },
            });

            const res = await request(app)
                .post("/tabular-review/r1/chat")
                .set(...AUTH)
                .send({
                    messages: [{ role: "user", content: "Summarise" }],
                    model: "claude-sonnet-5-5",
                });

            expect(res.status).toBe(200);
            expect(runLLMStream).toHaveBeenCalledWith(
                expect.objectContaining({
                    memoryProjectId: "p1",
                    memorySharedAudience: true,
                    // The model cites the review's cells with cite_sources.
                    citationSources: "tabular_cells",
                }),
            );
            const streamed = runLLMStream.mock.calls[0][0];
            expect(streamed.nonce).toMatch(/^[0-9a-f]{32}$/);
            expect(streamed.apiMessages[0].content).toContain(
                `<untrusted-content nonce="${streamed.nonce}">`,
            );
            const userInsert = supabaseState.inserts.find(
                ({ table, payload }) =>
                    table === "tabular_review_chat_messages" &&
                    (payload as { role?: unknown }).role === "user",
            );
            const inputMessageId = (
                userInsert?.payload as { id?: string } | undefined
            )?.id;
            const assistantInsert = supabaseState.inserts.find(
                ({ table, payload }) =>
                    table === "tabular_review_chat_messages" &&
                    (payload as { role?: unknown }).role === "assistant",
            );
            const assistantMessageId = (
                assistantInsert?.payload as { id?: string } | undefined
            )?.id;
            expect(assistantMessageId).toMatch(
                /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
            );
            expect(inputMessageId).toMatch(
                /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
            );
            expect(assistantInsert?.payload).toMatchObject({
                author_user_id: "u1",
                memory_input_message_id: inputMessageId,
            });
            expect(beginMemoryConversationTurn).toHaveBeenCalledWith({
                db: expect.anything(),
                surface: "tabular",
                conversationId: "review-chat-1",
                actorUserId: "u1",
            });
            expect(scheduleMemoryConsolidation).toHaveBeenCalledWith({
                db: expect.anything(),
                surface: "tabular",
                conversationId: "review-chat-1",
                actorUserId: "u1",
                projectId: null,
                turnId: assistantMessageId,
                turn: { activityId: "activity-1" },
            });
            expect(scheduleMemoryConsolidation).toHaveBeenCalledTimes(1);
            expect(releaseMemoryConversationTurn).not.toHaveBeenCalled();
        });

        it("releases the memory lease when tabular chat streaming fails", async () => {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    title: "Review",
                    columns_config: [],
                },
                error: null,
            };
            supabaseState.tables.tabular_cells = { data: [], error: null };
            supabaseState.tables.tabular_review_rows = {
                data: [],
                error: null,
            };
            supabaseState.tables.tabular_review_chats = {
                data: {
                    id: "review-chat-1",
                    title: "Existing title",
                    review_id: "r1",
                    user_id: "u1",
                    model: "claude-sonnet-5-5",
                    reasoning_level: "high",
                },
                error: null,
            };
            supabaseState.tables.tabular_review_chat_messages = {
                data: null,
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: true,
                orgRole: null,
                projectRole: "owner",
            });
            runLLMStream.mockRejectedValueOnce(new Error("provider failed"));
            const errorSpy = vi
                .spyOn(console, "error")
                .mockImplementation(() => {});

            const res = await request(app)
                .post("/tabular-review/r1/chat")
                .set(...AUTH)
                .send({
                    messages: [{ role: "user", content: "Summarise" }],
                    model: "claude-sonnet-5-5",
                });

            expect(res.status).toBe(200);
            expect(releaseMemoryConversationTurn).toHaveBeenCalledWith({
                db: expect.anything(),
                surface: "tabular",
                conversationId: "review-chat-1",
                turn: { activityId: "activity-1" },
            });
            expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
            errorSpy.mockRestore();
        });
    });

    // ── server-owned review chat: detach, resume, stop ────────────────────
    //
    // The same contract chat.routes has: the answer belongs to the server,
    // not to the socket that asked for it. Closing the socket detaches;
    // only POST .../turn/:turnId/stop cancels; any response can attach and
    // replay from a sequence number.
    describe("server-owned tabular review chat", () => {
        type StreamParams = { write: (s: string) => void; signal?: AbortSignal };
        const emitFrom = (params: StreamParams) => (frame: object) =>
            params.write(`data: ${JSON.stringify(frame)}\n\n`);
        const records = (text: string) =>
            text.split("\n\n").filter((record) => record.includes("data: "));

        const CHAT_ROW = {
            id: "review-chat-1",
            title: "Existing title",
            review_id: "r1",
            user_id: "u1",
            model: "claude-sonnet-5-5",
            reasoning_level: "high",
        };

        function seedChattableReview() {
            supabaseState.tables.tabular_reviews = {
                data: {
                    id: "r1",
                    user_id: "u1",
                    project_id: null,
                    title: "Review",
                    columns_config: [],
                },
                error: null,
            };
            supabaseState.tables.tabular_cells = { data: [], error: null };
            supabaseState.tables.tabular_review_rows = {
                data: [],
                error: null,
            };
            supabaseState.tables.tabular_review_chats = {
                data: CHAT_ROW,
                error: null,
            };
            supabaseState.tables.tabular_review_chat_messages = {
                data: null,
                error: null,
            };
        }

        const send = () =>
            request(app)
                .post("/tabular-review/r1/chat")
                .set(...AUTH)
                .send({
                    messages: [{ role: "user", content: "Summarise" }],
                    chat_id: "review-chat-1",
                    model: "claude-sonnet-5-5",
                });

        /** A generation the test releases by hand. */
        function heldGeneration() {
            const held = {
                release: () => {},
                started: new Promise<StreamParams>((resolve) => {
                    runLLMStream.mockImplementation(async (raw: unknown) => {
                        const params = raw as StreamParams;
                        resolve(params);
                        emitFrom(params)({
                            type: "content_delta",
                            text: "First",
                        });
                        await new Promise<void>((done) => {
                            held.release = done;
                        });
                        emitFrom(params)({
                            type: "content_delta",
                            text: " second",
                        });
                        return {
                            fullText: "First second",
                            events: [
                                { type: "content", text: "First second" },
                            ],
                            citations: [],
                        };
                    });
                }),
            };
            return held;
        }

        /**
         * The live run's id, read the way a reloading panel reads it. The
         * client itself learns it from the `chat_id` frame's `turnId`, which
         * the stop test asserts on directly.
         */
        async function activeTurnId(): Promise<string> {
            supabaseState.tables.tabular_review_chats = {
                data: [CHAT_ROW],
                error: null,
            };
            const listed = await request(app)
                .get("/tabular-review/r1/chats")
                .set(...AUTH);
            supabaseState.tables.tabular_review_chats = {
                data: CHAT_ROW,
                error: null,
            };
            return listed.body[0].active_turn.id as string;
        }

        const assistantInsert = () =>
            supabaseState.inserts.find(
                ({ table, payload }) =>
                    table === "tabular_review_chat_messages" &&
                    (payload as { role?: unknown }).role === "assistant",
            )?.payload as { id?: string; content?: unknown } | undefined;

        beforeEach(() => {
            resetStreamRunsForTests();
            seedChattableReview();
        });
        afterEach(() => {
            resetStreamRunsForTests();
        });

        it("keeps answering after the requesting socket closes, and a reload attaches from where it left off", async () => {
            const held = heldGeneration();
            const first = send();
            const firstSettled = first.then(
                () => "ended",
                () => "aborted",
            );
            const params = await held.started;

            // The refresh: the caller's socket goes away mid-answer.
            first.abort();
            expect(await firstSettled).toBe("aborted");
            await new Promise((resolve) => setTimeout(resolve, 20));
            // The answer belongs to the server, not to that socket.
            expect(params.signal?.aborted).toBe(false);

            // What a reloaded panel sees: the chat list carries the live turn.
            supabaseState.tables.tabular_review_chats = {
                data: [CHAT_ROW],
                error: null,
            };
            const listed = await request(app)
                .get("/tabular-review/r1/chats")
                .set(...AUTH);
            expect(listed.status).toBe(200);
            const activeTurn = listed.body[0].active_turn as {
                id: string;
                seq: number;
                assistant_message_id: string;
            };
            expect(activeTurn.id).toEqual(expect.any(String));
            expect(activeTurn.assistant_message_id).toBe(activeTurn.id);
            // chat_id (1) and the first delta (2) are already out.
            expect(activeTurn.seq).toBeGreaterThanOrEqual(2);
            supabaseState.tables.tabular_review_chats = {
                data: CHAT_ROW,
                error: null,
            };

            // Attaching from the second frame replays what the closed socket
            // had already seen, then tails the live frames to the end.
            const tail = request(app)
                .get(
                    `/tabular-review/r1/chats/review-chat-1/turn/${activeTurn.id}/stream?from=2`,
                )
                .set(...AUTH);
            setTimeout(() => held.release(), 30);
            const resumed = await tail;
            expect(resumed.status).toBe(200);
            expect(resumed.headers["content-type"]).toContain(
                "text/event-stream",
            );
            const lines = records(resumed.text);
            expect(lines[0]).toBe(
                'id: 2\ndata: {"type":"content_delta","text":"First"}',
            );
            const second = lines.findIndex((line) =>
                line.includes('"text":" second"'),
            );
            expect(second).toBeGreaterThan(0);
            expect(lines[second]).toMatch(/^id: \d+\ndata: /);
            expect(resumed.text).toContain("data: [DONE]");
            expect(resumed.text).not.toContain('"type":"chat_id"');
            expect(resumed.text).not.toContain('"type":"cancelled"');

            // The whole answer was stored; nothing was cancelled.
            expect(assistantInsert()).toMatchObject({
                content: [{ type: "content", text: "First second" }],
            });

            supabaseState.tables.tabular_review_chats = {
                data: [CHAT_ROW],
                error: null,
            };
            const after = await request(app)
                .get("/tabular-review/r1/chats")
                .set(...AUTH);
            expect(after.body[0].active_turn).toBeNull();
        });

        it("refuses a second turn while one is generating into the chat", async () => {
            const held = heldGeneration();
            const first = send();
            const firstDone = first.then((res) => res);
            await held.started;

            const second = await send();
            expect(second.status).toBe(409);
            expect(second.body).toEqual({
                code: "turn_in_progress",
                detail: "A response is already being generated for this chat.",
            });
            // The refused request opened a memory fence it must hand back.
            expect(releaseMemoryConversationTurn).toHaveBeenCalledWith({
                db: expect.anything(),
                surface: "tabular",
                conversationId: "review-chat-1",
                turn: { activityId: "activity-1" },
            });

            held.release();
            expect((await firstDone).text).toContain("data: [DONE]");
            expect(runLLMStream).toHaveBeenCalledTimes(1);
        });

        it("refuses a turn with server_busy, not turn_in_progress, when no run can be registered", async () => {
            for (let i = 0; i < MAX_STREAM_RUNS; i++) {
                startStreamRun({ id: `filler-${i}`, key: `filler:${i}`, userId: "u9", forcedStopFrames: [] });
            }
            const res = await send();
            expect(res.status).toBe(429);
            expect(res.body).toEqual({
                code: "server_busy",
                detail: "Mike is answering too many requests right now. Try again in a minute.",
            });
            expect(releaseMemoryConversationTurn).toHaveBeenCalledWith({
                db: expect.anything(),
                surface: "tabular",
                conversationId: "review-chat-1",
                turn: { activityId: "activity-1" },
            });
            expect(runLLMStream).not.toHaveBeenCalled();
        });

        it("stores a stream that returns after Stop as stopped, not as a completed answer", async () => {
            const started = new Promise<StreamParams>((resolve) => {
                runLLMStream.mockImplementation(async (raw: unknown) => {
                    const params = raw as StreamParams;
                    resolve(params);
                    await new Promise<void>((done) =>
                        params.signal?.addEventListener("abort", () => done(), {
                            once: true,
                        }),
                    );
                    // Ignores the abort and returns the whole answer anyway.
                    return {
                        fullText: "Late answer",
                        events: [{ type: "content", text: "Late answer" }],
                        citations: [],
                    };
                });
            });
            const firstDone = send().then((res) => res);
            await started;
            const turnId = await activeTurnId();
            const { getAssistantTurnRun } =
                await import("../../lib/assistantTurnRuns.js");
            getAssistantTurnRun(turnId, "tabular")!.stop();

            const text = (await firstDone).text;
            expect(text).toContain('"type":"cancelled"');
            expect(assistantInsert()).toMatchObject({
                content: [
                    { type: "content", text: "Late answer" },
                    { type: "content", text: "Cancelled by user." },
                ],
            });
            expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
        });

        describe("a Stop that lands after the answer is generated", () => {
            /**
             * Runs a first exchange (so the chat would be titled) whose answer
             * is already generated, holds the given step open, presses Stop
             * during it, then lets the step finish.
             */
            async function stopDuring(step: "save" | "title") {
                supabaseState.tables.tabular_review_chats = {
                    data: { ...CHAT_ROW, title: null },
                    error: null,
                };
                let release!: () => void;
                const held = new Promise<void>((resolve) => {
                    release = resolve;
                });
                let reached = false;
                if (step === "save") {
                    supabaseState.assistantInsertGate = held.then(() => {});
                } else {
                    generateChatTitle.mockImplementationOnce(async () => {
                        reached = true;
                        await held;
                        return "A title";
                    });
                }
                runLLMStream.mockResolvedValue({
                    fullText: "Done",
                    events: [{ type: "content", text: "Done" }],
                    citations: [],
                });
                const response = send().then((res) => res);
                await vi.waitFor(() => {
                    expect(step === "save" ? assistantInsert() : reached).toBeTruthy();
                });
                const turnId = await activeTurnId();
                const { getAssistantTurnRun } =
                    await import("../../lib/assistantTurnRuns.js");
                getAssistantTurnRun(turnId, "tabular")!.stop();
                release();
                return (await response).text;
            }

            const stoppedUpdates = () =>
                supabaseState.updates.filter(
                    ({ table }) => table === "tabular_review_chat_messages",
                );
            const assistantInsertCount = () =>
                supabaseState.inserts.filter(
                    ({ table, payload }) =>
                        table === "tabular_review_chat_messages" &&
                        (payload as { role?: unknown }).role === "assistant",
                ).length;

            it("ends a turn stopped while its answer is saved as stopped: stored once, labelled, untitled, not curated", async () => {
                const text = await stopDuring("save");

                expect(text).toContain('"type":"cancelled"');
                expect(text.split("data: [DONE]").length - 1).toBe(1);
                // Inserted once as the finished answer, then marked as stopped.
                expect(assistantInsertCount()).toBe(1);
                expect(stoppedUpdates()).toEqual([
                    {
                        table: "tabular_review_chat_messages",
                        payload: expect.objectContaining({
                            content: [
                                { type: "content", text: "Done" },
                                { type: "content", text: "Cancelled by user." },
                            ],
                        }),
                    },
                ]);
                expect(generateChatTitle).not.toHaveBeenCalled();
                expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
            });

            it("ends a turn stopped while its title is generated as stopped, and does not curate it", async () => {
                const text = await stopDuring("title");

                expect(text).toContain('"type":"cancelled"');
                expect(assistantInsertCount()).toBe(1);
                expect(stoppedUpdates()).toHaveLength(1);
                expect(scheduleMemoryConsolidation).not.toHaveBeenCalled();
            });
        });

        it.each(["user", "idle", "max_lifetime"] as const)(
            "persists and replays the %s stop reason",
            async (reason) => {
                const { AssistantStreamAbortError } =
                    await import("../../modules/chat/engine/index.js");
                const started = new Promise<StreamParams>((resolve) => {
                    runLLMStream.mockImplementation(async (raw: unknown) => {
                        const params = raw as StreamParams;
                        resolve(params);
                        emitFrom(params)({
                            type: "content_delta",
                            text: "Partial",
                        });
                        await new Promise<void>((done) =>
                            params.signal?.addEventListener("abort", () => done(), {
                                once: true,
                            }),
                        );
                        throw new AssistantStreamAbortError("Partial", [
                            { type: "content", text: "Partial" },
                        ]);
                    });
                });
                const first = send();
                const firstDone = first.then((res) => res);
                const params = await started;

                // The run id is the assistant row id the route reserved; a
                // client learns it from the chat_id frame's `turnId`.
                const turnId = await activeTurnId();

                const unknown = await request(app)
                    .post("/tabular-review/r1/chats/review-chat-1/turn/not-a-turn/stop")
                    .set(...AUTH);
                expect(unknown.status).toBe(404);
                expect(unknown.body.code).toBe("turn_not_found");

                if (reason === "user") {
                    const stopped = await request(app)
                        .post(
                            `/tabular-review/r1/chats/review-chat-1/turn/${turnId}/stop`,
                        )
                        .set(...AUTH);
                    expect(stopped.status).toBe(200);
                    expect(stopped.body).toEqual({ stopped: true, finished: false });
                } else {
                    const { getAssistantTurnRun } =
                        await import("../../lib/assistantTurnRuns.js");
                    getAssistantTurnRun(turnId, "tabular")!.stop(reason);
                }
                expect(params.signal?.aborted).toBe(true);

                const text = (await firstDone).text;
                expect(text).toContain(`"turnId":"${turnId}"`);
                expect(text).toContain(
                    reason === "user" ? '"type":"cancelled"' : '"type":"error"',
                );
                expect(text).toContain("data: [DONE]");
                expect(assistantInsert()).toMatchObject({
                    content: [
                        { type: "content", text: "Partial" },
                        reason === "user"
                            ? { type: "content", text: "Cancelled by user." }
                            : {
                                  type: "error",
                                  message: expect.any(String),
                                  safe_to_display: true,
                              },
                    ],
                });

                // Stopping again says so rather than pretending; the run is kept
                // briefly so a late reader still gets the terminal frames.
                const replay = await request(app).get(`/tabular-review/r1/chats/review-chat-1/turn/${turnId}/stream`).set(...AUTH);
                expect(replay.status).toBe(200);
                expect(replay.text).toContain(reason === "user" ? '\"type\":\"cancelled\"' : '\"type\":\"error\"');
                expect(replay.text).toContain("data: [DONE]");

                const again = await request(app)
                    .post(`/tabular-review/r1/chats/review-chat-1/turn/${turnId}/stop`)
                    .set(...AUTH);
                expect(again.body).toEqual({ stopped: false, finished: true });
            },
        );

        it("answers 404 for a turn that belongs to another chat or is unknown", async () => {
            const held = heldGeneration();
            const first = send();
            const firstDone = first.then((res) => res);
            await held.started;
            const turnId = await activeTurnId();

            const wrongChat = await request(app)
                .get(
                    `/tabular-review/r1/chats/review-chat-2/turn/${turnId}/stream`,
                )
                .set(...AUTH);
            // The chat row the gate loads still says review-chat-1, so the
            // chat/turn binding is what refuses this.
            expect(wrongChat.status).toBe(404);

            const unknown = await request(app)
                .get("/tabular-review/r1/chats/review-chat-1/turn/nope/stream")
                .set(...AUTH);
            expect(unknown.status).toBe(404);
            expect(unknown.body.code).toBe("turn_not_found");

            held.release();
            await firstDone;
        });

        it("refuses a viewer on attach and a non-creator on stop", async () => {
            const held = heldGeneration();
            const first = send();
            const firstDone = first.then((res) => res);
            await held.started;
            const turnId = await activeTurnId();

            // A caller who cannot see the review cannot watch its answers.
            ensureReviewAccess.mockResolvedValue({
                ok: false,
                reason: "forbidden",
            });
            const hidden = await request(app)
                .get(
                    `/tabular-review/r1/chats/review-chat-1/turn/${turnId}/stream`,
                )
                .set(...AUTH);
            expect(hidden.status).toBe(404);

            // Review chats are creator-write: a collaborator reads the thread
            // but may not end its answer.
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: false,
                orgRole: null,
                projectRole: "editor",
            });
            supabaseState.tables.tabular_review_chats = {
                data: { ...CHAT_ROW, user_id: "someone-else" },
                error: null,
            };
            const refused = await request(app)
                .post(
                    `/tabular-review/r1/chats/review-chat-1/turn/${turnId}/stop`,
                )
                .set(...AUTH);
            expect(refused.status).toBe(403);

            held.release();
            await firstDone;
        });
    });

    describe("PATCH /tabular-review/:reviewId/chats/:chatId", () => {
        it("persists the chat model and reasoning independently", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "u1", project_id: null },
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: true,
                orgRole: null,
                projectRole: "owner",
            });
            supabaseState.tables.tabular_review_chats = {
                data: {
                    id: "chat-1",
                    title: "Chat",
                    model: "claude-sonnet-5-5",
                    reasoning_level: "high",
                    review_id: "r1",
                    user_id: "u1",
                },
                error: null,
            };
            getUserModelSettings.mockResolvedValue({
                title_model: "claude-haiku-4-5",
                tabular_model: "claude-sonnet-5-5",
                last_selected_chat_model: "claude-sonnet-5-5",
                last_selected_reasoning_level: "high",
                legal_research_us: false,
                api_keys: { openai: "sk-test" },
            });

            const res = await request(app)
                .patch("/tabular-review/r1/chats/chat-1")
                .set(...AUTH)
                .send({ model: "gpt-6-astra", reasoningLevel: "low" });

            expect(res.status).toBe(200);
            expect(supabaseState.updates).toContainEqual({
                table: "tabular_review_chats",
                payload: expect.objectContaining({
                    model: "gpt-6-astra",
                    reasoning_level: "low",
                }),
            });
        });
    });

    // ── GET /tabular-review/:reviewId/chats ───────────────────────────────
    describe("GET /tabular-review/:reviewId/chats", () => {
        it("returns 404 when review access is denied", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "other", project_id: null },
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({ ok: false });

            const res = await request(app)
                .get("/tabular-review/r1/chats")
                .set(...AUTH);

            expect(res.status).toBe(404);
            expect(res.body.detail).toBe("Review not found");
        });

        it("returns the chat list when access is granted", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "u1", project_id: null },
                error: null,
            };
            supabaseState.tables.tabular_review_chats = {
                data: [{ id: "chat-1", title: "T", user_id: "u1" }],
                error: null,
            };

            const res = await request(app)
                .get("/tabular-review/r1/chats")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual([
                { id: "chat-1", title: "T", user_id: "u1", active_turn: null },
            ]);
        });
    });

    // ── DELETE / PATCH /tabular-review/:reviewId/chats/:chatId ────────────
    // Both writes share one preamble: the review in the URL must exist and be
    // accessible, and the chat must actually belong to THAT review. Without
    // it, any chat id could be reached through any (or a nonexistent) review
    // path — the ownership filter on the write was the only thing standing
    // between a caller and someone else's thread.
    describe("review-chat writes", () => {
        const CHAT_IN_R1 = {
            data: { id: "chat-1", review_id: "r1", user_id: "u1" },
            error: null,
        };

        it("returns 404 when the review does not exist", async () => {
            supabaseState.tables.tabular_reviews = { data: null, error: null };
            supabaseState.tables.tabular_review_chats = CHAT_IN_R1;

            const del = await request(app)
                .delete("/tabular-review/r-missing/chats/chat-1")
                .set(...AUTH);
            expect(del.status).toBe(404);
            expect(del.body.detail).toBe("Review not found");

            const rename = await request(app)
                .patch("/tabular-review/r-missing/chats/chat-1")
                .set(...AUTH)
                .send({ title: "Renamed" });
            expect(rename.status).toBe(404);
            expect(rename.body.detail).toBe("Review not found");
        });

        it("returns 404 when the caller has no access to the review", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "other", project_id: null },
                error: null,
            };
            supabaseState.tables.tabular_review_chats = CHAT_IN_R1;
            ensureReviewAccess.mockResolvedValue({ ok: false });

            const del = await request(app)
                .delete("/tabular-review/r1/chats/chat-1")
                .set(...AUTH);
            expect(del.status).toBe(404);
            expect(del.body.detail).toBe("Review not found");

            const rename = await request(app)
                .patch("/tabular-review/r1/chats/chat-1")
                .set(...AUTH)
                .send({ title: "Renamed" });
            expect(rename.status).toBe(404);
            expect(rename.body.detail).toBe("Review not found");
        });

        it("returns 404 when the chat belongs to a different review", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "u1", project_id: null },
                error: null,
            };
            supabaseState.tables.tabular_review_chats = {
                data: { id: "chat-1", review_id: "r2" },
                error: null,
            };

            const del = await request(app)
                .delete("/tabular-review/r1/chats/chat-1")
                .set(...AUTH);
            expect(del.status).toBe(404);
            expect(del.body.detail).toBe("Chat not found");

            const rename = await request(app)
                .patch("/tabular-review/r1/chats/chat-1")
                .set(...AUTH)
                .send({ title: "Renamed" });
            expect(rename.status).toBe(404);
            expect(rename.body.detail).toBe("Chat not found");
        });

        it("returns 404 when the chat does not exist", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "u1", project_id: null },
                error: null,
            };
            supabaseState.tables.tabular_review_chats = {
                data: null,
                error: null,
            };

            const res = await request(app)
                .delete("/tabular-review/r1/chats/chat-missing")
                .set(...AUTH);

            expect(res.status).toBe(404);
            expect(res.body.detail).toBe("Chat not found");
        });

        it("returns 403 for a collaborator who is not the chat's creator", async () => {
            // The review IS accessible (shared/org collaborator), but the
            // chat belongs to someone else. Before the owner check lived in
            // the gate, this returned a success-shaped 204 while the
            // user_id-scoped write silently matched zero rows.
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "other", project_id: null },
                error: null,
            };
            supabaseState.tables.tabular_review_chats = {
                data: { id: "chat-1", review_id: "r1", user_id: "other" },
                error: null,
            };

            const rename = await request(app)
                .patch("/tabular-review/r1/chats/chat-1")
                .set(...AUTH)
                .send({ title: "Renamed" });
            expect(rename.status).toBe(403);
            expect(rename.body.detail).toBe(
                "Only the chat's creator can modify it",
            );

            const del = await request(app)
                .delete("/tabular-review/r1/chats/chat-1")
                .set(...AUTH);
            expect(del.status).toBe(403);
            expect(del.body.detail).toBe(
                "Only the chat's creator can modify it",
            );
        });

        // A departed creator leaves `user_id` NULL (the FK is ON DELETE SET
        // NULL since 20260902_01). "Only the creator may act" would then mean
        // NOBODY may act, and the thread would sit in the organization's
        // review forever with no way to rename or remove it. #267's
        // `creatorScopedAllowed` exists for exactly this: an authorship-scoped
        // operation falls through to the container's admins once the author
        // is gone.
        const ORPHANED_CHAT = {
            data: { id: "chat-1", review_id: "r1", user_id: null },
            error: null,
        };

        it("lets an admin modify a chat whose creator's account was deleted", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: null, project_id: "p1" },
                error: null,
            };
            supabaseState.tables.tabular_review_chats = ORPHANED_CHAT;
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: false,
                orgRole: "admin",
                projectRole: "owner",
            });

            const rename = await request(app)
                .patch("/tabular-review/r1/chats/chat-1")
                .set(...AUTH)
                .send({ title: "Renamed" });
            expect(rename.status).toBe(200);

            const del = await request(app)
                .delete("/tabular-review/r1/chats/chat-1")
                .set(...AUTH);
            expect(del.status).toBe(204);
        });

        it("still refuses a plain member the same orphaned chat", async () => {
            // Inheriting an authorship-scoped operation is an ADMIN power —
            // the tier that could already delete the whole container. A
            // member gains nothing from the creator's departure.
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: null, project_id: "p1" },
                error: null,
            };
            supabaseState.tables.tabular_review_chats = ORPHANED_CHAT;
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: false,
                orgRole: "member",
                projectRole: "editor",
            });

            const rename = await request(app)
                .patch("/tabular-review/r1/chats/chat-1")
                .set(...AUTH)
                .send({ title: "Renamed" });
            expect(rename.status).toBe(403);
            expect(rename.body.detail).toBe(
                "Only the chat's creator can modify it",
            );

            const del = await request(app)
                .delete("/tabular-review/r1/chats/chat-1")
                .set(...AUTH);
            expect(del.status).toBe(403);
        });

        it("does not let an admin touch a LIVE colleague's chat", async () => {
            // The relaxation is scoped to the creator being GONE. While one
            // exists, an admin still may not rename their thread — which is
            // what stops `creatorScopedAllowed` from quietly becoming
            // "admins can do anything".
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "other", project_id: "p1" },
                error: null,
            };
            supabaseState.tables.tabular_review_chats = {
                data: { id: "chat-1", review_id: "r1", user_id: "other" },
                error: null,
            };
            ensureReviewAccess.mockResolvedValue({
                ok: true,
                isCreator: false,
                orgRole: "admin",
                projectRole: "owner",
            });

            const rename = await request(app)
                .patch("/tabular-review/r1/chats/chat-1")
                .set(...AUTH)
                .send({ title: "Renamed" });
            expect(rename.status).toBe(403);
        });

        it("returns 204 for the owner once the review and chat line up", async () => {
            supabaseState.tables.tabular_reviews = {
                data: { id: "r1", user_id: "u1", project_id: null },
                error: null,
            };
            supabaseState.tables.tabular_review_chats = CHAT_IN_R1;

            const rename = await request(app)
                .patch("/tabular-review/r1/chats/chat-1")
                .set(...AUTH)
                .send({ title: "Renamed" });
            expect(rename.status).toBe(200);

            const del = await request(app)
                .delete("/tabular-review/r1/chats/chat-1")
                .set(...AUTH);
            expect(del.status).toBe(204);
        });
    });
});
