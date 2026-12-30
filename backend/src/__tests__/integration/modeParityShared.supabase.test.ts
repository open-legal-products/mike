import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertAuditEvent } from "../../lib/audit";
import { ensureMemoryFile } from "../../lib/memory/files";
import { hasOrgPrivateContentAccess } from "../../lib/orgPrivateContent";
import { loadSkillAddonAssetDisplay } from "../../modules/skills/skills.service";
import { getUserProfile } from "../../modules/user/user.service";
import { expectSameInBothModes } from "../helpers/modeParity";
import { createRlsStack, rlsStackAvailable, sql, type RlsStack, type RlsUser } from "../helpers/rlsStack";

// Shared-kernel calls that reach a database function answer the same with the
// deployment's own handle and as the signed-in user. Runs against a real stack.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

maybeDescribe("shared calls answer the same in both database access modes", () => {
    let stack: RlsStack;
    let olga: RlsUser; // owner of the organization
    let mia: RlsUser; // member
    let teamOrg: string;
    let known: Record<string, string>;

    async function project(owner: RlsUser, fields: Record<string, unknown> = {}): Promise<string> {
        const { data, error } = await stack.admin
            .from("projects")
            .insert({ user_id: owner.id, name: "Parity", ...fields })
            .select("id")
            .single();
        if (error || !data) throw error ?? new Error("seed failed");
        return data.id as string;
    }

    beforeAll(async () => {
        stack = createRlsStack();
        [olga, mia] = await Promise.all(["olga", "mia"].map((label) => stack.createUser(`parity-shared-${label}`)));
        teamOrg = randomUUID();
        sql(`
            insert into public.organizations (id, name, kind) values ('${teamOrg}', 'Parity Shared Team', 'team');
            insert into public.org_members (org_id, user_id, role) values
              ('${teamOrg}', '${olga.id}', 'owner'),
              ('${teamOrg}', '${mia.id}', 'member');
        `);
        known = { olga: olga.id, mia: mia.id, teamOrg };
    }, 120_000);

    afterAll(async () => {
        if (!stack) return;
        if (olga && mia) {
            sql(`
                delete from public.audit_events where action = 'parity.checked';
                delete from public.projects where user_id in ('${olga.id}', '${mia.id}');
                delete from public.mike_skills where skill_key like 'parity-addon-%';
            `);
        }
        if (teamOrg) sql(`delete from public.organizations where id = '${teamOrg}'`);
        await stack.cleanup();
    });

    // Kept as two paths to one verdict: see lib/orgPrivateContent.ts.
    it("says whether an organization owner has opened a member's private project", async () => {
        const privateProject = (opened: boolean) => async () => {
            const id = await project(mia, { org_id: teamOrg, visibility: "private" });
            if (opened)
                sql(`insert into public.org_private_content_access (org_id, user_id, kind, item_id)
                     values ('${teamOrg}', '${olga.id}', 'project', '${id}')`);
            return id;
        };
        const check = (opened: boolean) =>
            expectSameInBothModes(stack, {
                actor: olga,
                known,
                seed: privateProject(opened),
                act: (db, id) => hasOrgPrivateContentAccess(db, teamOrg, olga.id, "project", id),
            });
        expect((await check(true)).answer).toBe(true);
        expect((await check(false)).answer).toBe(false);
    });

    it("creates a project's memory file once", async () => {
        const outcome = await expectSameInBothModes(stack, {
            actor: olga,
            known,
            seed: () => project(olga),
            act: async (db, id) => [await ensureMemoryFile(db, "project", id), await ensureMemoryFile(db, "project", id)],
            state: async (id) => {
                const { data, error } = await stack.admin.from("memory_files").select("scope, enabled").eq("project_id", id);
                if (error) throw error;
                return data;
            },
        });
        expect(outcome.state).toEqual([{ scope: "project", enabled: true }]);
        expect(outcome.answer).toMatchObject([{ scope: "project", enabled: true }, { scope: "project", enabled: true }]);
    });

    it("resets message credits that are due, and only those", async () => {
        const credits = (due: boolean) =>
            expectSameInBothModes(stack, {
                actor: mia,
                known,
                seed: async () => {
                    sql(`update public.user_profiles set message_credits_used = 7,
                           credits_reset_date = now() ${due ? "-" : "+"} interval '1 day'
                         where user_id = '${mia.id}'`);
                },
                act: async (db) => {
                    const profile = await getUserProfile(db, mia.id);
                    return profile.ok ? { used: profile.body.messageCreditsUsed ?? profile.body.message_credits_used } : profile;
                },
                state: async () =>
                    sql(`select message_credits_used || ':' || (credits_reset_date > now() + interval '29 days')
                         from public.user_profiles where user_id = '${mia.id}'`),
            });
        expect(await credits(true)).toMatchObject({ answer: { used: 0 }, state: "0:true" });
        expect(await credits(false)).toMatchObject({ answer: { used: 7 }, state: "7:false" });
    });

    it("finds an add-on's file only for an active assistant add-on", async () => {
        const addon = (active: boolean) => async () => {
            const addonId = randomUUID();
            const assetId = randomUUID();
            sql(`
                insert into public.mike_skills (id, skill_key, distribution, title, type, active, content_hash)
                values ('${addonId}', 'parity-addon-${addonId}', 'addon', 'Parity add-on', 'assistant', ${active}, repeat('a', 64));
                insert into public.mike_skill_assets (id, mike_skill_id, filename, file_type, storage_path, content_hash)
                values ('${assetId}', '${addonId}', 'Deck.pptx', 'pptx', 'mike-workflows/${addonId}/absent.pptx', repeat('a', 64));
            `);
            return { addonId, assetId };
        };
        const display = (active: boolean, otherAsset = false) =>
            expectSameInBothModes(stack, {
                actor: mia,
                known,
                seed: addon(active),
                act: (db, seeded) =>
                    loadSkillAddonAssetDisplay(db, {
                        addonId: seeded.addonId,
                        assetId: otherAsset ? randomUUID() : seeded.assetId,
                    }),
            });
        expect((await display(false)).answer).toEqual({ ok: false, kind: "not_found", detail: "Add-on not found" });
        expect((await display(true, true)).answer).toEqual({ ok: false, kind: "not_found", detail: "Asset not found" });
        // The file itself is not in storage: both handles found the same row.
        expect((await display(true)).answer).toMatchObject({ ok: false });
    });

    // Kept as two paths: the secret key inserts the row, a signed-in user's
    // event is checked and stamped by record_audit_event.
    it("writes the same audit row either way", async () => {
        const outcome = await expectSameInBothModes(stack, {
            actor: mia,
            known,
            seed: async () => {
                sql(`delete from public.audit_events where action = 'parity.checked'`);
            },
            act: (db) =>
                insertAuditEvent(db, {
                    userId: mia.id,
                    userEmail: mia.email,
                    orgId: teamOrg,
                    action: "parity.checked",
                    title: "t".repeat(400),
                    surface: "account",
                    detail: { n: 1 },
                }),
            state: async () => {
                const { data, error } = await stack.admin
                    .from("audit_events")
                    .select("user_id, org_id, user_email, action, status, title, surface, project_id, model, detail")
                    .eq("action", "parity.checked");
                if (error) throw error;
                return data;
            },
        });
        expect(outcome.state).toEqual([
            {
                user_id: "<mia>",
                org_id: "<teamOrg>",
                user_email: mia.email,
                action: "parity.checked",
                status: "completed",
                title: "t".repeat(300),
                surface: "account",
                project_id: null,
                model: null,
                detail: { n: 1 },
            },
        ]);
    });
});
