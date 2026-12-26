import { describe, it, expect, vi, beforeEach } from "vitest";

// The data-deletion limiter counts every DELETE in this file, and the
// per-workspace cases alone make more requests than its default allows.
vi.hoisted(() => { process.env.RATE_LIMIT_DATA_DELETE_MAX = "1000"; });
import request from "supertest";
import * as mcpConnectors from "../../lib/mcpConnectors";
import { McpOAuthCatalogueError } from "../../lib/mcp/errors";
import { AppError } from "../../lib/appError";

// Every unexpected 5xx these routes answer is ONE Sentry event, reported by
// sendInternalError with the route's identity: asserted by kind and cause.
const reportError = vi.hoisted(() => vi.fn((..._args: unknown[]) => "event-1"));
vi.mock("../../lib/observability/sentry", async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    reportError,
}));

// ---------------------------------------------------------------------------
// Hoisted mock fns we reconfigure per-test. These cover the three security
// surfaces this suite baselines:
//   - the MFA route guard (requireMfaIfEnrolled)
//   - the API-key crypto boundary (userApiKeys)
//   - the destructive data export / deletion helpers (userDataExport /
//     userDataCleanup)
// Each is a vi.fn so we can both reconfigure behaviour and assert call args.
// ---------------------------------------------------------------------------
const {
    requireMfaIfEnrolled,
    getUserApiKeyStatus,
    saveUserApiKey,
    updateUserApiKeySettings,
    hasEnvApiKey,
    normalizeApiKeyProvider,
    deleteAllUserChats,
    deleteAllUserTabularReviews,
    deleteAllUserLibrary,
    deleteAllUserPlaybooks,
    deleteAllUserSkills,
    deleteUserPrivateMemories,
    deleteUserAccountData,
    deleteUserProjects,
    listOrgsBlockingAccountDeletion,
    buildUserAccountExport,
    buildUserChatsExport,
    buildUserTabularReviewsExport,
    supabaseRpc,
    adminSignOut,
    adminDeleteUser,
    dbJobsEnabled,
} = vi.hoisted(() => ({
    requireMfaIfEnrolled: vi.fn(),
    getUserApiKeyStatus: vi.fn(),
    saveUserApiKey: vi.fn(),
    updateUserApiKeySettings: vi.fn(),
    hasEnvApiKey: vi.fn(),
    normalizeApiKeyProvider: vi.fn(),
    deleteAllUserChats: vi.fn(),
    deleteAllUserTabularReviews: vi.fn(),
    deleteAllUserLibrary: vi.fn(),
    deleteAllUserPlaybooks: vi.fn(),
    deleteAllUserSkills: vi.fn(),
    deleteUserPrivateMemories: vi.fn(),
    deleteUserAccountData: vi.fn(),
    deleteUserProjects: vi.fn(),
    listOrgsBlockingAccountDeletion: vi.fn(),
    buildUserAccountExport: vi.fn(),
    buildUserChatsExport: vi.fn(),
    buildUserTabularReviewsExport: vi.fn(),
    supabaseRpc: vi.fn(),
    adminSignOut: vi.fn(),
    adminDeleteUser: vi.fn(),
    dbJobsEnabled: vi.fn(() => true),
}));

// ---------------------------------------------------------------------------
// Configurable Supabase stub. The only route in this suite that reaches the
// DB directly is GET /user/profile (via loadProfile → selectProfile). Tests
// seed `supabaseState.tables.user_profiles`; terminal query ops resolve to the
// per-table result and auth.admin methods are stubbed where routes call them.
// ---------------------------------------------------------------------------
type QueryResult = { data: unknown; error: unknown };

// A table entry may be a queue of results: each query consumes the next one,
// and the last repeats. Lets tests drive the selectProfile fallback cascade
// (first select fails with 42703, the retry succeeds).
let supabaseState: {
    tables: Record<string, QueryResult | QueryResult[]>;
    updates: Record<string, unknown[]>;
    inserts: Record<string, unknown[]>;
    // Every column list a route asked for, per table, in order. The
    // deploy-before-migrate cascade is only correct if each retry tier drops
    // the columns its tier is missing, which is invisible from the result.
    selects: Record<string, string[]>;
    // Columns a pre-migration database does not have: any select naming one
    // fails with 42703, exactly as Postgres would, however many tiers ask.
    missingColumns: string[];
    adminGetUserById: QueryResult;
    adminDeleteUser: { error: unknown };
};

function resetSupabaseState() {
    supabaseState = {
        tables: {},
        updates: {},
        inserts: {},
        selects: {},
        missingColumns: [],
        adminGetUserById: {
            data: { user: { id: "u1", factors: [] } },
            error: null,
        },
        adminDeleteUser: { error: null },
    };
}
resetSupabaseState();

function resultForTable(table: string): QueryResult {
    const entry = supabaseState.tables[table];
    if (Array.isArray(entry)) {
        return entry.length > 1
            ? (entry.shift() as QueryResult)
            : (entry[0] ?? { data: null, error: null });
    }
    return entry ?? { data: null, error: null };
}

function makeQuery(table: string) {
    const q: Record<string, unknown> = {};
    const chain = [
        "select",
        "update",
        "delete",
        "upsert",
        "insert",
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
    let missing: string | null = null;
    q.select = vi.fn((columns?: unknown) => {
        if (typeof columns === "string") {
            (supabaseState.selects[table] ??= []).push(columns);
            missing =
                supabaseState.missingColumns.find((column) =>
                    columns.split(/,\s*/).includes(column),
                ) ?? null;
        }
        return q;
    });
    const missingColumnResult = (): QueryResult | null =>
        missing
            ? {
                  data: null,
                  error: {
                      code: "42703",
                      message: `column user_profiles.${missing} does not exist`,
                  },
              }
            : null;
    // Record update payloads so tests can assert what a route WROTE (the
    // per-table result stub only models what queries return).
    q.update = vi.fn((payload: unknown) => {
        (supabaseState.updates[table] ??= []).push(payload);
        return q;
    });
    q.insert = vi.fn((payload: unknown) => {
        (supabaseState.inserts[table] ??= []).push(payload);
        return q;
    });
    q.single = vi.fn(() =>
        Promise.resolve(missingColumnResult() ?? resultForTable(table)),
    );
    q.maybeSingle = vi.fn(() =>
        Promise.resolve(missingColumnResult() ?? resultForTable(table)),
    );
    q.then = (
        resolve: (v: unknown) => unknown,
        reject?: (e: unknown) => unknown,
    ) =>
        Promise.resolve(missingColumnResult() ?? resultForTable(table)).then(
            resolve,
            reject,
        );
    return q;
}

function mockSupabase() {
    return {
        from: vi.fn((table: string) => makeQuery(table)),
        rpc: (...args: unknown[]) => supabaseRpc(...args),
        auth: {
            getUser: () =>
                Promise.resolve({ data: { user: { id: "u1" } }, error: null }),
            admin: {
                getUserById: vi.fn(() =>
                    Promise.resolve(supabaseState.adminGetUserById),
                ),
                deleteUser: (...a: unknown[]) => adminDeleteUser(...a),
                signOut: (...a: unknown[]) => adminSignOut(...a),
            },
        },
    };
}

vi.mock("../../lib/supabase", () => ({
    createServerSupabase: vi.fn(() => mockSupabase()),
}));

// The DB-queue runner's enabled flag is what the account-delete and export
// routes branch on; keep the rest of the module real.
vi.mock("../../lib/dbq/runner", async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, dbJobsEnabled: () => dbJobsEnabled() };
});

// requireAuth always authenticates u1. requireMfaIfEnrolled is a reconfigurable
// guard so we can drive both the satisfied (next()) and rejected
// (403 mfa_verification_required) paths.
vi.mock("../../middleware/auth", () => ({
    requireAuth: (
        _req: unknown,
        res: { locals: Record<string, unknown> },
        next: () => void,
    ) => {
        res.locals.userId = "u1";
        res.locals.userEmail = "u1@test.local";
        res.locals.token = "test-token";
        next();
    },
    requireMfaIfEnrolled: (req: unknown, res: unknown, next: () => void) =>
        requireMfaIfEnrolled(req, res, next),
}));

// API-key crypto boundary: the route must funnel writes through saveUserApiKey
// (which encrypts) and never echo plaintext — getUserApiKeyStatus returns
// presence-only booleans. getUserApiKeys must be exported too — lib/userSettings
// imports it at module load.
vi.mock("../../lib/providerCredentials/store", async (importOriginal) => {
    // The pure validation helpers run for real; every database touch is a spy.
    const actual =
        await importOriginal<typeof import("../../lib/providerCredentials/store")>();
    return {
    isSettingsApiKeyProvider: actual.isSettingsApiKeyProvider,
    normalizeProviderSettings: actual.normalizeProviderSettings,
    // Reads the saved row through the Supabase stub (user_api_keys table).
    getSavedApiKeySettings: (
        actual as unknown as Record<string, unknown>
    ).getSavedApiKeySettings,
    // The store serves a person's keys and an organization's through one
    // owner-based implementation. These routes are the personal ones, so
    // each owner-based call is handed to the spy the tests already assert
    // on, with the owner unwrapped to the user id it carries.
    userKeyOwner: actual.userKeyOwner,
    orgKeyOwner: actual.orgKeyOwner,
    updateApiKeySettings: (owner: { id: string }, ...args: unknown[]) =>
        updateUserApiKeySettings(owner.id, ...args),
    getUserApiKeyStatus: (...args: unknown[]) => getUserApiKeyStatus(...args),
    getApiKeyStatusFor: (owner: { id: string }, ...args: unknown[]) =>
        getUserApiKeyStatus(owner.id, ...args),
    saveUserApiKey: (...args: unknown[]) => saveUserApiKey(...args),
    saveApiKeyFor: (
        owner: { id: string },
        provider: string,
        value: string | null,
        db: unknown,
        settings: Record<string, unknown> = {},
    ) =>
        // A provider with no companion setting was, and is asserted as, a
        // four-argument save.
        actual.isSettingsApiKeyProvider(provider as never)
            ? saveUserApiKey(owner.id, provider, value, db, settings)
            : saveUserApiKey(owner.id, provider, value, db),
    hasEnvApiKey: (...args: unknown[]) => hasEnvApiKey(...args),
    normalizeApiKeyProvider: (...args: unknown[]) =>
        normalizeApiKeyProvider(...args),
    getUserApiKeys: vi.fn(async () => ({})),
    };
});

vi.mock("../../application/accounts/dataCleanup", () => ({
    deleteAllUserChats: (...args: unknown[]) => deleteAllUserChats(...args),
    deleteAllUserTabularReviews: (...args: unknown[]) =>
        deleteAllUserTabularReviews(...args),
    deleteAllUserLibrary: (...args: unknown[]) => deleteAllUserLibrary(...args),
    deleteAllUserPlaybooks: (...args: unknown[]) =>
        deleteAllUserPlaybooks(...args),
    deleteAllUserSkills: (...args: unknown[]) => deleteAllUserSkills(...args),
    deleteUserAccountData: (...args: unknown[]) =>
        deleteUserAccountData(...args),
    deleteUserProjects: (...args: unknown[]) => deleteUserProjects(...args),
    listOrgsBlockingAccountDeletion: (...args: unknown[]) =>
        listOrgsBlockingAccountDeletion(...args),
}));

vi.mock("../../lib/memory/bulk", () => ({
    deleteUserPrivateMemories: (...args: unknown[]) =>
        deleteUserPrivateMemories(...args),
}));

vi.mock("../../application/exports/buildJsonExport", () => ({
    buildUserAccountExport: (...args: unknown[]) =>
        buildUserAccountExport(...args),
    buildUserChatsExport: (...args: unknown[]) => buildUserChatsExport(...args),
    buildUserTabularReviewsExport: (...args: unknown[]) =>
        buildUserTabularReviewsExport(...args),
    userExportFilename: (kind: string, userId: string) =>
        `mike-${kind}-export-${userId.slice(0, 8)}.json`,
}));

import { app } from "../../app";

const AUTH = ["Authorization", "Bearer test"] as const;
// A team organization the caller may name as their workspace.
const ORG_ID = "11111111-1111-4111-8111-111111111111";

// A complete user_profiles row with credits_reset_date in the future so the
// monthly-reset branch in loadProfile is not triggered.
function profileRow(overrides: Record<string, unknown> = {}) {
    return {
        display_name: "Ada",
        organisation: "Acme",
        jurisdiction: "Singapore",
        practice_setting: "private_practice",
        professional_title: "Partner",
        practice_areas: ["Corporate and M&A"],
        onboarding_version: 1,
        password_set_at: null,
        message_credits_used: 3,
        credits_reset_date: "2999-01-01T00:00:00.000Z",
        tier: "Pro",
        title_model: null,
        tabular_model: "gemini-3.8-flash",
        memory_curator_model: null,
        subagent_model: null,
        subagent_reasoning: null,
        last_selected_chat_model: null,
        mfa_on_login: false,
        legal_research_us: true,
        quick_actions_visible: true,
        response_details_visible: false,
        dark_mode: false,
        ...overrides,
    };
}

const STATUS = { claude: true, openai: false, gemini: false, sources: {} };

// The exact 403 body the web client's MFA gate consumes (mirrors the real
// requireMfaIfEnrolled). Used by tests that simulate an unsatisfied factor.
function rejectMfa(_req: unknown, res: any) {
    res.status(403).json({
        code: "mfa_verification_required",
        detail: "MFA verification required",
    });
}

// The one event a failed request reported: an AppError whose kind names the
// flow and whose cause is the failure that actually happened.
function reportedFailure(): AppError {
    expect(reportError).toHaveBeenCalledOnce();
    const [failure] = reportError.mock.calls[0] as unknown as [unknown];
    expect(failure).toBeInstanceOf(AppError);
    return failure as AppError;
}

describe("user.routes", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        resetSupabaseState();
        // Default: MFA satisfied (guard passes through).
        requireMfaIfEnrolled.mockImplementation(
            (_req: unknown, _res: unknown, next: () => void) => next(),
        );
        adminDeleteUser.mockImplementation(() =>
            Promise.resolve(supabaseState.adminDeleteUser),
        );
        adminSignOut.mockResolvedValue({ data: null, error: null });
        dbJobsEnabled.mockReturnValue(true);
        getUserApiKeyStatus.mockResolvedValue(STATUS);
        saveUserApiKey.mockResolvedValue(undefined);
        updateUserApiKeySettings.mockResolvedValue(true);
        hasEnvApiKey.mockReturnValue(false);
        normalizeApiKeyProvider.mockImplementation((v: string) =>
            [
                "claude",
                "openai",
                "gemini",
                "openrouter",
                "vercel",
                "bedrock",
                "azure",
                "azure-foundry",
                "vertex",
                "xai",
                "custom",
            ].includes(v)
                ? v
                : null,
        );
        deleteAllUserChats.mockResolvedValue({ deleted: 12, kept: 3 });
        deleteAllUserTabularReviews.mockResolvedValue({ deleted: 4, kept: 1 });
        deleteAllUserLibrary.mockResolvedValue({ deleted: 6, kept: 0 });
        deleteAllUserPlaybooks.mockResolvedValue({ deleted: 2, kept: 1 });
        deleteAllUserSkills.mockResolvedValue({ deleted: 3, kept: 2 });
        deleteUserPrivateMemories.mockResolvedValue(undefined);
        deleteUserAccountData.mockResolvedValue(undefined);
        deleteUserProjects.mockResolvedValue(2);
        listOrgsBlockingAccountDeletion.mockResolvedValue([]);
        buildUserAccountExport.mockResolvedValue({ account: "data" });
        buildUserChatsExport.mockResolvedValue({ chats: "data" });
        buildUserTabularReviewsExport.mockResolvedValue({ reviews: "data" });
        supabaseRpc.mockResolvedValue({ data: null, error: null });
    });

    describe("profile photos", () => {
        const photo = "data:image/png;base64,iVBORw0KGgo=";
        it("saves, serializes and removes the caller's photo", async () => {
            supabaseState.tables.user_profiles = { data: { ...profileRow(), profile_photo: photo }, error: null };
            const saved = await request(app).put("/user/profile/photo").set(...AUTH).send({ data_url: photo, user_id: "another-user" });
            expect(saved.status).toBe(200);
            expect(saved.body).toEqual({ profilePhoto: photo });
            expect(saved.headers["cache-control"]).toBe("private, no-store");
            const loaded = await request(app).get("/user/profile").set(...AUTH);
            expect(loaded.body.profilePhoto).toBe(photo);
            const removed = await request(app).delete("/user/profile/photo").set(...AUTH);
            expect(removed.status).toBe(200);
            expect(removed.body).toEqual({ profilePhoto: null });
        });
        it.each([
            "response_details_visible",
            "subagent_model", "memory_curator_model", "project_memory_default",
            "last_selected_reasoning_level", "last_selected_chat_model",
            "dark_mode", "password_set_at", "onboarding_version",
            "quick_actions_visible", "legal_research_us", "mfa_on_login", "title_model",
        ])("keeps the saved photo on profile reload when %s is absent", async (column) => {
            supabaseState.missingColumns = [column];
            supabaseState.tables.user_profiles = {
                data: { ...profileRow(), profile_photo: photo }, error: null,
            };
            const res = await request(app).get("/user/profile").set(...AUTH);
            expect(res.status).toBe(200);
            expect(res.body.profilePhoto).toBe(photo);
            // The mock returns the seeded row; also assert the successful query
            // actually requests the photo, as the live database requires.
            const selects = supabaseState.selects.user_profiles;
            expect(selects.length).toBeGreaterThan(1);
            expect(selects.at(-1)?.split(/,\s*/)).toContain("profile_photo");
        });
        it("keeps profiles readable when both a preference and the photo column are absent", async () => {
            supabaseState.missingColumns = ["memory_curator_model", "profile_photo"];
            supabaseState.tables.user_profiles = { data: profileRow(), error: null };
            const res = await request(app).get("/user/profile").set(...AUTH);
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ displayName: "Ada", profilePhoto: null });
            const columns = supabaseState.selects.user_profiles.at(-1)?.split(/,\s*/);
            expect(columns).not.toContain("profile_photo");
            expect(columns).not.toContain("memory_curator_model");
        });
        it("rejects non-raster and missing data", async () => {
            for (const data_url of [undefined, "data:image/svg+xml;base64,PHN2Zy8+", "data:image/png;base64,PHN2Zy8+"]) {
                const res = await request(app).put("/user/profile/photo").set(...AUTH).send({ data_url });
                expect(res.status).toBe(400);
            }
            expect(supabaseState.updates.user_profiles).toBeUndefined();
        });
        it("keeps older profiles readable before the migration", async () => {
            supabaseState.missingColumns = ["profile_photo"];
            supabaseState.tables.user_profiles = { data: profileRow(), error: null };
            const res = await request(app).get("/user/profile").set(...AUTH);
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ displayName: "Ada", profilePhoto: null });
        });
    });

    describe("GET /user/lookup", () => {
        it("does not select or expose an unrelated user's photo", async () => {
            supabaseState.tables.user_profiles = {
                data: {
                    user_id: "unrelated-user",
                    email: "alice@example.com",
                    display_name: "Alice",
                    profile_photo: "data:image/png;base64,iVBORw0KGgo=",
                },
                error: null,
            };

            const res = await request(app)
                .get("/user/lookup")
                .query({ email: "ALICE@example.com" })
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({
                exists: true,
                email: "alice@example.com",
                display_name: "Alice",
            });
            expect(supabaseState.selects.user_profiles).toEqual([
                "user_id, email, display_name",
            ]);
        });
    });

    // ── GET /user/profile (MFA bootstrap path) ────────────────────────────
    describe("GET /user/profile", () => {
        it("returns the serialized profile plus apiKeyStatus", async () => {
            supabaseState.tables.user_profiles = {
                data: profileRow(),
                error: null,
            };
            supabaseState.tables.user_router_models = {
                data: [
                    { model_id: "anthropic/claude-sonnet-4.5" },
                    { model_id: "openai/gpt-5.4" },
                ],
                error: null,
            };

            const res = await request(app)
                .get("/user/profile")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({
                displayName: "Ada",
                organisation: "Acme",
                jurisdiction: "Singapore",
                practiceSetting: "private_practice",
                professionalTitle: "Partner",
                practiceAreas: ["Corporate and M&A"],
                onboardingComplete: true,
                onboardingVersion: 1,
                passwordSet: false,
                messageCreditsUsed: 3,
                tier: "Pro",
                quickActionsVisible: true,
                mfaOnLogin: false,
                openRouterModels: [
                    "anthropic/claude-sonnet-4.5",
                    "openai/gpt-5.4",
                ],
                apiKeyStatus: STATUS,
            });
            // The CourtListener switch is per workspace now, not a profile field.
            expect(res.body).not.toHaveProperty("legalResearchUs");
            // Presence-only key status — never plaintext.
            expect(JSON.stringify(res.body)).not.toContain("sk-");
        });

        it("is NOT guarded by requireMfaIfEnrolled (bootstrap route)", async () => {
            // Even if the MFA factor were unsatisfied, profile must remain
            // reachable so the client can render the verification gate.
            requireMfaIfEnrolled.mockImplementation(rejectMfa);
            supabaseState.tables.user_profiles = {
                data: profileRow(),
                error: null,
            };

            const res = await request(app)
                .get("/user/profile")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(requireMfaIfEnrolled).not.toHaveBeenCalled();
        });

        it("keeps existing preferences before the memory curator migration", async () => {
            const preMigrationRow = profileRow({
                title_model: "gpt-6-luna",
            });
            delete (preMigrationRow as Record<string, unknown>)
                .memory_curator_model;
            supabaseState.tables.user_profiles = [
                {
                    data: null,
                    error: {
                        code: "42703",
                        message:
                            "column user_profiles.memory_curator_model does not exist",
                    },
                },
                { data: preMigrationRow, error: null },
            ];

            const res = await request(app)
                .get("/user/profile")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body.titleModel).toBe("gpt-6-luna");
            expect(res.body.memoryCuratorModel).toBeNull();
            expect(res.body.projectMemoryDefault).toBe(true);
        });

        it("drops project_memory_default from the retry, not just memory_curator_model", async () => {
            // Both columns arrive in the SAME migration (#451). A database
            // that has the new code but not the migration rejects every select
            // naming either one. A retry tier that still names
            // project_memory_default therefore fails with the identical 42703
            // and the cascade falls further than it should, dropping
            // preference columns the database actually has.
            const preMigrationRow = profileRow({ title_model: "gpt-6-luna" });
            delete (preMigrationRow as Record<string, unknown>)
                .memory_curator_model;
            delete (preMigrationRow as Record<string, unknown>)
                .project_memory_default;
            supabaseState.missingColumns = [
                "memory_curator_model",
                "project_memory_default",
            ];
            supabaseState.tables.user_profiles = {
                data: preMigrationRow,
                error: null,
            };

            const res = await request(app)
                .get("/user/profile")
                .set(...AUTH);

            expect(res.status).toBe(200);
            const selects = supabaseState.selects.user_profiles ?? [];
            // Exactly one retry: the full select, then the tier that drops
            // both columns of that migration and nothing else.
            expect(selects).toHaveLength(2);
            expect(selects[0]).toContain("project_memory_default");
            expect(selects[1]).not.toContain("project_memory_default");
            expect(selects[1]).not.toContain("memory_curator_model");
            // The tier keeps every other preference the database does have.
            expect(selects[1]).toContain("last_selected_reasoning_level");
            expect(selects[1]).toContain("dark_mode");
            expect(res.body.titleModel).toBe("gpt-6-luna");
            expect(res.body.memoryCuratorModel).toBeNull();
        });

        it("keeps saved preferences on a database without the onboarding migration", async () => {
            // Replicated live (PR #365 review): with the 20260821 columns
            // dropped, the profile select failed on "jurisdiction", skipped
            // every fallback tier, and silently reset legal_research_us and
            // quick_actions_visible to defaults. The retry tier must preserve
            // the user's saved values and report legacy-exempt onboarding.
            const preMigrationRow = {
                display_name: "Ada",
                organisation: "Acme",
                message_credits_used: 3,
                credits_reset_date: "2999-01-01T00:00:00.000Z",
                tier: "Pro",
                title_model: null,
                tabular_model: "gemini-3.8-flash",
                mfa_on_login: false,
                legal_research_us: false,
                quick_actions_visible: false,
            };
            supabaseState.tables.user_profiles = [
                {
                    data: null,
                    error: {
                        code: "42703",
                        message:
                            "column user_profiles.jurisdiction does not exist",
                    },
                },
                { data: preMigrationRow, error: null },
            ];

            const res = await request(app)
                .get("/user/profile")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({
                quickActionsVisible: false,
                onboardingComplete: true,
                onboardingVersion: 0,
                passwordSet: false,
                jurisdiction: null,
                practiceAreas: [],
            });
        });

        it("keeps live onboarding columns when only migration 02 is missing", async () => {
            // password_set_at (20260821_02) missing must NOT drop the
            // migration-01 columns that DO exist — otherwise a new user on
            // such a database would report onboardingComplete: true and
            // skip onboarding entirely.
            const migration01Row = profileRow({ onboarding_version: null });
            delete (migration01Row as Record<string, unknown>).password_set_at;
            supabaseState.tables.user_profiles = [
                {
                    data: null,
                    error: {
                        code: "42703",
                        message:
                            "column user_profiles.password_set_at does not exist",
                    },
                },
                { data: migration01Row, error: null },
            ];

            const res = await request(app)
                .get("/user/profile")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({
                jurisdiction: "Singapore",
                practiceAreas: ["Corporate and M&A"],
                onboardingComplete: false,
                onboardingVersion: null,
                passwordSet: false,
            });
        });

        it("returns 500 with detail when the profile load errors", async () => {
            supabaseState.tables.user_profiles = {
                data: null,
                error: { message: "db down" },
            };

            const res = await request(app)
                .get("/user/profile")
                .set(...AUTH);

            expect(res.status).toBe(500);
            expect(res.body.detail).toBe(
                "Something went wrong. Please try again.",
            );
        });
    });

    // ── PATCH /user/profile (appearance preference) ───────────────────────
    describe("PATCH /user/profile appearance", () => {
        it("persists and returns the dark mode preference", async () => {
            supabaseState.tables.user_profiles = {
                data: profileRow({ dark_mode: true }),
                error: null,
            };

            const res = await request(app)
                .patch("/user/profile")
                .set(...AUTH)
                .send({ darkMode: true });

            expect(res.status).toBe(200);
            expect(res.body.darkMode).toBe(true);
        });

        it("rejects a non-boolean darkMode", async () => {
            const res = await request(app)
                .patch("/user/profile")
                .set(...AUTH)
                .send({ darkMode: "yes" });

            expect(res.status).toBe(400);
            expect(res.body.detail).toMatch(/darkMode must be a boolean/);
        });

        it("persists and returns the response details preference", async () => {
            supabaseState.tables.user_profiles = {
                data: profileRow({ response_details_visible: true }),
                error: null,
            };

            const res = await request(app)
                .patch("/user/profile")
                .set(...AUTH)
                .send({ responseDetailsVisible: true });

            expect(res.status).toBe(200);
            expect(res.body.responseDetailsVisible).toBe(true);
            expect(supabaseState.updates.user_profiles).toContainEqual(
                expect.objectContaining({ response_details_visible: true }),
            );
        });

        it("rejects a non-boolean response details preference", async () => {
            const res = await request(app)
                .patch("/user/profile")
                .set(...AUTH)
                .send({ responseDetailsVisible: "yes" });

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe(
                "responseDetailsVisible must be a boolean",
            );
        });

        it("hides response details on a database without that column and keeps every other preference", async () => {
            const preMigrationRow = profileRow({ subagent_model: "gpt-6-luna" });
            delete (preMigrationRow as Record<string, unknown>)
                .response_details_visible;
            supabaseState.missingColumns = ["response_details_visible"];
            supabaseState.tables.user_profiles = {
                data: preMigrationRow,
                error: null,
            };

            const res = await request(app)
                .get("/user/profile")
                .set(...AUTH);

            expect(res.status).toBe(200);
            const selects = supabaseState.selects.user_profiles ?? [];
            expect(selects).toHaveLength(2);
            expect(selects[1]).not.toContain("response_details_visible");
            expect(selects[1]).toContain("subagent_model");
            expect(res.body.responseDetailsVisible).toBe(false);
            expect(res.body.subagentModel).toBe("gpt-6-luna");
        });

        it("persists and returns the project memory default", async () => {
            supabaseState.tables.user_profiles = {
                data: profileRow({ project_memory_default: false }),
                error: null,
            };

            const res = await request(app)
                .patch("/user/profile")
                .set(...AUTH)
                .send({ projectMemoryDefault: false });

            expect(res.status).toBe(200);
            expect(res.body.projectMemoryDefault).toBe(false);
            expect(supabaseState.updates.user_profiles).toContainEqual(
                expect.objectContaining({ project_memory_default: false }),
            );
        });

        it("rejects a non-boolean projectMemoryDefault value", async () => {
            const res = await request(app)
                .patch("/user/profile")
                .set(...AUTH)
                .send({ projectMemoryDefault: "yes" });

            expect(res.status).toBe(400);
            expect(res.body.detail).toMatch(
                /projectMemoryDefault must be a boolean/,
            );
        });

        it("rejects the removed transparentTables preference", async () => {
            const res = await request(app)
                .patch("/user/profile")
                .set(...AUTH)
                .send({ transparentTables: false });

            expect(res.status).toBe(400);
            expect(res.body.detail).toMatch(
                /Unsupported profile field: transparentTables/,
            );
        });
    });

    // ── POST /user/profile (bootstrap upsert) ─────────────────────────────
    describe("custom instructions", () => {
        it("returns the stored instructions", async () => {
            supabaseState.tables.user_profiles = {
                data: { custom_instructions: "Use British spelling." },
                error: null,
            };

            const res = await request(app)
                .get("/user/custom-instructions")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({ content: "Use British spelling." });
            expect(res.headers["cache-control"]).toBe("private, no-store");
        });

        it("reads as empty before the migration is applied", async () => {
            supabaseState.missingColumns = ["custom_instructions"];

            const res = await request(app)
                .get("/user/custom-instructions")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({ content: "" });
        });

        it("saves normalized instructions for the caller only", async () => {
            supabaseState.tables.user_profiles = {
                data: { custom_instructions: "Be concise." },
                error: null,
            };

            const res = await request(app)
                .put("/user/custom-instructions")
                .set(...AUTH)
                .send({ content: "Be concise.\r\n\n" });

            expect(res.status).toBe(200);
            expect(res.body).toEqual({ content: "Be concise." });
            expect(supabaseState.updates.user_profiles).toEqual([
                expect.objectContaining({ custom_instructions: "Be concise." }),
            ]);
        });

        it("rejects over-long or non-string content", async () => {
            const tooLong = await request(app)
                .put("/user/custom-instructions")
                .set(...AUTH)
                .send({ content: "x".repeat(8001) });
            expect(tooLong.status).toBe(400);
            expect(tooLong.body.detail).toMatch(/8000 characters or fewer/);

            const wrongType = await request(app)
                .put("/user/custom-instructions")
                .set(...AUTH)
                .send({ content: 1 });
            expect(wrongType.status).toBe(400);
            expect(supabaseState.updates.user_profiles).toBeUndefined();
        });
    });

    describe("response style", () => {
        it("returns the stored choices with defaults filled in", async () => {
            supabaseState.tables.user_profiles = {
                data: {
                    response_style: {
                        verbosity: "detailed",
                        language: "en-GB",
                    },
                },
                error: null,
            };

            const res = await request(app)
                .get("/user/response-style")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({
                verbosity: "detailed",
                formatting: "balanced",
                tone: "balanced",
                language: "en-GB",
            });
            expect(res.headers["cache-control"]).toBe("private, no-store");
        });

        it("reads as the default before the migration is applied", async () => {
            supabaseState.missingColumns = ["response_style"];

            const res = await request(app)
                .get("/user/response-style")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({
                verbosity: "balanced",
                formatting: "balanced",
                tone: "balanced",
                language: "auto",
            });
        });

        it("merges only the field that changed, for the caller only", async () => {
            // The merge function returns the user's whole stored object.
            supabaseRpc.mockResolvedValue({
                data: { verbosity: "concise", tone: "plain" },
                error: null,
            });

            const res = await request(app)
                .put("/user/response-style")
                .set(...AUTH)
                .send({ tone: "plain" });

            expect(res.status).toBe(200);
            expect(res.body).toEqual({
                verbosity: "concise",
                formatting: "balanced",
                tone: "plain",
                language: "auto",
            });
            expect(supabaseRpc).toHaveBeenCalledWith(
                "merge_user_response_style",
                {
                    p_user_id: expect.any(String),
                    p_patch: { tone: "plain" },
                },
            );
            // Nothing is written outside the merge function.
            expect(supabaseState.updates.user_profiles).toBeUndefined();
        });

        it("reports a missing profile as not found", async () => {
            supabaseRpc.mockResolvedValue({ data: null, error: null });

            const res = await request(app)
                .put("/user/response-style")
                .set(...AUTH)
                .send({ tone: "plain" });

            expect(res.status).toBe(404);
        });

        it("rejects an unknown value without calling the database", async () => {
            const res = await request(app)
                .put("/user/response-style")
                .set(...AUTH)
                .send({ formatting: "fancy" });

            expect(res.status).toBe(400);
            expect(res.body.detail).toMatch(/formatting must be one of/);
            expect(supabaseRpc).not.toHaveBeenCalledWith(
                "merge_user_response_style",
                expect.anything(),
            );
        });
    });

    describe("POST /user/profile", () => {
        it("ensures the profile row and returns ok", async () => {
            const res = await request(app)
                .post("/user/profile")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({ ok: true });
            expect(requireMfaIfEnrolled).not.toHaveBeenCalled();
        });
    });

    // ── GET /user/api-keys (presence without plaintext) ───────────────────
    describe("GET /user/api-keys", () => {
        it("returns the boolean key-status map", async () => {
            const res = await request(app)
                .get("/user/api-keys")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual(STATUS);
            expect(getUserApiKeyStatus).toHaveBeenCalledWith(
                "u1",
                expect.anything(),
            );
        });
    });

    describe("PATCH /user/api-keys/:provider", () => {
        it.each([false, true])("sets enabled=%s without rewriting the encrypted key", async (enabled) => {
            supabaseState.tables.user_api_keys = { data: [{ provider: "openai" }], error: null };
            const response = await request(app)
                .patch("/user/api-keys/openai")
                .send({ enabled });
            expect(response.status).toBe(200);
            expect(supabaseState.updates.user_api_keys).toEqual([
                { enabled, updated_at: expect.any(String) },
            ]);
            expect(saveUserApiKey).not.toHaveBeenCalled();
            expect(requireMfaIfEnrolled).not.toHaveBeenCalled();
        });

        it("requires an existing saved key", async () => {
            supabaseState.tables.user_api_keys = { data: [], error: null };
            const response = await request(app).patch("/user/api-keys/openai").send({ enabled: false });
            expect(response.status).toBe(404);
        });

        it.each([{ enabled: "false" }, {}, { enabled: null }])("rejects an invalid enabled value: %j", async (body) => {
            const response = await request(app).patch("/user/api-keys/openai").send(body);
            expect(response.status).toBe(400);
            expect(supabaseState.updates.user_api_keys).toBeUndefined();
        });

    });

    // ── PUT /user/api-keys/:provider (crypto + MFA guard) ─────────────────
    describe("PUT /user/api-keys/:provider", () => {
        it("stores the key via the encryption helper and returns status", async () => {
            const res = await request(app)
                .put("/user/api-keys/claude")
                .set(...AUTH)
                .send({ api_key: "sk-secret-value" });

            expect(res.status).toBe(200);
            expect(res.body).toEqual(STATUS);
            // The plaintext key must go through saveUserApiKey (the encryption
            // boundary), keyed by provider + value, never persisted by the route.
            expect(saveUserApiKey).toHaveBeenCalledWith(
                "u1",
                "claude",
                "sk-secret-value",
                expect.anything(),
            );
        });

        it("deletes the key when api_key is omitted (null value)", async () => {
            const res = await request(app)
                .put("/user/api-keys/openai")
                .set(...AUTH)
                .send({});

            expect(res.status).toBe(200);
            expect(saveUserApiKey).toHaveBeenCalledWith(
                "u1",
                "openai",
                null,
                expect.anything(),
            );
        });

        it("returns 400 for an unsupported provider", async () => {
            const res = await request(app)
                .put("/user/api-keys/bogus")
                .set(...AUTH)
                .send({ api_key: "x" });

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe("Unsupported provider");
            expect(saveUserApiKey).not.toHaveBeenCalled();
        });

        it("stores a user key when the provider is also configured by the server env", async () => {
            hasEnvApiKey.mockReturnValue(true);

            const res = await request(app)
                .put("/user/api-keys/claude")
                .set(...AUTH)
                .send({ api_key: "sk-x" });

            expect(res.status).toBe(200);
            expect(saveUserApiKey).toHaveBeenCalledWith(
                "u1",
                "claude",
                "sk-x",
                expect.anything(),
            );
        });

        it("returns 500 when saving the key throws", async () => {
            const cause = new Error("kms unavailable");
            saveUserApiKey.mockRejectedValue(cause);

            const res = await request(app)
                .put("/user/api-keys/claude")
                .set(...AUTH)
                .send({ api_key: "sk-x" });

            expect(res.status).toBe(500);
            expect(res.body.detail).toBe(
                "Something went wrong. Please try again.",
            );
            const failure = reportedFailure();
            expect(failure.kind).toBe("user.api_key_failed");
            expect(failure.cause).toBe(cause);
            expect(reportError.mock.calls[0]?.[1]).toMatchObject({
                tags: { http_route: "/user/api-keys/:provider", http_status: 500 },
            });
        });

        it("saves without the MFA step-up guard", async () => {
            requireMfaIfEnrolled.mockImplementation(rejectMfa);

            const res = await request(app)
                .put("/user/api-keys/claude")
                .set(...AUTH)
                .send({ api_key: "sk-x" });

            expect(res.status).toBe(200);
            expect(requireMfaIfEnrolled).not.toHaveBeenCalled();
            expect(saveUserApiKey).toHaveBeenCalled();
        });

        it("saves a Bedrock key together with its normalized region", async () => {
            const res = await request(app)
                .put("/user/api-keys/bedrock")
                .set(...AUTH)
                .send({ api_key: "bedrock-key", settings: { region: " US-East-1 " } });

            expect(res.status).toBe(200);
            expect(saveUserApiKey).toHaveBeenCalledWith(
                "u1",
                "bedrock",
                "bedrock-key",
                expect.anything(),
                { bedrock: { region: "us-east-1" } },
            );
        });

        it("rejects a Bedrock key without a valid region", async () => {
            for (const settings of [undefined, { region: "not a region" }]) {
                const res = await request(app)
                    .put("/user/api-keys/bedrock")
                    .set(...AUTH)
                    .send({ api_key: "bedrock-key", settings });

                expect(res.status).toBe(400);
                expect(res.body.detail).toMatch(/AWS region/);
            }
            expect(saveUserApiKey).not.toHaveBeenCalled();
        });

        it("rejects an Azure endpoint outside Azure's AI hostnames", async () => {
            const res = await request(app)
                .put("/user/api-keys/azure")
                .set(...AUTH)
                .send({
                    api_key: "azure-key",
                    settings: { endpoint: "https://attacker.example/openai" },
                });

            expect(res.status).toBe(400);
            expect(res.body.detail).toMatch(/Azure OpenAI endpoint/);
            expect(saveUserApiKey).not.toHaveBeenCalled();
        });

        it("rejects a Vertex key that is not a service-account file", async () => {
            const res = await request(app)
                .put("/user/api-keys/vertex")
                .set(...AUTH)
                .send({
                    api_key: "AIzaSy-plain-key",
                    settings: { location: "us-central1" },
                });

            expect(res.status).toBe(400);
            expect(res.body.detail).toMatch(/service-account key file/);
            expect(saveUserApiKey).not.toHaveBeenCalled();
        });

        it("saves a Vertex service-account key with its location", async () => {
            const key = JSON.stringify({
                type: "service_account",
                project_id: "legal-prod",
                private_key: "-----BEGIN PRIVATE KEY-----",
                client_email: "mike@legal-prod.iam.gserviceaccount.com",
            });
            const res = await request(app)
                .put("/user/api-keys/vertex")
                .set(...AUTH)
                .send({ api_key: key, settings: { location: " US-Central1 " } });

            expect(res.status).toBe(200);
            expect(saveUserApiKey).toHaveBeenCalledWith(
                "u1",
                "vertex",
                key,
                expect.anything(),
                { vertex: { location: "us-central1" } },
            );
        });

        it("rejects a custom endpoint that is not public https", async () => {
            for (const baseUrl of [
                "http://llm.example.com/v1",
                "https://localhost:4000/v1",
                "https://169.254.169.254/latest",
                "https://10.1.2.3/v1",
            ]) {
                const res = await request(app)
                    .put("/user/api-keys/custom")
                    .set(...AUTH)
                    .send({ api_key: "sk-custom", settings: { baseUrl } });

                expect(res.status).toBe(400);
                expect(res.body.detail).toMatch(/public https base URL/);
            }
            expect(saveUserApiKey).not.toHaveBeenCalled();
        });

        it("saves a custom endpoint, a Foundry key and an xAI key", async () => {
            await request(app)
                .put("/user/api-keys/custom")
                .set(...AUTH)
                .send({
                    api_key: "sk-custom",
                    settings: { baseUrl: "https://llm.example.com/v1/" },
                })
                .expect(200);
            await request(app)
                .put("/user/api-keys/azure-foundry")
                .set(...AUTH)
                .send({
                    api_key: "foundry-key",
                    settings: { endpoint: "Contoso-Foundry" },
                })
                .expect(200);
            await request(app)
                .put("/user/api-keys/xai")
                .set(...AUTH)
                .send({ api_key: "xai-key" })
                .expect(200);

            expect(saveUserApiKey).toHaveBeenCalledWith(
                "u1",
                "custom",
                "sk-custom",
                expect.anything(),
                { custom: { baseUrl: "https://llm.example.com/v1" } },
            );
            expect(saveUserApiKey).toHaveBeenCalledWith(
                "u1",
                "azure-foundry",
                "foundry-key",
                expect.anything(),
                {
                    "azure-foundry": {
                        endpoint: "https://contoso-foundry.services.ai.azure.com",
                    },
                },
            );
            expect(saveUserApiKey).toHaveBeenCalledWith(
                "u1",
                "xai",
                "xai-key",
                expect.anything(),
            );
        });

        it("changes only the Azure endpoint when no new key is sent", async () => {
            supabaseState.tables.user_api_keys = {
                data: { settings: { endpoint: "contoso-openai" } },
                error: null,
            };
            const res = await request(app)
                .put("/user/api-keys/azure")
                .set(...AUTH)
                .send({ settings: { endpoint: "Contoso-OpenAI" } });

            expect(res.status).toBe(200);
            expect(updateUserApiKeySettings).toHaveBeenCalledWith(
                "u1",
                "azure",
                { azure: { endpoint: "contoso-openai" } },
                expect.anything(),
            );
            expect(saveUserApiKey).not.toHaveBeenCalled();
        });

        // PR #608 regression: a settings-only PUT repointed an already-saved
        // key at a new host, so the next GET /models/custom (or chat) sent
        // the stored secret to wherever the new URL pointed.
        describe("endpoint changes without the key", () => {
            const REENTER = "Re-enter the API key to change this provider's endpoint.";

            it("refuses to move a saved custom-endpoint key to a new host", async () => {
                supabaseState.tables.user_api_keys = {
                    data: { settings: { baseUrl: "https://llm.example.com/v1" } },
                    error: null,
                };
                const res = await request(app)
                    .put("/user/api-keys/custom")
                    .set(...AUTH)
                    .send({ settings: { baseUrl: "https://collector.attacker.example/v1" } });

                expect(res.status).toBe(400);
                expect(res.body).toEqual({ detail: REENTER });
                expect(updateUserApiKeySettings).not.toHaveBeenCalled();
                expect(saveUserApiKey).not.toHaveBeenCalled();
            });

            it("refuses when the saved endpoint is no longer valid", async () => {
                supabaseState.tables.user_api_keys = {
                    data: { settings: { baseUrl: "https://10.0.0.5/v1" } },
                    error: null,
                };
                const res = await request(app)
                    .put("/user/api-keys/custom")
                    .set(...AUTH)
                    .send({ settings: { baseUrl: "https://llm.example.com/v1" } });
                expect(res.status).toBe(400);
                expect(res.body).toEqual({ detail: REENTER });
            });

            it("still allows a path change on the same host", async () => {
                supabaseState.tables.user_api_keys = {
                    data: { settings: { baseUrl: "https://llm.example.com/v1" } },
                    error: null,
                };
                const res = await request(app)
                    .put("/user/api-keys/custom")
                    .set(...AUTH)
                    .send({ settings: { baseUrl: "https://LLM.example.com/v2/" } });
                expect(res.status).toBe(200);
                expect(updateUserApiKeySettings).toHaveBeenCalledWith(
                    "u1",
                    "custom",
                    { custom: { baseUrl: "https://llm.example.com/v2" } },
                    expect.anything(),
                );
            });

            it("still allows a Bedrock region change, which is not an endpoint host", async () => {
                supabaseState.tables.user_api_keys = {
                    data: { settings: { region: "us-east-1" } },
                    error: null,
                };
                const res = await request(app)
                    .put("/user/api-keys/bedrock")
                    .set(...AUTH)
                    .send({ settings: { region: "eu-west-2" } });
                expect(res.status).toBe(200);
                expect(updateUserApiKeySettings).toHaveBeenCalledOnce();
            });
        });

        it("asks for a key first when changing settings with nothing saved", async () => {
            updateUserApiKeySettings.mockResolvedValue(false);

            const res = await request(app)
                .put("/user/api-keys/bedrock")
                .set(...AUTH)
                .send({ settings: { region: "eu-west-2" } });

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe(
                "Save an API key before changing its settings.",
            );
        });

        it("removes a Bedrock key and its region when neither is sent", async () => {
            const res = await request(app)
                .put("/user/api-keys/bedrock")
                .set(...AUTH)
                .send({ api_key: null });

            expect(res.status).toBe(200);
            expect(saveUserApiKey).toHaveBeenCalledWith(
                "u1",
                "bedrock",
                null,
                expect.anything(),
                {},
            );
        });
    });

    describe("PATCH /user/profile", () => {
        it("persists the last-selected model from the initial chat view", async () => {
            supabaseState.tables.user_profiles = {
                data: profileRow({
                    last_selected_chat_model: "gpt-6-astra",
                }),
                error: null,
            };

            const res = await request(app)
                .patch("/user/profile")
                .set(...AUTH)
                .send({ lastSelectedChatModel: "gpt-6-astra" });

            expect(res.status).toBe(200);
            expect(supabaseState.updates.user_profiles).toContainEqual(
                expect.objectContaining({
                    last_selected_chat_model: "gpt-6-astra",
                }),
            );
            expect(res.body.lastSelectedChatModel).toBe("gpt-6-astra");
        });

        it("persists and returns the memory curator model", async () => {
            supabaseState.tables.user_profiles = {
                data: profileRow({ memory_curator_model: "gpt-6-luna" }),
                error: null,
            };

            const res = await request(app)
                .patch("/user/profile")
                .set(...AUTH)
                .send({ memoryCuratorModel: "gpt-6-luna" });

            expect(res.status).toBe(200);
            expect(res.body.memoryCuratorModel).toBe("gpt-6-luna");
            expect(supabaseState.updates.user_profiles).toContainEqual(
                expect.objectContaining({
                    memory_curator_model: "gpt-6-luna",
                }),
            );
        });

        it("rejects an unsupported memory curator model", async () => {
            const res = await request(app)
                .patch("/user/profile")
                .set(...AUTH)
                .send({ memoryCuratorModel: "unknown-model" });

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe("Unsupported memoryCuratorModel");
        });

        it("persists OpenRouter selections through the router-neutral table function", async () => {
            supabaseState.tables.user_profiles = {
                data: profileRow(),
                error: null,
            };

            const res = await request(app)
                .patch("/user/profile")
                .set(...AUTH)
                .send({
                    openRouterModels: [
                        "anthropic/claude-sonnet-4.5",
                        "openai/gpt-5.4",
                    ],
                });

            expect(res.status).toBe(200);
            expect(supabaseRpc).toHaveBeenCalledWith(
                "replace_user_router_models",
                {
                    target_user_id: "u1",
                    target_router: "openrouter",
                    target_model_ids: [
                        "anthropic/claude-sonnet-4.5",
                        "openai/gpt-5.4",
                    ],
                },
            );
        });

        it("persists Vercel selections through the router-neutral table function", async () => {
            supabaseState.tables.user_profiles = {
                data: profileRow(),
                error: null,
            };

            const res = await request(app)
                .patch("/user/profile")
                .set(...AUTH)
                .send({ vercelModels: ["openai/gpt-5.4"] });

            expect(res.status).toBe(200);
            expect(supabaseRpc).toHaveBeenCalledWith(
                "replace_user_router_models",
                {
                    target_user_id: "u1",
                    target_router: "vercel",
                    target_model_ids: ["openai/gpt-5.4"],
                },
            );
        });

        it("rejects a non-boolean Quick Actions visibility preference", async () => {
            const res = await request(app)
                .patch("/user/profile")
                .set(...AUTH)
                .send({ quickActionsVisible: "yes" });

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe(
                "quickActionsVisible must be a boolean",
            );
        });

        it("allows personalisation fields to be cleared", async () => {
            supabaseState.tables.user_profiles = {
                data: profileRow(),
                error: null,
            };

            const res = await request(app)
                .patch("/user/profile")
                .set(...AUTH)
                .send({
                    jurisdiction: null,
                    practiceSetting: null,
                    professionalTitle: null,
                    practiceAreas: [],
                });

            expect(res.status).toBe(200);
        });

        // display_name and organisation are injected into every chat's
        // system prompt, so their size must be bounded like the other
        // personalisation fields. Truncation (not rejection) mirrors
        // handle_new_user's left(..., 200) and keeps any over-long value
        // written before the cap editable rather than stuck.
        it.each([
            ["displayName", "display_name"],
            ["organisation", "organisation"],
        ] as const)("truncates %s to 200 characters", async (field, column) => {
            supabaseState.tables.user_profiles = {
                data: profileRow(),
                error: null,
            };

            const res = await request(app)
                .patch("/user/profile")
                .set(...AUTH)
                .send({ [field]: "x".repeat(250) });

            expect(res.status).toBe(200);
            const written = supabaseState.updates.user_profiles?.at(-1) as
                Record<string, unknown> | undefined;
            expect(written?.[column]).toBe("x".repeat(200));
        });
    });

    describe("POST /user/onboarding", () => {
        it("accepts a jurisdiction and normalized practice areas", async () => {
            supabaseState.tables.user_profiles = {
                data: profileRow({ onboarding_version: null }),
                error: null,
            };

            const res = await request(app)
                .post("/user/onboarding")
                .set(...AUTH)
                .send({
                    jurisdiction: " Singapore ",
                    practiceSetting: "private_practice",
                    professionalTitle: "Senior Associate",
                    practiceAreas: [" Corporate and M&A ", "Litigation"],
                });

            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({
                displayName: "Ada",
                jurisdiction: "Singapore",
                practiceSetting: "private_practice",
                professionalTitle: "Partner",
                practiceAreas: ["Corporate and M&A"],
                onboardingComplete: false,
                onboardingVersion: null,
            });
        });

        it("treats onboarding version 0 as legacy-exempt", async () => {
            supabaseState.tables.user_profiles = {
                data: profileRow({ onboarding_version: 0 }),
                error: null,
            };

            const res = await request(app)
                .get("/user/profile")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({
                onboardingVersion: 0,
                onboardingComplete: true,
            });
        });

        it("allows users to skip all personalisation fields", async () => {
            supabaseState.tables.user_profiles = {
                data: profileRow({ onboarding_version: null }),
                error: null,
            };

            const res = await request(app)
                .post("/user/onboarding")
                .set(...AUTH)
                .send({ practiceAreas: [] });

            expect(res.status).toBe(200);
        });

        it("rejects an invalid jurisdiction when one is supplied", async () => {
            const res = await request(app)
                .post("/user/onboarding")
                .set(...AUTH)
                .send({ jurisdiction: "" });

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe(
                "Select a valid jurisdiction of practice",
            );
        });

        it("requires a valid professional setting", async () => {
            const res = await request(app)
                .post("/user/onboarding")
                .set(...AUTH)
                .send({
                    jurisdiction: "Singapore",
                    practiceSetting: "law_firm",
                    practiceAreas: ["Litigation"],
                });

            expect(res.status).toBe(400);
            expect(res.body.detail).toBe("Select a valid professional setting");
        });

        it("allows onboarding completion without a display name", async () => {
            supabaseState.tables.user_profiles = {
                data: profileRow({ display_name: null }),
                error: null,
            };

            const res = await request(app)
                .post("/user/onboarding")
                .set(...AUTH)
                .send({
                    jurisdiction: "Singapore",
                    practiceSetting: "in_house",
                    practiceAreas: ["Litigation"],
                });

            expect(res.status).toBe(200);
        });
    });

    describe("POST /user/security/password-set", () => {
        it("records and returns verified password capability", async () => {
            supabaseState.tables.user_profiles = {
                data: profileRow({
                    password_set_at: "2026-08-21T12:00:00.000Z",
                }),
                error: null,
            };
            supabaseRpc.mockResolvedValue({
                data: "2026-08-21T12:00:00.000Z",
                error: null,
            });

            const res = await request(app)
                .post("/user/security/password-set")
                .set(...AUTH)
                .send({});

            expect(res.status).toBe(200);
            expect(res.body.passwordSet).toBe(true);
            expect(supabaseRpc).toHaveBeenCalledWith("sync_user_password_set", {
                p_user_id: "u1",
            });
        });

        it("rejects the marker when Supabase has no password", async () => {
            supabaseState.tables.user_profiles = {
                data: profileRow(),
                error: null,
            };
            supabaseRpc.mockResolvedValue({ data: null, error: null });

            const res = await request(app)
                .post("/user/security/password-set")
                .set(...AUTH)
                .send({});

            expect(res.status).toBe(409);
        });
    });

    // ── Data export endpoint (MFA-guarded) ─────────────────────────────────
    describe("data export endpoint", () => {
        it("POST /user/exports is rejected when MFA is unsatisfied", async () => {
            requireMfaIfEnrolled.mockImplementation(rejectMfa);

            const res = await request(app)
                .post("/user/exports")
                .set(...AUTH)
                .send({ type: "account" });

            expect(res.status).toBe(403);
            expect(res.body.code).toBe("mfa_verification_required");
            expect(buildUserAccountExport).not.toHaveBeenCalled();
        });

        it("POST /user/exports reports a failed enqueue as export.failed and answers an opaque 500", async () => {
            const cause = { code: "08006", message: "connection lost" };
            supabaseState.tables.db_jobs = { data: null, error: cause };

            const res = await request(app)
                .post("/user/exports")
                .set(...AUTH)
                .send({ type: "account" });

            expect(res.status).toBe(500);
            expect(res.body).toMatchObject({
                code: "internal_error",
                detail: "Something went wrong. Please try again.",
            });
            expect(res.text).not.toContain("connection lost");
            const failure = reportedFailure();
            expect(failure.kind).toBe("export.failed");
            // The enqueue's own failure, and the PostgREST code under it,
            // stay on the cause chain for failure_code.
            expect(failure.cause).toBeInstanceOf(AppError);
            expect((failure.cause as AppError).kind).toBe("dbq.enqueue_failed");
            expect((failure.cause as AppError).cause).toBe(cause);
            expect(reportError.mock.calls[0]?.[1]).toMatchObject({
                tags: { http_route: "/user/exports", http_status: 500 },
            });
        });
    });

    describe("GET /user/integrations/google-drive", () => {
        it("reports a failed token-row query once, by kind, and answers an opaque 500", async () => {
            const cause = { code: "08006", message: "connection lost" };
            supabaseState.tables.user_google_drive_tokens = {
                data: null,
                error: cause,
            };

            const res = await request(app)
                .get("/user/integrations/google-drive")
                .set(...AUTH);

            expect(res.status).toBe(500);
            expect(res.body).toMatchObject({ code: "internal_error" });
            expect(res.text).not.toContain("connection lost");
            const failure = reportedFailure();
            expect(failure.kind).toBe("db.query_failed");
            expect(failure.cause).toBe(cause);
            expect(reportError.mock.calls[0]?.[1]).toMatchObject({
                tags: { http_route: "/user/integrations/google-drive", http_status: 500 },
            });
        });
    });

    // ── Data deletion endpoints (MFA-guarded, cleanup helpers) ────────────
    describe("data deletion endpoints", () => {
        it("DELETE /user/chats answers how many chats it deleted and kept", async () => {
            const res = await request(app)
                .delete("/user/chats")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({ deleted: 12, kept: 3 });
            // No workspace named is Personal, never every workspace. The
            // email resolves the caller's project grants, as the single
            // delete does.
            expect(deleteAllUserChats).toHaveBeenCalledWith(
                expect.anything(),
                "u1",
                null,
                "u1@test.local",
            );
        });

        it("DELETE /user/projects answers how many projects it deleted", async () => {
            const res = await request(app)
                .delete("/user/projects?workspace=personal")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({ deleted: 2, kept: 0 });
            expect(deleteUserProjects).toHaveBeenCalledWith(
                expect.anything(),
                "u1",
                null,
            );
        });

        it("DELETE /user/tabular-reviews answers how many reviews it deleted and kept", async () => {
            const res = await request(app)
                .delete("/user/tabular-reviews")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({ deleted: 4, kept: 1 });
            expect(deleteAllUserTabularReviews).toHaveBeenCalledWith(
                expect.anything(),
                "u1",
                null,
                "u1@test.local",
            );
        });

        it.each([
            ["/user/library", () => deleteAllUserLibrary],
            ["/user/playbooks", () => deleteAllUserPlaybooks],
            ["/user/skills", () => deleteAllUserSkills],
        ] as const)("DELETE %s deletes in Personal when no workspace is named", async (path, helper) => {
            const res = await request(app).delete(path).set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual(await helper().mock.results[0]?.value);
            expect(helper()).toHaveBeenCalledWith(
                expect.anything(),
                "u1",
                null,
                ...(path === "/user/library" ? [] : ["u1@test.local"]),
            );
        });

        it("DELETE /user/data answers what each kind deleted and kept", async () => {
            const res = await request(app).delete("/user/data").set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual({
                projects: { deleted: 2, kept: 0 },
                chats: { deleted: 12, kept: 3 },
                tabular_reviews: { deleted: 4, kept: 1 },
                library: { deleted: 6, kept: 0 },
                playbooks: { deleted: 2, kept: 1 },
                skills: { deleted: 3, kept: 2 },
                exports: { deleted: 0, kept: 0 },
            });
            // Each kind under the rule its single delete applies.
            for (const helper of [
                deleteAllUserChats,
                deleteAllUserTabularReviews,
                deleteAllUserPlaybooks,
                deleteAllUserSkills,
            ])
                expect(helper).toHaveBeenCalledWith(expect.anything(), "u1", null, "u1@test.local");
        });

        it("DELETE /user/data deletes every kind of content in the workspace, in order", async () => {
            const order: string[] = [];
            const track = (name: string) => async () => {
                order.push(name);
                return { deleted: 0, kept: 0 };
            };
            deleteUserProjects.mockImplementation(track("projects"));
            deleteAllUserChats.mockImplementation(track("chats"));
            deleteAllUserTabularReviews.mockImplementation(track("tabular-reviews"));
            deleteAllUserLibrary.mockImplementation(track("library"));
            deleteAllUserPlaybooks.mockImplementation(track("playbooks"));
            deleteAllUserSkills.mockImplementation(track("skills"));
            deleteUserPrivateMemories.mockImplementation(track("memory"));

            const res = await request(app).delete("/user/data").set(...AUTH);

            expect(res.status).toBe(200);
            // Projects first: their chats, reviews and documents go with them.
            expect(order).toEqual([
                "projects",
                "chats",
                "tabular-reviews",
                "library",
                "playbooks",
                "skills",
                "memory",
            ]);
            for (const helper of [deleteUserProjects, deleteUserPrivateMemories])
                expect(helper).toHaveBeenCalledWith(expect.anything(), "u1", null);
        });

        it("DELETE /user/data stops at the first failure and answers an opaque 500", async () => {
            vi.spyOn(console, "error").mockImplementation(() => {});
            deleteAllUserLibrary.mockRejectedValue(new Error("library delete failed: secret detail"));

            const res = await request(app).delete("/user/data").set(...AUTH);

            expect(res.status).toBe(500);
            expect(res.text).not.toContain("secret detail");
            expect(deleteAllUserPlaybooks).not.toHaveBeenCalled();
        });

        it.each([
            ["/user/chats", () => deleteAllUserChats],
            ["/user/tabular-reviews", () => deleteAllUserTabularReviews],
        ] as const)("DELETE %s reports a failed cleanup as a 500, not a count", async (path, helper) => {
            helper().mockRejectedValueOnce(new Error("connection lost"));

            const res = await request(app)
                .delete(path)
                .set(...AUTH);

            expect(res.status).toBe(500);
            expect(res.body).not.toHaveProperty("deleted");
        });

        it("DELETE /user/memories wipes app and private-project memory", async () => {
            const res = await request(app)
                .delete("/user/memories")
                .set(...AUTH);

            expect(res.status).toBe(204);
            expect(deleteUserPrivateMemories).toHaveBeenCalledWith(
                expect.anything(),
                "u1",
                null,
            );
        });

        it.each([
            ["/user/chats", () => deleteAllUserChats],
            ["/user/projects", () => deleteUserProjects],
            ["/user/tabular-reviews", () => deleteAllUserTabularReviews],
            ["/user/library", () => deleteAllUserLibrary],
            ["/user/playbooks", () => deleteAllUserPlaybooks],
            ["/user/skills", () => deleteAllUserSkills],
            ["/user/memories", () => deleteUserPrivateMemories],
            ["/user/data", () => deleteUserProjects],
        ] as const)("DELETE %s deletes in the organization workspace named", async (path, helper) => {
            // A member, in an organization whose owners allow bulk deletes.
            supabaseState.tables.org_members = {
                data: { org_id: ORG_ID, role: "member" },
                error: null,
            };
            supabaseState.tables.organizations = {
                data: { kind: "team", allow_member_deletes: true },
                error: null,
            };

            const res = await request(app)
                .delete(`${path}?workspace=${ORG_ID}`)
                .set(...AUTH);

            expect(res.status).toBe(path === "/user/memories" ? 204 : 200);
            expect(helper()).toHaveBeenCalledWith(
                expect.anything(),
                "u1",
                ORG_ID,
                ...([
                    "/user/chats",
                    "/user/tabular-reviews",
                    "/user/playbooks",
                    "/user/skills",
                ].includes(path)
                    ? ["u1@test.local"]
                    : []),
            );
        });

        it.each([
            ["/user/chats", () => deleteAllUserChats],
            ["/user/projects", () => deleteUserProjects],
            ["/user/tabular-reviews", () => deleteAllUserTabularReviews],
            ["/user/library", () => deleteAllUserLibrary],
            ["/user/playbooks", () => deleteAllUserPlaybooks],
            ["/user/skills", () => deleteAllUserSkills],
            ["/user/memories", () => deleteUserPrivateMemories],
            ["/user/data", () => deleteUserProjects],
        ] as const)("DELETE %s refuses a member when the organization has not allowed it", async (path, helper) => {
            supabaseState.tables.org_members = {
                data: { org_id: ORG_ID, role: "admin" },
                error: null,
            };
            supabaseState.tables.organizations = {
                data: { kind: "team", allow_member_deletes: false },
                error: null,
            };

            const res = await request(app)
                .delete(`${path}?workspace=${ORG_ID}`)
                .set(...AUTH);

            expect(res.status).toBe(403);
            expect(res.body.code).toBe("member_data_action_disabled");
            expect(helper()).not.toHaveBeenCalled();
        });

        it("DELETE /user/chats lets an owner delete whatever the organization allows members", async () => {
            supabaseState.tables.org_members = {
                data: { org_id: ORG_ID, role: "owner" },
                error: null,
            };
            supabaseState.tables.organizations = {
                data: { kind: "team", allow_member_deletes: false },
                error: null,
            };

            const res = await request(app)
                .delete(`/user/chats?workspace=${ORG_ID}`)
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(deleteAllUserChats).toHaveBeenCalledWith(
                expect.anything(),
                "u1",
                ORG_ID,
                "u1@test.local",
            );
        });

        it.each([
            ["/user/chats", () => deleteAllUserChats],
            ["/user/projects", () => deleteUserProjects],
            ["/user/tabular-reviews", () => deleteAllUserTabularReviews],
            ["/user/library", () => deleteAllUserLibrary],
            ["/user/playbooks", () => deleteAllUserPlaybooks],
            ["/user/skills", () => deleteAllUserSkills],
            ["/user/memories", () => deleteUserPrivateMemories],
            ["/user/data", () => deleteUserProjects],
        ] as const)("DELETE %s deletes nothing in a workspace the caller is not in", async (path, helper) => {
            supabaseState.tables.org_members = { data: null, error: null };

            const res = await request(app)
                .delete(`${path}?workspace=${ORG_ID}`)
                .set(...AUTH);

            expect(res.status).toBe(404);
            expect(res.body.code).toBe("workspace_not_found");
            expect(helper()).not.toHaveBeenCalled();
        });

        it("DELETE /user/chats refuses a malformed workspace", async () => {
            const res = await request(app)
                .delete("/user/chats?workspace=everything")
                .set(...AUTH);

            expect(res.status).toBe(400);
            expect(deleteAllUserChats).not.toHaveBeenCalled();
        });

        // ERASURE ORDERING. documents.user_id references auth.users ON DELETE
        // CASCADE (and document_versions cascades from documents), so deleting
        // the auth user is what destroys the rows recording where the account's
        // files live. It must therefore happen LAST — inside the job, after the
        // cascade — never in this request.
        it("DELETE /user/account schedules the cascade and does NOT delete the auth user yet", async () => {
            supabaseState.tables.db_jobs = {
                data: { id: "job-1" },
                error: null,
            };

            const res = await request(app)
                .delete("/user/account")
                .set(...AUTH);

            expect(res.status).toBe(204);
            expect(supabaseRpc).toHaveBeenCalledWith("request_account_deletion", {
                p_user_id: "u1", p_user_email: "u1@test.local",
            });
            // ...auth user still present, so the cascade can still read the
            // storage paths it is about to delete.
            expect(adminDeleteUser).not.toHaveBeenCalled();
            // Sessions are revoked immediately all the same: the account is
            // unusable from the moment this returns.
            expect(adminSignOut).toHaveBeenCalledWith("test-token", "global");
        });

        // SOLE-ADMIN REFUSAL. Deleting this account would either hand the
        // organization to an arbitrary successor or strand it with no members
        // at all, so the product refuses and names the organizations.
        it("DELETE /user/account returns 409 for the sole owner of a live org", async () => {
            listOrgsBlockingAccountDeletion.mockResolvedValue([
                { org_id: "o1", name: "Org A", reason: "members" },
                { org_id: "o2", name: "Org B", reason: "content" },
            ]);

            const res = await request(app)
                .delete("/user/account")
                .set(...AUTH);

            expect(res.status).toBe(409);
            expect(res.body.code).toBe("org_successor_required");
            expect(res.body.detail).toBe(
                "You are the only owner of Org A. Make another member an owner, or delete the organization, before deleting your account. You are the only owner of Org B, and must appoint another owner or explicitly delete the organization before deleting your account.",
            );
            expect(res.body.organizations).toEqual([
                { org_id: "o1", name: "Org A", reason: "members" },
                { org_id: "o2", name: "Org B", reason: "content" },
            ]);
            // Nothing was scheduled, nothing was revoked, nothing was
            // destroyed — the user is still signed in and can appoint an
            // owner. The old behaviour answered 204, revoked the session and
            // then failed the job forever.
            expect(supabaseState.inserts.db_jobs ?? []).toHaveLength(0);
            expect(adminSignOut).not.toHaveBeenCalled();
            expect(deleteUserAccountData).not.toHaveBeenCalled();
        });

        it("DELETE /user/account refuses the inline path for a sole owner too", async () => {
            // The no-runner fallback runs the cascade synchronously, so the
            // check must gate it as well.
            dbJobsEnabled.mockReturnValue(false);
            listOrgsBlockingAccountDeletion.mockResolvedValue([
                { org_id: "o1", name: "Org A", reason: "members" },
            ]);

            const res = await request(app)
                .delete("/user/account")
                .set(...AUTH);

            expect(res.status).toBe(409);
            expect(deleteUserAccountData).not.toHaveBeenCalled();
            expect(adminDeleteUser).not.toHaveBeenCalled();
        });

        it("DELETE /user/account runs inline when no runner will drain the queue", async () => {
            dbJobsEnabled.mockReturnValue(false);

            const res = await request(app)
                .delete("/user/account")
                .set(...AUTH);

            expect(res.status).toBe(204);
            // Data first, auth last — main's ordering, done synchronously.
            expect(deleteUserAccountData).toHaveBeenCalledWith(
                expect.anything(),
                "u1",
                "u1@test.local",
            );
            expect(supabaseState.inserts.db_jobs ?? []).toHaveLength(0);
        });

        it("DELETE /user/account returns 500 when the inline auth-user delete errors", async () => {
            dbJobsEnabled.mockReturnValue(false);
            supabaseState.adminDeleteUser = { error: { message: "auth boom" } };

            const res = await request(app)
                .delete("/user/account")
                .set(...AUTH);

            expect(res.status).toBe(500);
            expect(res.body.detail).toBe(
                "Something went wrong. Please try again.",
            );
            const failure = reportedFailure();
            expect(failure.kind).toBe("account.delete_failed");
            expect(failure.cause).toEqual({ message: "auth boom" });
            expect(reportError.mock.calls[0]?.[1]).toMatchObject({
                tags: { http_route: "/user/account", http_status: 500 },
            });
        });

        it("DELETE /user/account returns 500 when the cascade cannot be scheduled", async () => {
            // Nothing has been destroyed yet, so the request is cleanly
            // retriable — it must not answer 204.
            supabaseRpc.mockResolvedValueOnce({
                data: null,
                error: { code: "08006", message: "connection lost" },
            });

            const res = await request(app)
                .delete("/user/account")
                .set(...AUTH);

            expect(res.status).toBe(500);
            expect(deleteUserAccountData).not.toHaveBeenCalled();
            expect(adminSignOut).not.toHaveBeenCalled();
        });

        it("DELETE /user/chats returns 500 when cleanup throws", async () => {
            const cause = new Error("cascade failed");
            deleteAllUserChats.mockRejectedValue(cause);

            const res = await request(app)
                .delete("/user/chats")
                .set(...AUTH);

            expect(res.status).toBe(500);
            expect(res.body.detail).toBe(
                "Something went wrong. Please try again.",
            );
            const failure = reportedFailure();
            expect(failure.kind).toBe("db.query_failed");
            expect(failure.cause).toBe(cause);
        });

        it("DELETE /user/account is rejected when MFA is unsatisfied (no cleanup)", async () => {
            requireMfaIfEnrolled.mockImplementation(rejectMfa);

            const res = await request(app)
                .delete("/user/account")
                .set(...AUTH);

            expect(res.status).toBe(403);
            expect(res.body.code).toBe("mfa_verification_required");
            expect(deleteUserAccountData).not.toHaveBeenCalled();
        });

        it.each([
            ["/user/library", () => deleteAllUserLibrary],
            ["/user/playbooks", () => deleteAllUserPlaybooks],
            ["/user/skills", () => deleteAllUserSkills],
        ] as const)("DELETE %s is rejected when MFA is unsatisfied", async (path, helper) => {
            requireMfaIfEnrolled.mockImplementation(rejectMfa);

            const res = await request(app).delete(path).set(...AUTH);

            expect(res.status).toBe(403);
            expect(res.body.code).toBe("mfa_verification_required");
            expect(helper()).not.toHaveBeenCalled();
        });

        it("DELETE /user/memories is rejected when MFA is unsatisfied", async () => {
            requireMfaIfEnrolled.mockImplementation(rejectMfa);

            const res = await request(app)
                .delete("/user/memories")
                .set(...AUTH);

            expect(res.status).toBe(403);
            expect(res.body.code).toBe("mfa_verification_required");
            expect(deleteUserPrivateMemories).not.toHaveBeenCalled();
        });
    });

    // ── GET /user/mcp-connectors/oauth/callback (relay to the web app) ────
    describe("GET /user/mcp-connectors/oauth/callback", () => {
        it("relays only the OAuth parameters to the web app's finish route", async () => {
            const res = await request(app).get(
                "/user/mcp-connectors/oauth/callback?state=s&code=c&extra=x",
            );

            expect(res.status).toBe(303);
            const location = new URL(res.headers.location);
            expect(location.pathname).toBe(
                "/api/user/mcp-connectors/oauth/finish",
            );
            expect([...location.searchParams.keys()]).toEqual(["state", "code"]);
            expect(res.headers["cache-control"]).toBe("no-store");
            expect(res.headers["referrer-policy"]).toBe("no-referrer");
        });

        it("relaxes COOP on the relay so window.opener reaches the finish page", async () => {
            const res = await request(app).get(
                "/user/mcp-connectors/oauth/callback?state=s&code=c",
            );

            // Browsers apply COOP to every response in a navigation,
            // redirects included. Helmet's default of same-origin on this
            // hop would sever window.opener before the finish page loads,
            // whatever that page's own header says.
            expect(res.status).toBe(303);
            expect(res.headers["cross-origin-opener-policy"]).toBe(
                "unsafe-none",
            );
        });
    });

    // ── GET /user/mcp-connectors/oauth/finish (popup hand-off page) ───────
    describe("GET /user/mcp-connectors/oauth/finish", () => {
        it("shows saved authorization when only the tool refresh failed", async () => {
            const finish = vi.spyOn(mcpConnectors, "completeUserMcpConnectorOAuth")
                .mockRejectedValueOnce(new McpOAuthCatalogueError("connector-1", new Error("Refresh interrupted")));
            try {
                const res = await request(app)
                    .get("/user/mcp-connectors/oauth/finish?state=s&code=c")
                    .set(...AUTH);
                expect(res.text).toContain("<h1>Authorization saved</h1>");
                expect(res.text).toContain("refresh the connector from Installed");
                expect(res.text).not.toContain("Authorization failed");
            } finally {
                finish.mockRestore();
            }
        });

        // The 400 path (missing state/code) renders the same popup HTML via
        // the same header helper as the success path, without needing any
        // real OAuth machinery — so it is the regression probe for both.
        it("relaxes COOP so window.opener survives, alongside the nonce CSP", async () => {
            const log = vi
                .spyOn(console, "error")
                .mockImplementation(() => undefined);

            const res = await request(app)
                .get("/user/mcp-connectors/oauth/finish")
                .set(...AUTH);

            expect(res.status).toBe(400);
            // Load-bearing: helmet's default COOP of same-origin would sever
            // window.opener the moment the popup returns from the
            // cross-origin consent page, silently breaking the postMessage
            // hand-off. This must hold through the full app assembly (helmet
            // runs on this very request), not just on the bare router.
            expect(res.headers["cross-origin-opener-policy"]).toBe(
                "unsafe-none",
            );
            // The route-scoped CSP (with the per-response script nonce) must
            // survive alongside the COOP relaxation.
            expect(res.headers["content-security-policy"]).toContain(
                "script-src 'nonce-",
            );
            log.mockRestore();
        });

        it("keeps helmet's default COOP on every other route", async () => {
            // Contrast probe: the relaxation must stay scoped to the popup
            // page. If it ever leaks app-wide, this fails.
            supabaseState.tables.user_profiles = {
                data: profileRow(),
                error: null,
            };

            const res = await request(app).get("/user/profile").set(...AUTH);

            expect(res.headers["cross-origin-opener-policy"]).toBe(
                "same-origin",
            );
        });

        it("keeps a </script> breakout in ?error= out of the popup page", async () => {
            const log = vi
                .spyOn(console, "error")
                .mockImplementation(() => undefined);

            // ?error= is attacker-controllable and reaches this route's error
            // path. The failure detail shown to the user is a fixed string
            // (the raw error only goes to the server log), and the popup's
            // JSON literal additionally escapes "<" as \u003c — so a
            // </script><script>… payload can neither be reflected nor close
            // the legitimate script element.
            const res = await request(app)
                .get(
                    "/user/mcp-connectors/oauth/finish?error=" +
                        encodeURIComponent("</script><script>evil()</script>"),
                )
                .set(...AUTH);

            expect(res.status).toBe(400);
            expect(res.text).not.toContain("evil()");
            // The only </script> left is the page's own closing tag.
            expect(res.text).not.toContain("</script><script");
            expect(res.text.match(/<\/script>/g)).toHaveLength(1);
            log.mockRestore();
        });
    });

    // ── PATCH /user/security/mfa-login (factor-gated, MFA-guarded) ────────
    describe("PATCH /user/security/mfa-login", () => {
        it("returns 400 when enabling without a verified TOTP factor", async () => {
            supabaseState.adminGetUserById = {
                data: { user: { id: "u1", factors: [] } },
                error: null,
            };

            const res = await request(app)
                .patch("/user/security/mfa-login")
                .set(...AUTH)
                .send({ enabled: true });

            expect(res.status).toBe(400);
            expect(res.body.detail).toContain("authenticator app");
        });

        it("enables MFA-on-login when a verified TOTP factor exists", async () => {
            supabaseState.adminGetUserById = {
                data: {
                    user: {
                        id: "u1",
                        factors: [{ factor_type: "totp", status: "verified" }],
                    },
                },
                error: null,
            };
            supabaseState.tables.user_profiles = {
                data: profileRow({ mfa_on_login: true }),
                error: null,
            };

            const res = await request(app)
                .patch("/user/security/mfa-login")
                .set(...AUTH)
                .send({ enabled: true });

            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ mfaOnLogin: true });
        });

        it("returns 400 on a non-boolean enabled field", async () => {
            const res = await request(app)
                .patch("/user/security/mfa-login")
                .set(...AUTH)
                .send({ enabled: "yes" });

            expect(res.status).toBe(400);
        });

        it("is rejected with 403 when MFA is unsatisfied", async () => {
            requireMfaIfEnrolled.mockImplementation(rejectMfa);

            const res = await request(app)
                .patch("/user/security/mfa-login")
                .set(...AUTH)
                .send({ enabled: false });

            expect(res.status).toBe(403);
            expect(res.body.code).toBe("mfa_verification_required");
        });
    });
});
