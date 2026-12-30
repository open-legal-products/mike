import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listPlaybookPeople, revokePlaybookShare, sharePlaybook } from "../../modules/playbooks/playbooks.service";
import { expectSameInBothModes, inBothModes } from "../helpers/modeParity";
import { createRlsStack, rlsStackAvailable, sql, type RlsStack, type RlsUser } from "../helpers/rlsStack";

// Playbook sharing and its roster answer the same with the deployment's own
// handle and as the signed-in user. Runs against a real stack.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;
const NOT_CONFIRMED = "This member hasn't confirmed their email address yet, so they can't be given access";

maybeDescribe("playbooks answer the same in both database access modes", () => {
    let stack: RlsStack;
    let alice: RlsUser; // creator of the personal playbooks
    let vic: RlsUser; // somebody to share with
    let olga: RlsUser; // organization owner
    let cora: RlsUser; // member, creator of the organization's playbooks
    let mia: RlsUser; // member
    let uma: RlsUser; // member whose address is not confirmed
    let teamOrg: string;
    let known: Record<string, string>;

    const rows = async (table: string, id: string) => {
        const { data, error } = await stack.admin.from(table).select("*").eq("playbook_id", id);
        if (error) throw error;
        return ((data ?? []) as Record<string, unknown>[])
            .map(({ id: _id, created_at: _created, updated_at: _updated, ...rest }) => rest)
            .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    };
    const grants = async (playbookId: string) => ({
        shares: await rows("playbook_shares", playbookId),
        overrides: await rows("playbook_org_access_overrides", playbookId),
    });

    async function playbook(fields: Record<string, unknown>): Promise<string> {
        const { data, error } = await stack.admin
            .from("playbooks")
            .insert({ name: "Parity", content_json: {}, ...fields })
            .select("id")
            .single();
        if (error || !data) throw error ?? new Error("seed failed");
        return data.id as string;
    }
    const personal = () => playbook({ user_id: alice.id });
    const inOrg = (visibility: "private" | "organization", overrides: [RlsUser, string][] = []) => async () => {
        const id = await playbook({ user_id: cora.id, org_id: teamOrg, visibility });
        for (const [user, role] of overrides) {
            const { error } = await stack.admin
                .from("playbook_org_access_overrides")
                .insert({ playbook_id: id, org_id: teamOrg, user_id: user.id, role, assigned_by: cora.id });
            if (error) throw error;
        }
        return id;
    };

    const share = (actor: RlsUser, seed: () => Promise<string>, emails: string[], role: string) =>
        expectSameInBothModes(stack, {
            actor,
            known,
            seed,
            act: (db, id) => sharePlaybook(actor.id, actor.email, id, { emails, role } as never, db),
            state: grants,
        });

    beforeAll(async () => {
        stack = createRlsStack();
        [alice, vic, olga, cora, mia] = await Promise.all(
            ["alice", "vic", "olga", "cora", "mia"].map((label) => stack.createUser(`parity-pb-${label}`)),
        );
        uma = await stack.createUser("parity-pb-uma", { confirmed: false });
        teamOrg = randomUUID();
        sql(`
            insert into public.organizations (id, name, kind) values ('${teamOrg}', 'Parity Playbooks Team', 'team');
            insert into public.org_members (org_id, user_id, role) values
              ('${teamOrg}', '${olga.id}', 'owner'),
              ('${teamOrg}', '${cora.id}', 'member'),
              ('${teamOrg}', '${mia.id}', 'member'),
              ('${teamOrg}', '${uma.id}', 'member');
        `);
        known = { alice: alice.id, vic: vic.id, olga: olga.id, cora: cora.id, mia: mia.id, uma: uma.id, teamOrg };
    }, 120_000);

    afterAll(async () => {
        if (!stack) return;
        if (alice && cora) sql(`delete from public.playbooks where user_id in ('${alice.id}', '${cora.id}')`);
        if (teamOrg) sql(`delete from public.organizations where id = '${teamOrg}'`);
        await stack.cleanup();
    });

    describe("the people on an organization's playbook", () => {
        const people = (actor: RlsUser, seed: () => Promise<string>) =>
            expectSameInBothModes(stack, {
                actor,
                known,
                seed,
                // KNOWN DIFFERENCE (requests-rules S7): the deployment's handle
                // lists members in joining order, playbook_member_roster by
                // address. The same people and roles either way.
                act: async (db, id) => {
                    const listed = await listPlaybookPeople(actor.id, actor.email, id, db);
                    const members = [...(listed.members as { email: string }[])];
                    return { ...listed, members: members.sort((a, b) => a.email.localeCompare(b.email)) };
                },
            });
        const roles = (answer: unknown) =>
            (answer as { members: { user_id: string; role: string }[] }).members.map((m) => `${m.user_id}:${m.role}`).sort();

        it("lists a private playbook's roles to its creator", async () => {
            const { answer } = await people(cora, inOrg("private", [[mia, "editor"], [olga, "deny"]]));
            expect(answer).toMatchObject({ scope: "organization", owner: { user_id: "<cora>", role: "owner" } });
            expect(roles(answer)).toEqual(["<mia>:editor", "<olga>:deny"]);
        });

        it("lists a public playbook's members, with deny for its owners only", async () => {
            const seed = inOrg("organization", [[uma, "deny"]]);
            expect(roles((await people(olga, seed)).answer)).toEqual(["<mia>:viewer", "<olga>:owner", "<uma>:deny"]);
            expect(roles((await people(mia, seed)).answer)).toEqual(["<mia>:viewer", "<olga>:owner"]);
        });
    });

    describe("sharing a personal playbook", () => {
        it("gives somebody a role", async () => {
            const outcome = await share(alice, personal, [` ${vic.email.toUpperCase()}`], "editor");
            expect(outcome.state).toMatchObject({ shares: [{ shared_with_email: vic.email, role: "editor" }] });
        });

        it("refuses an address that is nobody's, and the caller's own", async () => {
            expect(await share(alice, personal, ["nobody@parity.test"], "viewer")).toMatchObject({
                answer: { message: "nobody@parity.test does not belong to a Mike user.", status: 400 },
                state: { shares: [] },
            });
            expect((await share(alice, personal, [alice.email], "viewer")).answer).toMatchObject({
                message: "You cannot share a playbook with yourself.",
            });
        });
    });

    describe("sharing an organization's playbook", () => {
        it("gives a member a role, and refuses somebody outside", async () => {
            const given = await share(cora, inOrg("private"), [mia.email], "editor");
            expect(given.state).toMatchObject({ overrides: [{ user_id: "<mia>", role: "editor" }] });
            const outside = await share(cora, inOrg("private"), [vic.email], "viewer");
            expect(outside).toMatchObject({
                answer: { message: "Only current organization members can be assigned a role", status: 400 },
                state: { overrides: [] },
            });
        });

        // KNOWN DIFFERENCE (requests-rules S2): share_playbook does not ask
        // whether the member's address is confirmed. When it does, this fails
        // and the branch in sharePlaybook can go.
        it("refuses a member whose address is not confirmed, with the deployment's handle only", async () => {
            const { service, user } = await inBothModes(stack, {
                actor: cora,
                known,
                seed: inOrg("private"),
                act: (db, id) => sharePlaybook(cora.id, cora.email, id, { emails: [uma.email], role: "viewer" } as never, db),
                state: grants,
            });
            expect(service).toMatchObject({ answer: { message: NOT_CONFIRMED }, state: { overrides: [] } });
            expect(user.state).toMatchObject({ overrides: [{ user_id: "<uma>", role: "viewer" }] });
        });
    });

    describe("taking a playbook's share back", () => {
        const revoke = (actor: RlsUser, seed: () => Promise<{ id: string; grant: string }>) =>
            expectSameInBothModes(stack, {
                actor,
                known,
                seed,
                act: (db, seeded) => revokePlaybookShare(actor.id, actor.email, seeded.id, seeded.grant, db),
                state: (seeded) => grants(seeded.id),
            });

        it("removes a personal share and a member's role, and says when there was none", async () => {
            const shared = async () => {
                const id = await personal();
                const { data, error } = await stack.admin
                    .from("playbook_shares")
                    .insert({ playbook_id: id, shared_by_user_id: alice.id, shared_with_email: vic.email, role: "viewer" })
                    .select("id")
                    .single();
                if (error || !data) throw error ?? new Error("seed failed");
                return { id, grant: data.id as string };
            };
            expect((await revoke(alice, shared)).state).toEqual({ shares: [], overrides: [] });
            const member = async () => ({ id: await inOrg("private", [[mia, "editor"]])(), grant: mia.id });
            expect((await revoke(cora, member)).state).toEqual({ shares: [], overrides: [] });
            const none = async () => ({ id: await personal(), grant: randomUUID() });
            expect((await revoke(alice, none)).answer).toMatchObject({ message: "That person's access was not found.", status: 404 });
        });
    });
});
