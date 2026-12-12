import { describe, expect, it } from "vitest";
import { createSkill, updateSkill } from "../skills.crud";
import { scriptedDb } from "../../../__tests__/helpers/scriptedDb";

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
            visibility: "private",
        });
        // Belonging to an organization is not being shared with it.
        expect(result).toMatchObject({
            ok: true,
            skill: { access_scope: "private" },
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

    it("stops an editor changing who can open it, while still letting them edit", async () => {
        // On a public skill a plain member is an Editor: the content is
        // theirs to change, the audience is not.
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
                body: { metadata: { title: "Renamed" } },
            }),
        ).resolves.toMatchObject({ ok: true });
        allowed.done();
    });

    it("hides a private skill from a member it was not shared with", async () => {
        const fake = scriptedDb([
            { table: "skills", data: { ...skillRow, visibility: "private" } },
            { table: "skills", data: { ...skillRow, visibility: "private" } },
            { table: "org_members", data: { role: "admin" } },
            { table: "skill_org_access_overrides", data: null },
            { rpc: "org_private_access_role", data: null },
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
