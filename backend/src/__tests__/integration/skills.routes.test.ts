import { describe, it, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import {
    supabaseState,
    resetSupabaseState,
    mockSupabase,
} from "../helpers/supabaseMock";

// ---------------------------------------------------------------------------
// Hoisted mock fns we want to reconfigure per-test.
// ---------------------------------------------------------------------------
const { checkProjectAccess, checkSkillAccess, deleteUserProjects, getOrgRole } = vi.hoisted(
    () => ({
        checkProjectAccess: vi.fn(),
        checkSkillAccess: vi.fn(),
        deleteUserProjects: vi.fn(),
        getOrgRole: vi.fn(),
    }),
);

// ---------------------------------------------------------------------------
// Supabase + auth stubs, shared with the other route suites via ../helpers/.
// Every suite here mounts `app`, which loads every router, so they all need the
// same fakes; see helpers/supabaseMock.ts for how `supabaseState` (seeded in
// beforeEach below) drives the responses.
//
// `vi.mock` factories are hoisted above the imports, so they cannot close over
// a top-level import binding — they pull the helper in dynamically instead. The
// explicit ".js" is what TypeScript's node16 module resolution requires of a
// dynamic (ECMAScript) import; Vite resolves it back to the .ts source, and
// both specifiers resolve to the same module instance as the static import
// above, so the state object the tests mutate is the one the stub reads.
// ---------------------------------------------------------------------------
vi.mock("../../lib/supabase", async () => {
    const { mockSupabase } = await import("../helpers/supabaseMock.js");
    return { createServerSupabase: vi.fn(() => mockSupabase()) };
});

vi.mock("../../middleware/auth", async () => {
    const { authMock } = await import("../helpers/authMock.js");
    return authMock();
});

vi.mock("../../lib/access", async (importOriginal) => ({
    // Pure helpers (visibility parsing) come from the real module; only the
    // database-backed checks are stubbed.
    ...(await importOriginal<typeof import("../../lib/access")>()),
    checkProjectAccess: (...args: unknown[]) => checkProjectAccess(...args),
    checkSkillAccess: (...args: unknown[]) => checkSkillAccess(...args),
    ensureDocAccess: vi.fn(async () => ({ ok: true, isCreator: true })),
    createDocumentAccessChecker: (userId: string, email: string | undefined, db: Parameters<typeof ensureDocAccess>[3]) =>
      (doc: Parameters<typeof ensureDocAccess>[0]) => ensureDocAccess(doc, userId, email, db),
    ensureReviewAccess: vi.fn(async () => ({ ok: true, isCreator: true })),
    filterAccessibleDocumentIds: vi.fn(async (ids: string[]) => ids),
    listAccessibleProjectIds: vi.fn(async () => []),
    getOrgRole: (...args: unknown[]) => getOrgRole(...args),
}));

vi.mock("../../application/accounts/dataCleanup", () => ({
    deleteUserProjects: (...args: unknown[]) => deleteUserProjects(...args),
    deleteAllUserChats: vi.fn(async () => {}),
    deleteAllUserTabularReviews: vi.fn(async () => {}),
    deleteUserAccountData: vi.fn(async () => {}),
}));

vi.mock("../../lib/documentVersions", () => ({
    attachActiveVersionPaths: vi.fn(async () => {}),
    attachLatestVersionNumbers: vi.fn(async () => {}),
    contentSha256: vi.fn(() => "0".repeat(64)),
    loadActiveVersion: vi.fn(async () => null),
}));

import { app } from "../../app";
import { ensureDocAccess } from "../../lib/access";
import { createServerSupabase, type Db } from "../../lib/supabase";
import { resetEnsuredDefaultUsersForTests } from "../../lib/skillCatalog";

const AUTH = ["Authorization", "Bearer test"] as const;

function captureRpcArgs(): { args: unknown; name: string | undefined } {
    const captured: { args: unknown; name: string | undefined } = {
        args: undefined,
        name: undefined,
    };
    vi.mocked(createServerSupabase).mockImplementationOnce(() => {
        const db = mockSupabase();
        const originalRpc = db.rpc;
        db.rpc = vi.fn((name: string, args: unknown) => {
            captured.name = name;
            captured.args = args;
            return originalRpc(name, args as never);
        });
        return db as unknown as Db;
    });
    return captured;
}

describe("skills.routes", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        resetSupabaseState();
        resetEnsuredDefaultUsersForTests();
        // Default: the caller belongs to no organization.
        getOrgRole.mockResolvedValue(null);
        checkSkillAccess.mockImplementation(
            async (_skillId: string, userId: string) => {
                const skill = supabaseState.tables.skills?.data as
                    | { id: string; user_id: string | null; org_id?: string | null }
                    | null
                    | undefined;
                if (!skill) return { ok: false };
                const isCreator = skill.user_id === userId;
                if (isCreator)
                    return {
                        ok: true,
                        isCreator: true,
                        orgRole: null,
                        projectRole: "owner",
                        skill,
                    };
                if (!skill.org_id) return { ok: false };
                const orgRole = await getOrgRole(userId, skill.org_id);
                if (!orgRole) return { ok: false };
                return {
                    ok: true,
                    isCreator: false,
                    orgRole,
                    projectRole: orgRole === "admin" ? "owner" : "editor",
                    skill,
                };
            },
        );
    });

    // ── GET /skills (overview) ─────────────────────────────────────────
    describe("GET /skills", () => {
        it("returns the user's installed skills when no pagination params are present", async () => {
            supabaseState.rpc = {
                data: [
                    {
                        id: "w1",
                        title: "My skill",
                        org_id: "org-1",
                        access_scope: "organization",
                        organization_name: "Elite Law LLP",
                    },
                ],
                error: null,
            };

            const res = await request(app)
                .get("/skills?type=assistant")
                .set(...AUTH);

            expect(res.status).toBe(200);
            // Defaults are installed as user-owned database skills rather
            // than prepended from the static system catalog.
            expect(res.body.at(-1)).toMatchObject({
                id: "w1",
                is_system: false,
                org_id: "org-1",
                access_scope: "organization",
                organization_name: "Elite Law LLP",
                metadata: { title: "My skill" },
            });
        });

        it("backfills organization access when the overview RPC is stale", async () => {
            supabaseState.rpc = {
                data: [{ id: "w1", title: "Firm skill", is_owner: true }],
                error: null,
            };
            supabaseState.tables.skills = {
                data: [{ id: "w1", org_id: "org-1" }],
                error: null,
            };
            supabaseState.tables.skill_shares = {
                data: [],
                error: null,
            };
            supabaseState.tables.organizations = {
                data: [{ id: "org-1", name: "Elite Law LLP" }],
                error: null,
            };

            const res = await request(app)
                .get("/skills?type=assistant")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body.at(-1)).toMatchObject({
                id: "w1",
                org_id: "org-1",
                access_scope: "organization",
                organization_name: "Elite Law LLP",
            });
        });

        // Regression guard: the skill picker modal, the chat slash-menu
        // picker, and UseSkillModal's own independent fetch all call
        // GET /skills with no pagination params and need the exact
        // legacy response shape (system skills included) back. If this
        // ever silently switched to the paginated RPC shape by default,
        // those callers would start seeing a truncated, system-skill-free
        // list with no error.
        it("calls the legacy 3-arg RPC shape when no pagination params are present", async () => {
            const captured = captureRpcArgs();
            supabaseState.rpc = { data: [], error: null };

      await request(app)
        .get("/skills?type=tabular")
        .set(...AUTH);

            expect(captured.name).toBe("get_skills_overview");
            expect(captured.args).toEqual({
                p_user_id: "u1",
                p_user_email: "u1@test.local",
                p_type: "tabular",
            });
        });

        it("calls the paginated RPC shape with every filter parsed once any pagination param is present, and omits system skills", async () => {
            const captured = captureRpcArgs();
            supabaseState.rpc = { data: [], error: null };

            const res = await request(app)
                .get(
                    "/skills?limit=10&scope=owned&sort_key=name&sort_direction=asc" +
                        "&search=nda&practice=Litigation&language=English&jurisdiction=NSW",
                )
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual([]);
            expect(captured.name).toBe("get_skills_overview");
            expect(captured.args).toEqual({
                p_user_id: "u1",
                p_user_email: "u1@test.local",
                p_type: null,
                p_scope: "owned",
                p_limit: 10,
                p_offset: 0,
                p_search_term: "nda",
                p_sort_key: "name",
                p_sort_direction: "asc",
                p_practice: "Litigation",
                p_language: "English",
                p_jurisdiction: "NSW",
            });
        });

        it("returns 500 with detail when the RPC errors", async () => {
            supabaseState.rpc = { data: null, error: { message: "boom" } };

      const res = await request(app)
        .get("/skills?type=assistant")
        .set(...AUTH);

            expect(res.status).toBe(500);
            expect(res.body.detail).toBe("Something went wrong. Please try again.");
        });
    });

    // ── GET /skills/system ──────────────────────────────────────────────
    describe("GET /skills/system", () => {
        it("returns catalog skills in the legacy system response shape", async () => {
            supabaseState.tables.mike_skills = {
                data: [
                    {
                        id: "catalog-1",
                        skill_key: "proofread",
                        distribution: "default",
                        version: "1.0.0",
                        title: "Proofread",
                        description: "Proofread a document.",
                        type: "assistant",
                        prompt_md: "# Proofread",
                        columns_config: null,
                        contributors: [],
                        language: "English",
                        practice: "General Transactions",
                        jurisdictions: ["General"],
                        pack_key: null,
                        pack_title: null,
                        pack_description: null,
                        pack_version: null,
                        source_commit: "a".repeat(40),
                        content_hash: "b".repeat(64),
                        active: true,
                        created_at: "2026-08-23T00:00:00.000Z",
                        updated_at: "2026-08-23T00:00:00.000Z",
                    },
                ],
                error: null,
            };
            const res = await request(app)
                .get("/skills/system?type=assistant")
                .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual([
                expect.objectContaining({
                    id: "builtin-proofread",
                    is_system: true,
                    metadata: expect.objectContaining({
                        type: "assistant",
                        title: "Proofread",
                    }),
                }),
            ]);
            expect(createServerSupabase).toHaveBeenCalled();
        });
    });

    it("keeps instructions and tabular columns in workspace-only picker responses", async () => {
        const skill = { id: "w1", user_id: "u1", org_id: null, access_scope: "private", title: "Scoped template", type: "tabular", prompt_md: "Full instructions", columns_config: [{ index: 0, name: "Clause", prompt: "Find clause" }] };
        checkSkillAccess.mockResolvedValue({ ok: true, skill });
        const overview = vi.fn(async (_name: string, args: Record<string, unknown>) => ({ data: args.p_offset === 0 ? [skill] : [], error: null }));
        vi.mocked(createServerSupabase).mockImplementationOnce(() => {
            const db = mockSupabase();
            db.rpc = vi.fn((name: string, args: Record<string, unknown>) => name === "get_skills_overview" ? overview(name, args) : Promise.resolve({ data: null, error: null })) as typeof db.rpc;
            return db as unknown as Db;
        });
        const res = await request(app).get("/skills?workspace=personal&type=tabular").set(...AUTH);
        expect(res.status).toBe(200);
        expect(res.body).toEqual([expect.objectContaining({ skill_md: skill.prompt_md, columns_config: skill.columns_config })]);
        expect(overview.mock.calls[0][1]).toMatchObject({ p_workspace: "personal", p_type: "tabular" });
    });

    // ── GET /skills/ids (select-all-matching support) ──────────────────
    describe("GET /skills/ids", () => {
        it("pages through the RPC until an empty page is returned", async () => {
            const rpcMock = vi
                .fn()
                .mockResolvedValueOnce({ data: 0, error: null })
                .mockResolvedValueOnce({
                    data: [{ id: "w1", user_id: "u1" }],
                    error: null,
                })
                .mockResolvedValueOnce({ data: [], error: null });
            vi.mocked(createServerSupabase).mockImplementationOnce(() => {
                const db = mockSupabase();
                db.rpc = rpcMock;
                return db as unknown as Db;
            });

      const res = await request(app)
        .get("/skills/ids")
        .set(...AUTH);

            expect(res.status).toBe(200);
            expect(res.body).toEqual([{ id: "w1", user_id: "u1" }]);
            expect(rpcMock).toHaveBeenCalledTimes(3);
            expect(rpcMock.mock.calls[0][0]).toBe(
                "install_missing_default_skills",
            );
            expect(rpcMock.mock.calls[1][0]).toBe("get_skill_ids_overview");
        });

        it("returns 500 with detail when the RPC errors", async () => {
            supabaseState.rpc = { data: null, error: { message: "boom" } };

      const res = await request(app)
        .get("/skills/ids")
        .set(...AUTH);

            expect(res.status).toBe(500);
            expect(res.body.detail).toBe("Something went wrong. Please try again.");
        });
    });

  describe("GET /skills/filter-options", () => {
    it("passes type and scope to the facet RPC", async () => {
      const captured = captureRpcArgs();
      supabaseState.rpc = {
        data: [
          {
            practices: ["Disputes"],
            languages: ["English"],
            jurisdictions: ["Singapore"],
          },
        ],
        error: null,
      };

      const res = await request(app)
        .get("/skills/filter-options?type=assistant&scope=shared")
        .set(...AUTH);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        practices: ["Disputes"],
        languages: ["English"],
        jurisdictions: ["Singapore"],
      });
      expect(captured.name).toBe("get_skill_filter_options");
      expect(captured.args).toEqual({
        p_user_id: "u1",
        p_user_email: "u1@test.local",
        p_type: "assistant",
        p_scope: "shared",
      });
    });
  });

  describe("POST /skills/:skillId/assets/from-documents", () => {
    it("rejects an empty saved-file selection", async () => {
      const res = await request(app)
        .post("/skills/skill-1/assets/from-documents")
        .set(...AUTH)
        .send({ document_ids: [] });

      expect(res.status).toBe(400);
      expect(res.body.detail).toContain("between 1 and 50");
      expect(createServerSupabase).not.toHaveBeenCalled();
    });

    it("does not allow assets on a tabular skill", async () => {
      supabaseState.tables.skills = {
        data: {
          id: "skill-1",
          user_id: "u1",
          type: "tabular",
        },
        error: null,
      };

      const res = await request(app)
        .post("/skills/skill-1/assets/from-documents")
        .set(...AUTH)
        .send({ document_ids: ["document-1"] });

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        detail: "Assets are only available for assistant skills",
      });
    });
  });

  // ── Organization skills ────────────────────────────────────────────
  // Before this, org skills were write-dead: POST hardcoded org_id null so
  // no API call could create one, and the org arm of the list RPC reported
  // allow_edit false so even an org admin could not change one that already
  // existed. The only way to get an org skill at all was the account
  // -deletion detach path — a firm's shared skill that nobody could make
  // and nobody could edit.
  describe("organization skills", () => {
    const create = (body: Record<string, unknown>) =>
      request(app)
        .post("/skills")
        .set(...AUTH)
        .send({
          metadata: { title: "Firm playbook", type: "assistant" },
          ...body,
        });

    it("files a skill under an organization the caller belongs to", async () => {
      getOrgRole.mockResolvedValue("member");
      supabaseState.tables.skills = {
        data: { id: "w-org", user_id: "u1", org_id: "org-1" },
        error: null,
      };

      const res = await create({ org_id: "org-1" });

      expect(res.status).toBe(201);
      // It belongs to the organization, but is private until shared.
      expect(res.body).toMatchObject({
        org_id: "org-1",
        access_scope: "private",
        organization_name: null,
      });
      expect(
        supabaseState.inserts.find((i) => i.table === "skills")?.payload,
      ).toMatchObject({
        org_id: "org-1",
        user_id: "u1",
        visibility: "private",
      });
    });

    it("opens a new organization skill to everyone when asked", async () => {
      getOrgRole.mockResolvedValue("member");
      supabaseState.tables.skills = {
        data: {
          id: "w-org",
          user_id: "u1",
          org_id: "org-1",
          visibility: "organization",
        },
        error: null,
      };

      const res = await create({ org_id: "org-1", visibility: "organization" });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ access_scope: "organization" });
      expect(
        supabaseState.inserts.find((i) => i.table === "skills")?.payload,
      ).toMatchObject({ visibility: "organization" });
    });

    it("400s an attempt to open a personal skill to an organization", async () => {
      const res = await create({ visibility: "organization" });

      expect(res.status).toBe(400);
      expect(supabaseState.inserts).toEqual([]);
    });

    it("400s an org the caller does not belong to, and writes nothing", async () => {
      getOrgRole.mockResolvedValue(null);

      const res = await create({ org_id: "org-elsewhere" });

      expect(res.status).toBe(400);
      expect(res.body.detail).toBe(
        "You are not a member of that organization.",
      );
      expect(supabaseState.inserts).toEqual([]);
    });

    it("keeps a skill personal when no org is named", async () => {
      supabaseState.tables.skills = {
        data: { id: "w1", user_id: "u1", org_id: null },
        error: null,
      };

      const res = await create({});

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        org_id: null,
        access_scope: "private",
        organization_name: null,
      });
      expect(
        supabaseState.inserts.find((i) => i.table === "skills")?.payload,
      ).toMatchObject({ org_id: null });
    });

    it("lets a colleague in the same org edit an org skill", async () => {
      // The skill belongs to the organization, not to whoever drafted it.
      // Both org roles sit at member or above on the ladder, where editing
      // content is a member capability.
      supabaseState.tables.skills = {
        data: {
          id: "w-org",
          user_id: "someone-else",
          org_id: "org-1",
          title: "Firm playbook",
        },
        error: null,
      };
      supabaseState.tables.skill_shares = { data: null, error: null };
      getOrgRole.mockResolvedValue("member");

      const res = await request(app)
        .patch("/skills/w-org")
        .set(...AUTH)
        .send({ metadata: { title: "Firm playbook v2" } });

      expect(res.status).toBe(200);
      // Editable, but not owned: share and delete stay with the creator.
      expect(res.body.allow_edit).toBe(true);
      expect(res.body.is_owner).toBe(false);
    });

    it("still refuses an org skill to somebody outside the org", async () => {
      supabaseState.tables.skills = {
        data: { id: "w-org", user_id: "someone-else", org_id: "org-1" },
        error: null,
      };
      supabaseState.tables.skill_shares = { data: null, error: null };
      getOrgRole.mockResolvedValue(null);

      const res = await request(app)
        .patch("/skills/w-org")
        .set(...AUTH)
        .send({ metadata: { title: "Nope" } });

      expect(res.status).toBe(404);
    });
  });

  describe("skill direct grants", () => {
    // Who may be given a skill, and whose role may be taken back, is decided
    // by share_skill and unshare_skill for both access modes
    // (modeParitySkills.supabase.test.ts). The routes hand them the request
    // and map what they answer.
    const SKILL = "11111111-1111-4111-8111-111111111111";
    const SHARE = "22222222-2222-4222-8222-222222222222";
    const share = (body: Record<string, unknown>, skillId = SKILL) =>
      request(app).post(`/skills/${skillId}/share`).set(...AUTH).send(body);
    const revoke = (shareId = SHARE, skillId = SKILL) =>
      request(app).delete(`/skills/${skillId}/shares/${shareId}`).set(...AUTH);
    const calls = (fn: string) => supabaseState.rpcCalls.filter((call) => call.fn === fn);

    it("hands a normalized batch to share_skill once", async () => {
      supabaseState.rpc = { data: null, error: null };
      const res = await share({ emails: [" Colleague@Firm.test", "colleague@firm.test", "b@firm.test"], role: "editor" });
      expect(res.status).toBe(204);
      expect(calls("share_skill")).toEqual([
        {
          fn: "share_skill",
          args: expect.objectContaining({
            p_skill_id: SKILL,
            p_user_id: "u1",
            p_emails: ["colleague@firm.test", "b@firm.test"],
            p_role: "editor",
          }),
        },
      ]);
      expect(supabaseState.operations.filter((op) => op.startsWith("from:"))).toEqual([]);
    });

    it.each([
      "future@firm.test does not belong to a Mike user.",
      "This member hasn't confirmed their email address yet, so they can't be given access",
    ])("answers 400 with the function's sentence: %s", async (message) => {
      supabaseState.rpc = { data: null, error: { code: "22023", message } };
      const res = await share({ emails: ["future@firm.test"], role: "viewer" });
      expect(res.status).toBe(400);
      expect(res.body.detail).toBe(message);
    });

    it("refuses the caller's own address before asking the database", async () => {
      const res = await share({ emails: ["U1@test.local"], role: "viewer" });
      expect(res.status).toBe(400);
      expect(res.body.detail).toBe("You cannot share a skill with yourself.");
      expect(calls("share_skill")).toEqual([]);
    });

    it("is 404 for a skill the caller does not own, and for an id that is not one", async () => {
      supabaseState.rpc = { data: null, error: { code: "P0002", message: "Skill not found" } };
      expect((await share({ emails: ["b@firm.test"], role: "viewer" })).status).toBe(404);
      expect((await share({ emails: ["b@firm.test"], role: "viewer" }, "w-personal")).status).toBe(404);
      expect(calls("share_skill")).toHaveLength(1);
    });

    it("answers a fixed 500 when the function fails", async () => {
      supabaseState.rpc = { data: null, error: { code: "08006", message: "trigger refused" } };
      const res = await share({ emails: ["b@firm.test"], role: "viewer" });
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain("trigger refused");
    });

    describe("DELETE /skills/:skillId/shares/:shareId", () => {
      it("returns 204 when the function removed the grant", async () => {
        supabaseState.rpc = { data: true, error: null };
        expect((await revoke()).status).toBe(204);
        expect(calls("unshare_skill")).toEqual([
          { fn: "unshare_skill", args: expect.objectContaining({ p_skill_id: SKILL, p_share_id: SHARE, p_user_id: "u1" }) },
        ]);
      });

      // A false 204 made the client drop the row while the person kept access.
      it("returns 404 when the share id matched nothing", async () => {
        supabaseState.rpc = { data: false, error: null };
        supabaseState.tables.skills = { data: { org_id: null }, error: null };
        const res = await revoke();
        expect(res.status).toBe(404);
        expect(res.body.detail).toBe("Access grant not found");
        expect((await revoke("not-an-id")).body.detail).toBe("Access grant not found");
      });

      it("names an organization's missing role an override", async () => {
        supabaseState.rpc = { data: false, error: null };
        supabaseState.tables.skills = { data: { org_id: "org-1" }, error: null };
        expect((await revoke()).body.detail).toBe("Access override not found");
      });

      it("answers 400 when the role may not be taken back, and 500 for a failed delete", async () => {
        const message = "This member hasn't confirmed their email address yet, so they can't be given access";
        supabaseState.rpc = { data: null, error: { code: "22023", message } };
        const refused = await revoke();
        expect([refused.status, refused.body.detail]).toEqual([400, message]);
        supabaseState.rpc = { data: null, error: { code: "08006", message: "boom" } };
        expect((await revoke()).status).toBe(500);
      });
    });
  });

  describe("organization skill Owner operations", () => {
    const detached = {
      id: "w-orphan",
      user_id: null,
      org_id: "org-1",
      title: "Orphaned firm playbook",
    };

    function captureSkillQueries() {
      const queries: { table: string; q: Record<string, unknown> }[] = [];
      vi.mocked(createServerSupabase).mockImplementationOnce(() => {
        const db = mockSupabase();
        const originalFrom = db.from;
        db.from = vi.fn((table: string) => {
          const q = originalFrom(table);
          queries.push({ table, q: q as Record<string, unknown> });
          return q;
        });
        return db as unknown as ReturnType<typeof createServerSupabase>;
      });
      return queries;
    }

    it("lets an org admin delete a skill whose creator's account is gone", async () => {
      supabaseState.tables.skills = { data: detached, error: null };
      supabaseState.tables.skill_reference_documents = {
        data: [],
        error: null,
      };
      getOrgRole.mockResolvedValue("admin");
      const queries = captureSkillQueries();

      const res = await request(app)
        .delete("/skills/w-orphan")
        .set(...AUTH);

      expect(res.status).toBe(204);
      expect(getOrgRole).toHaveBeenCalledWith("u1", "org-1");
      // The delete must be keyed by id alone: nothing can match a NULL
      // creator, so any user_id filter would turn this into a silent no-op.
      for (const { table, q } of queries) {
        if (table !== "skills") continue;
        const eq = q.eq as ReturnType<typeof vi.fn>;
        const columns = eq.mock.calls.map((c) => c[0]);
        expect(columns).not.toContain("user_id");
      }
    });

    it("does not extend Owner operations to org Members", async () => {
      supabaseState.tables.skills = { data: detached, error: null };
      getOrgRole.mockResolvedValue("member");

      const res = await request(app)
        .delete("/skills/w-orphan")
        .set(...AUTH);

      expect(res.status).toBe(404);
    });

    it("lets an org Admin manage a skill with a living creator", async () => {
      supabaseState.tables.skills = {
        data: { ...detached, user_id: "someone-else" },
        error: null,
      };
      getOrgRole.mockResolvedValue("admin");

      const res = await request(app)
        .delete("/skills/w-orphan")
        .set(...AUTH);

      expect(res.status).toBe(204);
    });

    it("applies the same Owner rule to the sharing surface", async () => {
      supabaseState.tables.skills = { data: detached, error: null };
      supabaseState.tables.skill_shares = { data: [], error: null };
      getOrgRole.mockResolvedValue("admin");

      const res = await request(app)
        .get("/skills/w-orphan/shares")
        .set(...AUTH);

      expect(res.status).toBe(200);
      expect(res.body).toEqual([]);
    });

    it("keeps the sharing surface closed to org members", async () => {
      supabaseState.tables.skills = { data: detached, error: null };
      getOrgRole.mockResolvedValue("member");

      const res = await request(app)
        .get("/skills/w-orphan/shares")
        .set(...AUTH);

      expect(res.status).toBe(404);
    });
  });
  // ── POST /skills/:skillId/assets/from-documents ─────────────────
  // ensureDocAccess resolves a document through its project, then its
  // skill, then its ORG. A row selected without org_id therefore looks
  // container-less and is refused — so every organization-library file was
  // unattachable, answering "One or more files could not be found" for a
  // file the caller is looking straight at.
  describe("POST /skills/:skillId/assets/from-documents", () => {
    const DOC_ID = "55555555-5555-4555-8555-555555555555";

    /**
     * PROJECTS the row to the columns the caller selected, which is what
     * makes a missing column in the select string observable at all. The
     * shared stub hands back whole rows regardless of `.select()`, so under
     * it this bug is invisible.
     */
    function projectingDb(row: Record<string, unknown>) {
      const selects: Record<string, string> = {};
      const build = (table: string, resolve: () => unknown) => {
        let columns = "*";
        const b: Record<string, unknown> = {};
        for (const method of ["eq", "in", "is", "order", "limit"])
          b[method] = () => b;
        b.select = (value?: string) => {
          columns = value ?? "*";
          selects[table] = columns;
          return b;
        };
        const project = (value: unknown) => {
          if (columns === "*" || !value || typeof value !== "object")
            return value;
          const wanted = columns.split(",").map((column) => column.trim());
          return Object.fromEntries(
            Object.entries(value as Record<string, unknown>).filter(
              ([column]) => wanted.includes(column),
            ),
          );
        };
        const settle = () => {
          const value = resolve();
          return {
            data: Array.isArray(value) ? value.map(project) : project(value),
            error: null,
          };
        };
        b.single = () => Promise.resolve(settle());
        b.maybeSingle = b.single;
        b.then = (onResolve: (v: unknown) => unknown) =>
          Promise.resolve(settle()).then(onResolve);
        return b;
      };
      const db = {
        from: (table: string) => {
          if (table === "skills")
            return build(table, () => ({
              id: "w-org",
              user_id: "u1",
              org_id: "org-1",
              type: "assistant",
            }));
          if (table === "documents") return build(table, () => [row]);
          return build(table, () => []);
        },
        rpc: () => Promise.resolve({ data: null, error: null }),
        auth: {
          getUser: () =>
            Promise.resolve({ data: { user: { id: "u1" } }, error: null }),
        },
      } as unknown as ReturnType<typeof createServerSupabase>;
      return { db, selects };
    }

    it("selects org_id, so an org-library file attaches", async () => {
      supabaseState.tables.skills = {
        data: { id: "w-org", user_id: "u1", org_id: "org-1", type: "assistant" },
        error: null,
      };
      // Mirrors the real fall-through: a row with no project, no skill and
      // no org has no container to grant access, so it is refused.
      vi.mocked(ensureDocAccess).mockImplementation(
        (async (document: unknown) => ({
          ok: Boolean(
            (document as Record<string, unknown>).project_id ??
              (document as Record<string, unknown>).skill_id ??
              (document as Record<string, unknown>).org_id,
          ),
        })) as unknown as typeof ensureDocAccess,
      );
      const { db, selects } = projectingDb({
        id: DOC_ID,
        user_id: "u2",
        project_id: null,
        skill_id: null,
        // Filed straight in the organization's library.
        org_id: "org-1",
        current_version_id: null,
      });
      vi.mocked(createServerSupabase).mockImplementationOnce(() => db);

      const res = await request(app)
        .post("/skills/w-org/assets/from-documents")
        .set(...AUTH)
        .send({ document_ids: [DOC_ID] });

      // Past the access gate. (409 because the fixture has no ready version,
      // which is a later guard entirely — the point is that it is no longer
      // "could not be found".)
      expect(res.status).toBe(409);
      expect(res.body.detail).toBe("One or more files are not ready");
      expect(selects.documents).toContain("org_id");
      expect(selects.documents).toContain("skill_id");
    });

    it("refuses a file from another workspace, however readable", async () => {
      supabaseState.tables.skills = {
        data: { id: "w-org", user_id: "u1", org_id: "org-1", type: "assistant" },
        error: null,
      };
      vi.mocked(ensureDocAccess).mockResolvedValue({
        ok: true,
      } as unknown as Awaited<ReturnType<typeof ensureDocAccess>>);
      const { db } = projectingDb({
        id: DOC_ID,
        user_id: "u1",
        project_id: null,
        skill_id: null,
        // The caller's own, filed in Personal.
        org_id: null,
        current_version_id: "v1",
      });
      vi.mocked(createServerSupabase).mockImplementationOnce(() => db);

      const res = await request(app)
        .post("/skills/w-org/assets/from-documents")
        .set(...AUTH)
        .send({ document_ids: [DOC_ID] });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe("document_workspace_mismatch");
    });
  });
});
