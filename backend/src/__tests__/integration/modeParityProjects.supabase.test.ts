import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { grantProjectAccess, revokeProjectAccess } from "../../modules/projects/projects.service";
import { expectSameInBothModes } from "../helpers/modeParity";
import { createRlsStack, rlsStackAvailable, sql, type RlsStack, type RlsUser } from "../helpers/rlsStack";

// Giving and taking back a member's role on an organization's project answers
// the same with the deployment's own handle and as the signed-in user. Runs
// against a real stack.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;
const NOT_CONFIRMED = "This member hasn't confirmed their email address yet, so they can't be given access";

maybeDescribe("project member roles answer the same in both database access modes", () => {
    let stack: RlsStack;
    let cora: RlsUser; // member, creator of the projects
    let mia: RlsUser; // member
    let uma: RlsUser; // member whose address is not confirmed
    let vic: RlsUser; // outside the organization
    let teamOrg: string;
    let known: Record<string, string>;

    const overrides = async (projectId: string) => {
        const { data, error } = await stack.admin
            .from("project_org_access_overrides")
            .select("user_id, role")
            .eq("project_id", projectId)
            .order("user_id");
        if (error) throw error;
        return data;
    };
    const project = (visibility: "private" | "organization", held: [RlsUser, string][] = []) => async () => {
        const { data, error } = await stack.admin
            .from("projects")
            .insert({ user_id: cora.id, name: "Parity", org_id: teamOrg, visibility })
            .select("id")
            .single();
        if (error || !data) throw error ?? new Error("seed failed");
        for (const [user, role] of held) {
            const written = await stack.admin
                .from("project_org_access_overrides")
                .insert({ project_id: data.id, org_id: teamOrg, user_id: user.id, role, assigned_by: cora.id });
            if (written.error) throw written.error;
        }
        return data.id as string;
    };
    const give = (seed: () => Promise<string>, email: string, role: string) =>
        expectSameInBothModes(stack, {
            actor: cora,
            known,
            seed,
            act: (db, projectId) =>
                grantProjectAccess(db, { projectId, userId: cora.id, userEmail: cora.email, body: { email, role } }),
            state: overrides,
        });
    const takeBack = (seed: () => Promise<string>, email: string) =>
        expectSameInBothModes(stack, {
            actor: cora,
            known,
            seed,
            act: (db, projectId) =>
                revokeProjectAccess(db, { projectId, userId: cora.id, userEmail: cora.email, targetEmail: email }),
            state: overrides,
        });

    beforeAll(async () => {
        stack = createRlsStack();
        [cora, mia, vic] = await Promise.all(["cora", "mia", "vic"].map((label) => stack.createUser(`parity-pr-${label}`)));
        uma = await stack.createUser("parity-pr-uma", { confirmed: false });
        teamOrg = randomUUID();
        sql(`
            insert into public.organizations (id, name, kind) values ('${teamOrg}', 'Parity Projects Team', 'team');
            insert into public.org_members (org_id, user_id, role) values
              ('${teamOrg}', '${cora.id}', 'member'),
              ('${teamOrg}', '${mia.id}', 'member'),
              ('${teamOrg}', '${uma.id}', 'member');
        `);
        known = { cora: cora.id, mia: mia.id, uma: uma.id, vic: vic.id, teamOrg };
    }, 120_000);

    afterAll(async () => {
        if (!stack) return;
        if (cora) sql(`delete from public.projects where user_id = '${cora.id}'`);
        if (teamOrg) sql(`delete from public.organizations where id = '${teamOrg}'`);
        await stack.cleanup();
    });

    it("gives a member a role, and refuses somebody outside or unconfirmed", async () => {
        const given = await give(project("private"), mia.email, "editor");
        expect(given).toMatchObject({ answer: { ok: true, grant: { user_id: "<mia>", role: "editor" } }, state: [{ user_id: "<mia>", role: "editor" }] });
        expect(await give(project("private"), vic.email, "viewer")).toMatchObject({ answer: { ok: false, kind: "validation" }, state: [] });
        expect(await give(project("private"), uma.email, "viewer")).toMatchObject({
            answer: { ok: false, kind: "validation", detail: NOT_CONFIRMED },
            state: [],
        });
    });

    it("takes a role back, and says when there was none", async () => {
        expect(await takeBack(project("private", [[mia, "editor"]]), mia.email)).toEqual({ answer: { ok: true }, state: [] });
        expect((await takeBack(project("private"), mia.email)).answer).toEqual({
            ok: false,
            kind: "not_found",
            detail: "Access override not found",
        });
    });

    it("keeps a member with an unconfirmed address walled off from a public project", async () => {
        for (const role of ["deny", "viewer"]) {
            const outcome = await takeBack(project("organization", [[uma, role]]), uma.email);
            expect(outcome).toEqual({
                answer: { ok: false, kind: "validation", detail: NOT_CONFIRMED },
                state: [{ user_id: "<uma>", role }],
            });
        }
        expect(await takeBack(project("organization", [[uma, "editor"]]), uma.email)).toEqual({ answer: { ok: true }, state: [] });
        expect(await takeBack(project("private", [[uma, "deny"]]), uma.email)).toEqual({ answer: { ok: true }, state: [] });
    });
});
