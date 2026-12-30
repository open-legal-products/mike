import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbJobsRpc } from "../../../__tests__/helpers/enqueueJobRpc";
import * as storage from "../../../lib/storage";
import { copyDocumentsToSkillAssets } from "../skills.assets";
import { createSkill, updateSkill } from "../skills.crud";
import { listSkills } from "../skills.listing";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";
import { tableDb } from "../../../__tests__/helpers/tableDb";

// An organization's skill is private until its creator shares it or opens
// it to the whole organization. A personal skill can never be opened to
// one. These pin the create and update halves of that setting.

const ORG = "org-1";
const base = { userId: "u1", title: "Disclosure", type: "assistant" as const };
const inserted = (overrides: Record<string, unknown> = {}) => ({
    id: "w1",
    user_id: "u1",
    title: "Disclosure",
    type: "assistant",
    ...overrides,
});

describe("createSkill visibility", () => {
    it("treats a Markdown import as a template even in the creator's private workspace", async () => {
        const fake = scriptedDb([
            { table: "skills", op: "insert", data: inserted({ visibility: "private" }) },
        ]);
        const result = await createSkill(fake.db, { ...base, skill_md: "# Imported steps" });
        expect(result.ok).toBe(true);
        expect(fake.calls[0].payload).toMatchObject({
            prompt_md: "# Imported steps",
            creator_authored: false,
            visibility: "private",
        });
        fake.done();
    });

    it("creates an organization's skill private by default", async () => {
        const fake = scriptedDb([
            { table: "org_members", data: { role: "member" } },
            { table: "organizations", data: { kind: "team" } },
            {
                table: "skills",
                op: "insert",
                data: inserted({ org_id: ORG, visibility: "private" }),
            },
        ]);
        const result = await createSkill(fake.db, { ...base, org_id: ORG });

        expect(fake.calls[2].payload).toMatchObject({
            org_id: ORG,
            creator_authored: true,
            visibility: "private",
        });
        // Belonging to an organization is not being shared with it.
        expect(result).toMatchObject({
            ok: true,
            skill: { access_scope: "private", allow_publish: true },
        });
        fake.done();
    });

    it("opens it to the organization when its creator asks", async () => {
        const fake = scriptedDb([
            { table: "org_members", data: { role: "member" } },
            { table: "organizations", data: { kind: "team" } },
            {
                table: "skills",
                op: "insert",
                data: inserted({ org_id: ORG, visibility: "organization" }),
            },
        ]);
        const result = await createSkill(fake.db, {
            ...base,
            org_id: ORG,
            visibility: "organization",
        });

        expect(fake.calls[2].payload).toMatchObject({
            visibility: "organization",
        });
        expect(result).toMatchObject({
            ok: true,
            skill: { access_scope: "organization" },
        });
        fake.done();
    });

    it("refuses to open a personal skill to an organization, before writing anything", async () => {
        const fake = scriptedDb([]);
        await expect(
            createSkill(fake.db, { ...base, visibility: "organization" }),
        ).resolves.toMatchObject({ ok: false, kind: "validation" });
        fake.done();
    });

    it("refuses the caller's own personal organization named by id, before writing anything", async () => {
        // Personal work is made by naming no organization. The organization
        // behind it answers as one the caller is not in.
        const fake = scriptedDb([
            { table: "org_members", data: { role: "owner" } },
            { table: "organizations", data: { kind: "personal" } },
        ]);
        await expect(
            createSkill(fake.db, { ...base, org_id: ORG }),
        ).resolves.toEqual({
            ok: false,
            kind: "validation",
            detail: "You are not a member of that organization.",
        });
        fake.done();
    });

    it("refuses a visibility that is not one of the two", async () => {
        const fake = scriptedDb([
            { table: "org_members", data: { role: "member" } },
            { table: "organizations", data: { kind: "team" } },
        ]);
        await expect(
            createSkill(fake.db, {
                ...base,
                org_id: ORG,
                visibility: "everyone",
            }),
        ).resolves.toMatchObject({ ok: false, kind: "validation" });
        fake.done();
    });
});

it("reports the effective content permission to clients editing directly from the picker", async () => {
    const published = {
        org_id: ORG, organization_name: "Firm", access_scope: "organization",
        allow_edit: true, user_id: "another",
    };
    const fake = scriptedDb([
        { rpc: "get_skills_overview", data: [
            { ...published, id: "public" },
            { ...published, id: "own", user_id: "u1" },
            { ...published, id: "admin", org_id: "other" },
            { ...published, id: "viewer", org_id: "other", allow_edit: false },
        ] },
        { table: "active_org_members", data: [
            { org_id: ORG, role: "member" },
            { org_id: "other", role: "admin" },
        ] },
        { table: "default_skill_installations", data: [] },
    ]);
    await expect(listSkills(fake.db, { userId: "u1", userEmail: undefined, type: null }))
        .resolves.toMatchObject({ ok: true, data: [
            { id: "public", allow_edit: false },
            { id: "own", allow_edit: true },
            { id: "admin", allow_edit: true },
            { id: "viewer", allow_edit: false },
        ] });
    fake.done();
});

describe("updateSkill visibility", () => {
    // The skill row, then the access check's own read of it, then the
    // caller's membership and (for a non-owner) their override.
    const skillRow = {
        id: "w1",
        user_id: "author",
        org_id: ORG,
        visibility: "organization",
        title: "Disclosure",
        type: "assistant",
    };

    it("lets an owner of the skill make it private", async () => {
        const fake = scriptedDb([
            { table: "skills", data: skillRow },
            { table: "skills", data: skillRow },
            { table: "org_members", data: { role: "owner" } },
            {
                table: "skills",
                op: "update",
                data: { ...skillRow, visibility: "private" },
            },
        ]);
        const result = await updateSkill(fake.db, {
            skillId: "w1",
            userId: "principal",
            userEmail: "principal@firm.example",
            body: { visibility: "private" },
        });

        expect(result).toMatchObject({ ok: true });
        expect(fake.calls[3].payload).toEqual({ visibility: "private" });
        fake.done();
    });

    it("allows a member to edit metadata but not visibility", async () => {
        const steps = [
            { table: "skills", data: skillRow },
            { table: "skills", data: skillRow },
            { table: "org_members", data: { role: "member" } },
            { table: "skill_org_access_overrides", data: null },
        ];
        const refused = scriptedDb(steps);
        await expect(
            updateSkill(refused.db, {
                skillId: "w1",
                userId: "colleague",
                userEmail: "colleague@firm.example",
                body: { visibility: "private" },
            }),
        ).resolves.toMatchObject({ ok: false, kind: "forbidden" });
        refused.done();

        const allowed = scriptedDb([
            ...steps,
            { table: "skills", op: "update", data: skillRow },
        ]);
        await expect(
            updateSkill(allowed.db, {
                skillId: "w1",
                userId: "colleague",
                userEmail: "colleague@firm.example",
                body: { metadata: { practice: "Disputes" } },
            }),
        ).resolves.toMatchObject({ ok: true });
        allowed.done();
    });

    const colleague = {
        skillId: "w1",
        userId: "colleague",
        userEmail: "colleague@firm.example",
    };
    const memberSteps = (row: Record<string, unknown>, override: string | null = null) => [
        { table: "skills", data: row },
        { table: "skills", data: row },
        { table: "org_members", data: { role: "member" } },
        { table: "skill_org_access_overrides", data: override ? { role: override } : null },
    ];

    describe("saved document copies", () => {
        beforeEach(() => {
            const copy = vi.spyOn(storage, "copyFile").mockResolvedValue(undefined);
            return () => copy.mockRestore();
        });
        const params = { ...colleague, documentIds: ["doc"] };
        function copyFixture() {
            const fake = tableDb({
                skills: [{ ...skillRow, visibility: "private" }],
                organizations: [{ id: ORG, kind: "team" }],
                org_members: [{ org_id: ORG, user_id: colleague.userId, role: "member" }],
                skill_org_access_overrides: [{
                    skill_id: skillRow.id, org_id: ORG, user_id: colleague.userId, role: "editor",
                }],
                documents: [{ id: "doc", user_id: colleague.userId, org_id: ORG, current_version_id: "v1" }],
                document_versions: [{
                    id: "v1", document_id: "doc", filename: "report.docx", file_type: "docx",
                    storage_path: "source/report.docx", pdf_storage_path: "source/report.pdf",
                }],
            });
            const jobs = dbJobsRpc(fake.tables);
            Object.assign(fake.db, {
                rpc: vi.fn(async (name: string, args: unknown) => jobs(name, args) ?? { error: null }),
            });
            return fake;
        }

        it("files the new asset in the skill's organization", async () => {
            const { db } = copyFixture();
            await expect(copyDocumentsToSkillAssets(db, params)).resolves.toMatchObject({
                ok: true,
                assets: [{ skill_id: skillRow.id, org_id: ORG, library_kind: "skill_asset" }],
            });
        });

        it("discards the copies if the skill was published during transfer", async () => {
            const { db, tables } = copyFixture();
            const copy = vi.mocked(storage.copyFile);
            copy.mockImplementationOnce(async () => {
                tables.skills[0].visibility = "organization";
            });
            await expect(copyDocumentsToSkillAssets(db, params))
                .resolves.toEqual({ ok: false, kind: "not_editable" });
            expect(copy).toHaveBeenCalledTimes(2);
            expect(tables.documents).toHaveLength(1);
            // Only the cleanup job is queued: nothing is published.
            expect(vi.mocked(db.rpc).mock.calls.map(([name]) => name)).toEqual(["enqueue_job"]);
            expect(tables.db_jobs).toMatchObject([{
                kind: "storage.cleanup",
                payload: { keys: copy.mock.calls.map(([, target]) => target) },
            }]);
        });
    });

    it.each([
        { skill_md: "Revised instructions" },
        { metadata: { title: "Renamed" } },
        { columns_config: [{ name: "Changed column" }] },
    ])("refuses a member changing a published skill's model inputs %o", async (body) => {
        const fake = scriptedDb(memberSteps(skillRow));
        await expect(updateSkill(fake.db, { ...colleague, body }))
            .resolves.toMatchObject({ ok: false, kind: "forbidden" });
        fake.done();
    });

    it.each([
        ["organization", "private"],
        ["private", "organization"],
    ] as const)("blocks a delegated owner changing publication from %s to %s", async (from, to) => {
        const fake = scriptedDb(memberSteps({ ...skillRow, visibility: from }, "owner"));
        await expect(updateSkill(fake.db, { ...colleague, body: { visibility: to } }))
            .resolves.toMatchObject({ ok: false, kind: "forbidden" });
        fake.done();
    });

    it("keeps publication separate from a private skill owner's edit access", async () => {
        const row = { ...skillRow, visibility: "private" };
        const fake = scriptedDb([
            ...memberSteps(row, "owner"),
            { table: "skills", op: "update", data: row },
        ]);
        await expect(updateSkill(fake.db, {
            ...colleague, body: { skill_md: "Updated" },
        })).resolves.toMatchObject({
            ok: true,
            body: { is_owner: true, allow_edit: true, allow_publish: false },
        });
        fake.done();
    });

    it("answers an echo of unchanged model inputs with the skill, without a write", async () => {
        const fake = scriptedDb(memberSteps(skillRow));
        await expect(updateSkill(fake.db, {
            ...colleague, body: { metadata: { title: skillRow.title } },
        })).resolves.toMatchObject({ ok: true, body: { allow_edit: false } });
        fake.done();
    });

    it("permits unchanged model inputs in a metadata patch without writing them back", async () => {
        const row = { ...skillRow, columns_config: [{ name: "Clause", index: 0 }] };
        const fake = scriptedDb([
            ...memberSteps(row),
            { table: "skills", op: "update", data: row },
        ]);
        await expect(updateSkill(fake.db, {
            ...colleague,
            body: {
                metadata: { title: row.title, practice: "Disputes" },
                columns_config: [{ index: 0, name: "Clause" }],
            },
        })).resolves.toMatchObject({ ok: true });
        expect(fake.calls.at(-1)?.payload).toEqual({ practice: "Disputes" });
        fake.done();
    });

    it.each(["creator", "admin", "owner"])("lets a %s edit published instructions", async (actor) => {
        const fake = scriptedDb([
            { table: "skills", data: skillRow },
            { table: "skills", data: skillRow },
            { table: "org_members", data: { role: actor === "creator" ? "member" : actor } },
            ...(actor === "admin" ? [{ table: "skill_org_access_overrides", data: null }] : []),
            { table: "skills", op: "update", data: skillRow },
        ]);
        await expect(updateSkill(fake.db, {
            ...colleague,
            userId: actor === "creator" ? skillRow.user_id : colleague.userId,
            body: { skill_md: "Summarise it briefly." },
        })).resolves.toMatchObject({ ok: true });
        fake.done();
    });

    it("retains explicit editor grants on private skills", async () => {
        const row = { ...skillRow, visibility: "private" };
        const fake = scriptedDb([
            ...memberSteps(row, "editor"),
            { table: "skills", op: "update", data: row },
        ]);
        await expect(updateSkill(fake.db, {
            ...colleague, body: { skill_md: "Revised template" },
        })).resolves.toMatchObject({ ok: true });
        expect(fake.calls.at(-1)?.payload).toMatchObject({ creator_authored: false });
        fake.done();
    });

    it("lets a member publish their own private skill", async () => {
        const row = { ...skillRow, visibility: "private", user_id: colleague.userId };
        const fake = scriptedDb([
            { table: "skills", data: row },
            { table: "skills", data: row },
            { table: "org_members", data: { role: "member" } },
            { table: "skills", op: "update", data: skillRow },
        ]);
        await expect(updateSkill(fake.db, {
            ...colleague, body: { visibility: "organization", skill_md: "Updated" },
        })).resolves.toMatchObject({ ok: true });
        fake.done();
    });

    it("hides a private skill from a member it was not shared with", async () => {
        const fake = scriptedDb([
            { table: "skills", data: { ...skillRow, visibility: "private" } },
            { table: "skills", data: { ...skillRow, visibility: "private" } },
            { table: "org_members", data: { role: "admin" } },
            { table: "skill_org_access_overrides", data: null },
            { rpc: "check_org_private_content_access", data: false },
        ]);
        await expect(
            updateSkill(fake.db, {
                skillId: "w1",
                userId: "manager",
                userEmail: "manager@firm.example",
                body: { metadata: { title: "Renamed" } },
            }),
        ).resolves.toEqual({ ok: false, kind: "not_editable" });
        fake.done();
    });
});
