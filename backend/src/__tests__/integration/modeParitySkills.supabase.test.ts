import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deleteSkillShare, shareSkill, submitOpenSourceSkill } from "../../modules/skills/skills.service";
import { expectSameInBothModes, inBothModes } from "../helpers/modeParity";
import { createRlsStack, rlsStackAvailable, sql, type RlsStack, type RlsUser } from "../helpers/rlsStack";

// Skill sharing and submission answer the same with the deployment's own
// handle and as the signed-in user. Runs against a real stack.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;
const NOT_CONFIRMED = "This member hasn't confirmed their email address yet, so they can't be given access";

maybeDescribe("skills answer the same in both database access modes", () => {
    let stack: RlsStack;
    let alice: RlsUser; // creator of the personal skills
    let vic: RlsUser; // somebody to share with
    let sam: RlsUser; // stranger
    let olga: RlsUser; // organization owner
    let cora: RlsUser; // member, creator of the organization's skills
    let mia: RlsUser; // member
    let uma: RlsUser; // member whose address is not confirmed
    let teamOrg: string;
    let known: Record<string, string>;

    const rows = async (table: string, column: string, id: string) => {
        const { data, error } = await stack.admin.from(table).select("*").eq(column, id);
        if (error) throw error;
        return ((data ?? []) as Record<string, unknown>[])
            .map(({ id: _id, created_at: _created, updated_at: _updated, ...rest }) => rest)
            .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    };
    const grants = async (skillId: string) => ({
        shares: await rows("skill_shares", "skill_id", skillId),
        overrides: await rows("skill_org_access_overrides", "skill_id", skillId),
    });

    async function skill(fields: Record<string, unknown>): Promise<string> {
        const { data, error } = await stack.admin
            .from("skills")
            .insert({ type: "assistant", title: "Parity", prompt_md: "Instructions", ...fields })
            .select("id")
            .single();
        if (error || !data) throw error ?? new Error("seed failed");
        return data.id as string;
    }
    const personal = () => skill({ user_id: alice.id });
    const inOrg = (visibility: "private" | "organization") => () =>
        skill({ user_id: cora.id, org_id: teamOrg, visibility });

    async function personalSharedWith(email: string, role = "viewer") {
        const skillId = await personal();
        const { data, error } = await stack.admin
            .from("skill_shares")
            .insert({ skill_id: skillId, shared_by_user_id: alice.id, shared_with_email: email, role })
            .select("id")
            .single();
        if (error || !data) throw error ?? new Error("seed failed");
        return { skillId, shareId: data.id as string };
    }
    async function orgWithOverride(visibility: "private" | "organization", user: RlsUser, role: string) {
        const skillId = await inOrg(visibility)();
        const { error } = await stack.admin
            .from("skill_org_access_overrides")
            .insert({ skill_id: skillId, org_id: teamOrg, user_id: user.id, role, assigned_by: cora.id });
        if (error) throw error;
        return skillId;
    }

    const share = (actor: RlsUser, seed: () => Promise<string>, emails: string[], role: unknown) =>
        expectSameInBothModes(stack, {
            actor,
            known,
            seed,
            act: (db, skillId) =>
                shareSkill(db, { skillId, userId: actor.id, userEmail: actor.email, emails, role }),
            state: grants,
        });

    beforeAll(async () => {
        stack = createRlsStack();
        [alice, vic, sam, olga, cora, mia] = await Promise.all(
            ["alice", "vic", "sam", "olga", "cora", "mia"].map((label) => stack.createUser(`parity-${label}`)),
        );
        uma = await stack.createUser("parity-uma", { confirmed: false });
        teamOrg = randomUUID();
        sql(`
            insert into public.organizations (id, name, kind) values ('${teamOrg}', 'Parity Skills Team', 'team');
            insert into public.org_members (org_id, user_id, role) values
              ('${teamOrg}', '${olga.id}', 'owner'),
              ('${teamOrg}', '${cora.id}', 'member'),
              ('${teamOrg}', '${mia.id}', 'member'),
              ('${teamOrg}', '${uma.id}', 'member');
            update public.user_profiles set display_name = '  Alice Example ' where user_id = '${alice.id}';
        `);
        known = {
            alice: alice.id, vic: vic.id, sam: sam.id, olga: olga.id, cora: cora.id, mia: mia.id, uma: uma.id, teamOrg,
        };
    }, 120_000);

    afterAll(async () => {
        if (!stack) return;
        const users = [alice, vic, sam, olga, cora, mia, uma].filter(Boolean).map((user) => `'${user.id}'`).join(",");
        if (users) sql(`delete from public.skills where user_id in (${users})`);
        if (teamOrg) sql(`delete from public.organizations where id = '${teamOrg}'`);
        await stack.cleanup();
    });

    describe("sharing a personal skill", () => {
        it("gives the people named a role", async () => {
            const outcome = await share(alice, personal, [` ${vic.email.toUpperCase()} `, vic.email, sam.email], "editor");
            expect(outcome.answer).toEqual({ ok: true });
            expect((outcome.state as { shares: unknown[] }).shares).toHaveLength(2);
        });

        it("changes the role of somebody it is already shared with", async () => {
            const outcome = await expectSameInBothModes(stack, {
                actor: alice,
                known,
                seed: () => personalSharedWith(vic.email, "viewer"),
                act: (db, seeded) =>
                    shareSkill(db, { skillId: seeded.skillId, userId: alice.id, userEmail: alice.email, emails: [vic.email], role: "owner" }),
                state: (seeded) => grants(seeded.skillId),
            });
            expect(outcome.answer).toEqual({ ok: true });
            expect(outcome.state).toMatchObject({ shares: [{ role: "owner" }] });
        });

        it.each([
            ["no address", () => ["  "], "viewer", "emails is required"],
            ["the owner's own address", () => [alice.email], "viewer", "You cannot share a skill with yourself."],
            ["a role a personal skill has not got", () => [vic.email], "deny", "role must be owner, editor or viewer"],
            ["no role", () => [vic.email], undefined, "role must be owner, editor or viewer"],
        ])("refuses %s and writes nothing", async (_name, emails, role, detail) => {
            const outcome = await share(alice, personal, emails(), role);
            expect(outcome.answer).toMatchObject({ ok: false, detail });
            expect(outcome.state).toEqual({ shares: [], overrides: [] });
        });

        // Both are a 400 with this sentence; only the service's own name for
        // the refusal differs between the two implementations.
        it("refuses an address that is nobody's", async () => {
            const { service, user } = await inBothModes(stack, {
                actor: alice,
                known,
                seed: personal,
                act: (db, skillId) =>
                    shareSkill(db, { skillId, userId: alice.id, userEmail: alice.email, emails: [vic.email, "nobody@parity.test"], role: "viewer" }),
                state: grants,
            });
            const detail = "nobody@parity.test does not belong to a Mike user.";
            expect(service).toEqual({ answer: { ok: false, kind: "missing_user", detail }, state: { shares: [], overrides: [] } });
            expect(user).toEqual({ answer: { ok: false, kind: "validation", detail }, state: { shares: [], overrides: [] } });
        });

        it("is not found for somebody who does not own it, or for no skill", async () => {
            expect((await share(sam, personal, [vic.email], "viewer")).answer).toEqual({ ok: false, kind: "not_found" });
            expect((await share(alice, async () => randomUUID(), [vic.email], "viewer")).answer).toEqual({ ok: false, kind: "not_found" });
        });
    });

    describe("sharing an organization's skill", () => {
        it("gives members a role, and walls one off", async () => {
            const given = await share(cora, inOrg("private"), [mia.email], "editor");
            expect(given.answer).toEqual({ ok: true });
            expect(given.state).toMatchObject({ overrides: [{ role: "editor", user_id: "<mia>" }] });
            const denied = await share(cora, inOrg("organization"), [mia.email, uma.email], "deny");
            expect(denied.answer).toEqual({ ok: true });
            expect((denied.state as { overrides: unknown[] }).overrides).toHaveLength(2);
        });

        it.each([
            ["a role that does not exist", "private", () => [mia.email], "manager", "role must be owner, editor, viewer or deny"],
            ["somebody outside the organization", "private", () => [mia.email, vic.email], "viewer", "Only current organization members can be assigned a role"],
            ["the creator", "organization", () => [cora.email], "viewer", "The creator is always an owner"],
            ["an organization owner on a public skill", "organization", () => [olga.email], "viewer", "Organization owners always own a public item"],
        ] as const)("refuses %s and writes nothing", async (_name, visibility, emails, role, detail) => {
            const actor = _name === "the creator" ? olga : cora;
            const outcome = await share(actor, inOrg(visibility), emails(), role);
            expect(outcome.answer).toMatchObject({ ok: false, detail });
            expect(outcome.state).toEqual({ shares: [], overrides: [] });
        });

        // KNOWN DIFFERENCE (requests-rules S1): share_skill does not ask
        // whether the member's address is confirmed. When it does, this fails
        // and the branch in shareSkill can go.
        it("refuses a member whose address is not confirmed, with the deployment's handle only", async () => {
            const { service, user } = await inBothModes(stack, {
                actor: cora,
                known,
                seed: inOrg("private"),
                act: (db, skillId) =>
                    shareSkill(db, { skillId, userId: cora.id, userEmail: cora.email, emails: [uma.email], role: "viewer" }),
                state: grants,
            });
            expect(service).toEqual({
                answer: { ok: false, kind: "validation", detail: NOT_CONFIRMED },
                state: { shares: [], overrides: [] },
            });
            expect(user.answer).toEqual({ ok: true });
        });

        it("lets an organization owner be given a role on a private skill", async () => {
            const outcome = await share(cora, inOrg("private"), [olga.email], "viewer");
            expect(outcome.answer).toEqual({ ok: true });
        });
    });

    describe("taking a share back", () => {
        const unshare = <Seed extends { skillId: string; shareId: string }>(actor: RlsUser, seed: () => Promise<Seed>) =>
            expectSameInBothModes(stack, {
                actor,
                known,
                seed,
                act: (db, seeded) =>
                    deleteSkillShare(db, { skillId: seeded.skillId, shareId: seeded.shareId, userId: actor.id, userEmail: actor.email }),
                state: (seeded) => grants(seeded.skillId),
            });

        it("removes a personal skill's grant", async () => {
            const outcome = await unshare(alice, () => personalSharedWith(vic.email));
            expect(outcome).toEqual({ answer: { ok: true }, state: { shares: [], overrides: [] } });
        });

        it("says so when there is no such grant", async () => {
            const missing = await unshare(alice, async () => ({ ...(await personalSharedWith(vic.email)), shareId: randomUUID() }));
            expect(missing.answer).toEqual({ ok: false, kind: "share_not_found", detail: "Access grant not found" });
            const override = await unshare(cora, async () => ({ skillId: await inOrg("private")(), shareId: mia.id }));
            expect(override.answer).toEqual({ ok: false, kind: "share_not_found", detail: "Access override not found" });
        });

        it("is not found for somebody who does not own the skill", async () => {
            const outcome = await unshare(sam, () => personalSharedWith(vic.email));
            expect(outcome.answer).toEqual({ ok: false, kind: "not_found" });
            expect((outcome.state as { shares: unknown[] }).shares).toHaveLength(1);
        });

        it("removes a member's role in an organization's skill", async () => {
            const outcome = await unshare(cora, async () => ({
                skillId: await orgWithOverride("private", mia, "editor"),
                shareId: mia.id,
            }));
            expect(outcome).toEqual({ answer: { ok: true }, state: { shares: [], overrides: [] } });
        });

        // KNOWN DIFFERENCE (requests-rules S1): unshare_skill lifts the wall
        // whether or not the member's address is confirmed.
        it("keeps a member with an unconfirmed address walled off from a public skill, with the deployment's handle only", async () => {
            const { service, user } = await inBothModes(stack, {
                actor: cora,
                known,
                seed: async () => ({ skillId: await orgWithOverride("organization", uma, "deny"), shareId: uma.id }),
                act: (db, seeded) =>
                    deleteSkillShare(db, { skillId: seeded.skillId, shareId: seeded.shareId, userId: cora.id, userEmail: cora.email }),
                state: (seeded) => grants(seeded.skillId),
            });
            expect(service.answer).toEqual({ ok: false, kind: "validation", detail: NOT_CONFIRMED });
            expect((service.state as { overrides: unknown[] }).overrides).toHaveLength(1);
            expect(user).toEqual({ answer: { ok: true }, state: { shares: [], overrides: [] } });
        });

        it("lifts the wall for a member whose address is confirmed", async () => {
            const outcome = await unshare(cora, async () => ({
                skillId: await orgWithOverride("organization", mia, "deny"),
                shareId: mia.id,
            }));
            expect(outcome).toEqual({ answer: { ok: true }, state: { shares: [], overrides: [] } });
        });
    });

    describe("submitting a skill as open source", () => {
        const submit = (actor: RlsUser, seed: () => Promise<string>, body: Record<string, unknown> = {}) =>
            expectSameInBothModes(stack, {
                actor,
                known,
                seed,
                act: async (db, skillId) => {
                    const first = await submitOpenSourceSkill(db, { skillId, userId: actor.id, userEmail: actor.email, body });
                    const again = await submitOpenSourceSkill(db, { skillId, userId: actor.id, userEmail: actor.email, body });
                    return { first, again };
                },
                state: (skillId) => rows("skill_open_source_submissions", "skill_id", skillId),
            });

        it("creates a pending submission, then refreshes it", async () => {
            const outcome = await submit(alice, personal);
            expect(outcome.answer).toMatchObject({
                first: { ok: true, status: 201, body: { mode: "created", status: "pending" } },
                again: { ok: true, status: 200, body: { mode: "updated" } },
            });
            expect(outcome.state).toHaveLength(1);
        });

        it("names the contributor when asked to", async () => {
            const outcome = await submit(alice, personal, { contributor_mode: "named" });
            expect(outcome.state).toMatchObject([
                { contributor_mode: "named", submitter_name: "Alice Example", submitter_email: alice.email },
            ]);
        });

        it("refuses a skill with nothing to publish, and somebody else's", async () => {
            const empty = await submit(alice, () => skill({ user_id: alice.id, prompt_md: "  " }));
            expect(empty.answer).toMatchObject({
                first: { ok: false, kind: "validation", detail: "Assistant skills need instructions before they can be opened source." },
            });
            const tabular = await submit(alice, () => skill({ user_id: alice.id, type: "tabular", prompt_md: null, columns_config: [] }));
            expect(tabular.answer).toMatchObject({
                first: { ok: false, kind: "validation", detail: "Tabular skills need at least one column before they can be opened source." },
            });
            const foreign = await submit(sam, personal);
            expect(foreign.answer).toMatchObject({ first: { ok: false, kind: "not_found" } });
            expect(foreign.state).toEqual([]);
        });
    });
});
