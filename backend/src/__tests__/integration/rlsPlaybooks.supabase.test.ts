import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    createRlsStack,
    outcome,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
    asDb,
} from "../helpers/rlsStack";
import * as operations from "../../modules/playbooks/playbooks.operations";
import * as sharing from "../../modules/playbooks/playbooks.sharing";
import * as sources from "../../modules/playbooks/playbooks.sources";
import {
    resolvePlaybookRoles,
    type PlaybookAccessRow,
} from "../../modules/playbooks/playbooks.access";
import type { OrgRole } from "../../lib/access";

// Playbooks as the signed-in user (migration 20261229_19_rls_playbooks.sql):
// the SQL access rule against the module's own TypeScript rule, every table's
// policies and grants, and the functions that write what a user may not.
// Runs against a real stack; see scripts/test-stack.sh.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

const TABLES = [
    "playbooks",
    "playbook_runs",
    "playbook_imports",
    "playbook_sources",
    "playbook_shares",
    "playbook_org_access_overrides",
] as const;

const content = { name: "Rules", rules: [], topics: [] };

maybeDescribe("playbooks under row-level security", () => {
    let stack: RlsStack;
    // Personal playbook P: alice creates; bob viewer, carol editor, dave
    // owner by share; eve's address is shared but she never confirmed it.
    let alice: RlsUser, bob: RlsUser, carol: RlsUser, dave: RlsUser;
    let eve: RlsUser, mallory: RlsUser;
    // Organization O: olga owner, adam admin, alice/mike/dan/oscar/larry members.
    let olga: RlsUser, adam: RlsUser, mike: RlsUser, dan: RlsUser;
    let oscar: RlsUser, larry: RlsUser;
    let users: RlsUser[];

    const org = randomUUID();
    const deletedOrg = randomUUID();
    const P = randomUUID();
    const P2 = randomUUID(); // bob's own personal playbook
    const OPUB = randomUUID();
    const OPRIV = randomUUID();
    const OPRIV_OSCAR = randomUUID(); // private, created by oscar
    const LARRY_PRIV = randomUUID(); // private, created by larry, who leaves
    const DPUB = randomUUID(); // public, in the deleted organization
    const SOURCE = randomUUID();
    const RUN_ALICE = randomUUID();
    const RUN_BOB = randomUUID();
    const RUN_OPUB = randomUUID();
    const IMPORT_ALICE = randomUUID();
    const IMPORT_BOB = randomUUID();
    const DOC_ALICE = randomUUID();
    const DOC_MALLORY = randomUUID();
    let playbookIds: string[];

    const admin = () => stack.admin;

    /** One SQL expression evaluated as `user` would through PostgREST. */
    function asUser(user: RlsUser, expression: string): string {
        const out = sql(
            `begin; select set_config('request.jwt.claims', '{"sub":"${user.id}","role":"authenticated"}', true); set local role authenticated; select '[' || coalesce((${expression})::text, '<null>') || ']'; rollback;`,
        );
        return (out.split("\n").pop() ?? "").slice(1, -1);
    }

    async function seed(table: string, rows: Record<string, unknown>[]) {
        const { error } = await admin().from(table).insert(rows);
        if (error) throw new Error(`${table}: ${error.message}`);
    }

    async function row(table: string, id: string) {
        const { data, error } = await admin().from(table).select("*").eq("id", id).maybeSingle();
        if (error) throw error;
        return data as Record<string, unknown> | null;
    }

    function playbook(id: string, userId: string, orgId: string | null, visibility = "private") {
        return {
            id,
            user_id: userId,
            org_id: orgId,
            visibility,
            name: `book-${id.slice(0, 6)}`,
            description: "",
            content_json: content,
        };
    }

    function runRow(id: string, playbookId: string, userId: string, extra: Record<string, unknown> = {}) {
        return {
            id,
            playbook_id: playbookId,
            user_id: userId,
            content_json: content,
            model: "synthetic",
            review_mode: "strict",
            status: "running",
            started_at: new Date().toISOString(),
            ...extra,
        };
    }

    function importRow(id: string, userId: string, extra: Record<string, unknown> = {}) {
        return {
            id,
            user_id: userId,
            filename: "guide.docx",
            model: "synthetic",
            status: "running",
            stage: "validating_file",
            started_at: new Date().toISOString(),
            ...extra,
        };
    }

    const ids = (rows: unknown) =>
        ((rows ?? []) as { id: string }[]).map((entry) => entry.id).sort();

    beforeAll(async () => {
        stack = createRlsStack();
        [alice, bob, carol, dave, mallory, olga, adam, mike, dan, oscar, larry] =
            await Promise.all(
                ["alice", "bob", "carol", "dave", "mallory", "olga", "adam", "mike", "dan", "oscar", "larry"].map(
                    (label) => stack.createUser(label),
                ),
            );
        eve = await stack.createUser("eve", { confirmed: false });
        users = [alice, bob, carol, dave, eve, mallory, olga, adam, mike, dan, oscar, larry];

        await seed("organizations", [
            { id: org, name: "Firm", created_by: olga.id, kind: "team" },
            { id: deletedOrg, name: "Gone", created_by: olga.id, kind: "team" },
        ]);
        await seed("org_members", [
            { org_id: org, user_id: olga.id, role: "owner" },
            { org_id: org, user_id: adam.id, role: "admin" },
            ...[alice, mike, dan, oscar, larry].map((user) => ({
                org_id: org,
                user_id: user.id,
                role: "member",
            })),
            { org_id: deletedOrg, user_id: olga.id, role: "owner" },
            { org_id: deletedOrg, user_id: alice.id, role: "member" },
        ]);
        await seed("playbooks", [
            playbook(P, alice.id, null),
            playbook(P2, bob.id, null),
            playbook(OPUB, alice.id, org, "organization"),
            playbook(OPRIV, alice.id, org),
            playbook(OPRIV_OSCAR, oscar.id, org),
            playbook(LARRY_PRIV, larry.id, org),
            playbook(DPUB, alice.id, deletedOrg, "organization"),
        ]);
        playbookIds = [P, P2, OPUB, OPRIV, OPRIV_OSCAR, LARRY_PRIV, DPUB];
        await seed("playbook_shares", [
            { playbook_id: P, shared_by_user_id: alice.id, shared_with_email: bob.email, role: "viewer" },
            { playbook_id: P, shared_by_user_id: alice.id, shared_with_email: carol.email, role: "editor" },
            { playbook_id: P, shared_by_user_id: alice.id, shared_with_email: dave.email, role: "owner" },
            { playbook_id: P, shared_by_user_id: alice.id, shared_with_email: eve.email, role: "editor" },
        ]);
        await seed("playbook_org_access_overrides", [
            { playbook_id: OPUB, org_id: org, user_id: dan.id, role: "deny" },
            { playbook_id: OPUB, org_id: org, user_id: oscar.id, role: "editor" },
            { playbook_id: OPRIV, org_id: org, user_id: oscar.id, role: "editor" },
            { playbook_id: OPRIV, org_id: org, user_id: mike.id, role: "viewer" },
            { playbook_id: OPRIV, org_id: org, user_id: olga.id, role: "viewer" },
            { playbook_id: OPRIV_OSCAR, org_id: org, user_id: dan.id, role: "owner" },
            { playbook_id: LARRY_PRIV, org_id: org, user_id: mike.id, role: "editor" },
        ]);
        await seed("playbook_sources", [
            {
                id: SOURCE,
                playbook_id: P,
                filename: "policy.docx",
                file_type: "docx",
                storage_key: `playbooks/${alice.id}/${P}/sources/${SOURCE}.docx`,
                size_bytes: 10,
                extracted_text: "policy",
                text_length: 6,
                created_by: alice.id,
            },
        ]);
        await seed("playbook_runs", [
            runRow(RUN_ALICE, P, alice.id),
            runRow(RUN_BOB, P, bob.id),
            runRow(RUN_OPUB, OPUB, mike.id),
        ]);
        await seed("playbook_imports", [
            importRow(IMPORT_ALICE, alice.id),
            importRow(IMPORT_BOB, bob.id),
        ]);
        await seed("documents", [
            { id: DOC_ALICE, user_id: alice.id },
            { id: DOC_MALLORY, user_id: mallory.id },
        ]);
        // The deleted organization: its members keep their rows but no access.
        sql(
            `update public.organizations set deleted_at = now(), purge_after = now() + interval '30 days' where id = '${deletedOrg}'`,
        );
        // larry leaves O: his private playbook stays, unreachable even to him.
        const left = await admin().from("org_members").delete().eq("org_id", org).eq("user_id", larry.id);
        if (left.error) throw left.error;
    }, 120_000);

    afterAll(async () => {
        if (!stack) return;
        await admin().from("playbooks").delete().in("id", playbookIds ?? []);
        await admin().from("documents").delete().in("id", [DOC_ALICE, DOC_MALLORY]);
        await admin().from("organizations").delete().in("id", [org, deletedOrg]);
        await stack.cleanup();
    });

    // ---------------------------------------------------------------------
    // The access rule
    // ---------------------------------------------------------------------

    describe("authz.playbook_role is the SQL twin of the module's rule", () => {
        async function tsRoles(user: RlsUser) {
            // The caller's confirmed address, as requireAuth sets it.
            const email = user === eve ? "" : user.email;
            const { data: memberships } = await admin()
                .from("org_members")
                .select("org_id, role, organizations!inner(id)")
                .is("organizations.deleted_at", null)
                .eq("user_id", user.id);
            const orgRoles = new Map(
                ((memberships ?? []) as { org_id: string; role: OrgRole }[]).map((entry) => [
                    entry.org_id,
                    entry.role,
                ]),
            );
            const { data: rows } = await admin()
                .from("playbooks")
                .select("id, user_id, org_id, visibility")
                .in("id", playbookIds);
            const listed = await resolvePlaybookRoles(
                asDb(admin()),
                (rows ?? []) as PlaybookAccessRow[],
                user.id,
                email,
                orgRoles,
            );
            const single = new Map<string, string | null>();
            for (const id of playbookIds) {
                try {
                    single.set(id, (await operations.getPlaybook(user.id, id, admin(), email)).role);
                } catch {
                    single.set(id, null);
                }
            }
            return { listed, single };
        }

        it("agrees with resolvePlaybookRole and getPlaybook for every user and playbook", async () => {
            const list = playbookIds.map((id) => `'${id}'::uuid`).join(",");
            let compared = 0;
            for (const user of users) {
                const { listed, single } = await tsRoles(user);
                const sqlRoles = JSON.parse(
                    asUser(
                        user,
                        `(select json_object_agg(b.id, authz.playbook_role(b.id)) from unnest(array[${list}]) as b(id))`,
                    ),
                ) as Record<string, string | null>;
                const sqlIds = asUser(
                    user,
                    `(select coalesce(string_agg(x::text, ',' order by x::text), '') from authz.playbook_ids() x where x in (${list}))`,
                )
                    .split(",")
                    .filter(Boolean);
                for (const id of playbookIds) {
                    const expected = listed.get(id) ?? null;
                    expect({ user: user.email, id, role: sqlRoles[id] }).toEqual({
                        user: user.email,
                        id,
                        role: expected,
                    });
                    expect({ user: user.email, id, role: single.get(id) }).toEqual({
                        user: user.email,
                        id,
                        role: expected,
                    });
                    compared += 1;
                }
                expect(sqlIds).toEqual(
                    playbookIds.filter((id) => sqlRoles[id] !== null).sort(),
                );
            }
            expect(compared).toBe(users.length * playbookIds.length);
        });

        it("gives the expected literal roles", () => {
            const role = (user: RlsUser, id: string) =>
                asUser(user, `authz.playbook_role('${id}')`);
            expect(role(alice, P)).toBe("owner");
            expect(role(bob, P)).toBe("viewer");
            expect(role(carol, P)).toBe("editor");
            expect(role(dave, P)).toBe("owner");
            expect(role(eve, P)).toBe("<null>"); // unconfirmed address
            expect(role(mallory, P)).toBe("<null>");
            expect(role(olga, OPUB)).toBe("owner"); // organization owner, public
            expect(role(olga, OPRIV)).toBe("viewer"); // private: only what she was given
            expect(role(olga, OPRIV_OSCAR)).toBe("<null>");
            expect(role(adam, OPUB)).toBe("viewer"); // admins get nothing extra
            expect(role(adam, OPRIV)).toBe("<null>");
            expect(role(dan, OPUB)).toBe("<null>"); // denied
            expect(role(dan, OPRIV_OSCAR)).toBe("owner");
            expect(role(oscar, OPUB)).toBe("editor");
            expect(role(mike, OPUB)).toBe("viewer");
            expect(role(mike, LARRY_PRIV)).toBe("editor");
            expect(role(larry, LARRY_PRIV)).toBe("<null>"); // left the organization
            expect(role(larry, OPUB)).toBe("<null>");
            expect(role(alice, DPUB)).toBe("<null>"); // deleted organization
            expect(role(olga, DPUB)).toBe("<null>");
        });
    });

    // ---------------------------------------------------------------------
    // playbooks
    // ---------------------------------------------------------------------

    describe("playbooks", () => {
        it("lists exactly the playbooks each user can open", async () => {
            const expected: [RlsUser, string[]][] = [
                [alice, [P, OPUB, OPRIV]],
                [bob, [P, P2]],
                [carol, [P]],
                [dave, [P]],
                [eve, []],
                [mallory, []],
                [olga, [OPUB, OPRIV]],
                [adam, [OPUB]],
                [mike, [OPUB, OPRIV, LARRY_PRIV]],
                [dan, [OPRIV_OSCAR]],
                [oscar, [OPUB, OPRIV, OPRIV_OSCAR]],
                [larry, []],
            ];
            for (const [user, visible] of expected) {
                const { data, error } = await user.db.from("playbooks").select("id");
                expect(error).toBeNull();
                expect({ user: user.email, ids: ids(data) }).toEqual({
                    user: user.email,
                    ids: [...visible].sort(),
                });
            }
        });

        it("reads nothing by id without access", async () => {
            expect(await outcome(mallory.db.from("playbooks").select("*").eq("id", P))).toEqual({ rows: 0, errorCode: null });
            expect(await outcome(eve.db.from("playbooks").select("*").eq("id", P))).toEqual({ rows: 0, errorCode: null });
            expect(await outcome(dan.db.from("playbooks").select("*").eq("id", OPUB))).toEqual({ rows: 0, errorCode: null });
        });

        it("creates a playbook only as its creator, in a workspace the caller belongs to", async () => {
            const own = randomUUID();
            const created = await alice.db.from("playbooks").insert(playbook(own, alice.id, null));
            expect(created.error).toBeNull();
            expect(await row("playbooks", own)).toMatchObject({ user_id: alice.id, source_storage_key: null });
            playbookIds.push(own);

            const inOrg = randomUUID();
            expect((await mike.db.from("playbooks").insert(playbook(inOrg, mike.id, org, "organization"))).error).toBeNull();
            playbookIds.push(inOrg);

            const forged = randomUUID();
            const asOther = await mallory.db.from("playbooks").insert(playbook(forged, alice.id, null));
            expect(asOther.error?.code).toBe("42501");
            const notMember = await mallory.db.from("playbooks").insert(playbook(forged, mallory.id, org));
            expect(notMember.error?.code).toBe("42501");
            const deleted = await alice.db.from("playbooks").insert(playbook(forged, alice.id, deletedOrg));
            expect(deleted.error?.code).toBe("42501");
            const left = await larry.db.from("playbooks").insert(playbook(forged, larry.id, org));
            expect(left.error?.code).toBe("42501");
            expect(await row("playbooks", forged)).toBeNull();
        });

        it("never accepts a storage key, source file name or import model from a user", async () => {
            for (const column of ["source_storage_key", "source_filename", "import_model"]) {
                const id = randomUUID();
                const inserted = await alice.db
                    .from("playbooks")
                    .insert({ ...playbook(id, alice.id, null), [column]: `playbooks/${mallory.id}/x/source.docx` });
                expect(inserted.error?.code).toBe("42501");
                expect(await row("playbooks", id)).toBeNull();
                const updated = await alice.db
                    .from("playbooks")
                    .update({ [column]: `documents/${mallory.id}/secret.docx` })
                    .eq("id", P);
                expect(updated.error?.code).toBe("42501");
            }
            expect(await row("playbooks", P)).toMatchObject({ source_storage_key: null, source_filename: null });
        });

        it("lets editors edit, and nobody move a playbook to another owner or organization", async () => {
            const edited = await carol.db.from("playbooks").update({ name: "carol edit" }).eq("id", P).select("id");
            expect(edited.error).toBeNull();
            expect(edited.data).toHaveLength(1);
            expect(await row("playbooks", P)).toMatchObject({ name: "carol edit" });

            const oscarEdit = await oscar.db.from("playbooks").update({ description: "oscar" }).eq("id", OPRIV).select("id");
            expect(oscarEdit.data).toHaveLength(1);

            for (const [user, id] of [[bob, P], [mallory, P], [eve, P], [dan, OPUB], [adam, OPUB], [olga, OPRIV], [larry, LARRY_PRIV]] as const) {
                const denied = await user.db.from("playbooks").update({ name: "hijack" }).eq("id", id).select("id");
                expect({ user: user.email, rows: denied.data?.length ?? 0 }).toEqual({ user: user.email, rows: 0 });
            }
            expect((await row("playbooks", P))?.name).toBe("carol edit");
            expect((await row("playbooks", OPUB))?.name).not.toBe("hijack");

            for (const change of [{ user_id: mallory.id }, { org_id: org }, { id: randomUUID() }, { created_at: "2000-01-01T00:00:00Z" }]) {
                const moved = await alice.db.from("playbooks").update(change).eq("id", P);
                expect(moved.error?.code).toBe("42501");
            }
            expect(await row("playbooks", P)).toMatchObject({ user_id: alice.id, org_id: null });
        });

        it("changes visibility for owners only", async () => {
            const byEditor = await oscar.db.from("playbooks").update({ visibility: "organization" }).eq("id", OPRIV);
            expect(byEditor.error?.code).toBe("42501");
            expect((await row("playbooks", OPRIV))?.visibility).toBe("private");

            const byOwner = await alice.db.from("playbooks").update({ visibility: "organization" }).eq("id", OPRIV).select("id");
            expect(byOwner.error).toBeNull();
            expect((await row("playbooks", OPRIV))?.visibility).toBe("organization");
            await alice.db.from("playbooks").update({ visibility: "private" }).eq("id", OPRIV);
            expect((await row("playbooks", OPRIV))?.visibility).toBe("private");
        });

        it("deletes for owners only, including an organization owner on a public playbook", async () => {
            const byShareOwner = randomUUID();
            await seed("playbooks", [playbook(byShareOwner, alice.id, null)]);
            await seed("playbook_shares", [
                { playbook_id: byShareOwner, shared_with_email: dave.email, role: "owner" },
                { playbook_id: byShareOwner, shared_with_email: carol.email, role: "editor" },
            ]);
            expect((await carol.db.from("playbooks").delete().eq("id", byShareOwner).select("id")).data).toHaveLength(0);
            expect((await mallory.db.from("playbooks").delete().eq("id", byShareOwner).select("id")).data).toHaveLength(0);
            expect(await row("playbooks", byShareOwner)).not.toBeNull();
            expect((await dave.db.from("playbooks").delete().eq("id", byShareOwner).select("id")).data).toHaveLength(1);
            expect(await row("playbooks", byShareOwner)).toBeNull();

            const orgPublic = randomUUID();
            const orgPrivate = randomUUID();
            await seed("playbooks", [
                playbook(orgPublic, mike.id, org, "organization"),
                playbook(orgPrivate, mike.id, org),
            ]);
            playbookIds.push(orgPrivate);
            expect((await adam.db.from("playbooks").delete().eq("id", orgPublic).select("id")).data).toHaveLength(0);
            expect((await olga.db.from("playbooks").delete().eq("id", orgPrivate).select("id")).data).toHaveLength(0);
            expect(await row("playbooks", orgPrivate)).not.toBeNull();
            expect((await olga.db.from("playbooks").delete().eq("id", orgPublic).select("id")).data).toHaveLength(1);
            expect(await row("playbooks", orgPublic)).toBeNull();
        });

        it("drops a removed share or membership at once", async () => {
            const temp = randomUUID();
            await seed("playbooks", [playbook(temp, alice.id, null)]);
            playbookIds.push(temp);
            await seed("playbook_shares", [{ playbook_id: temp, shared_with_email: mallory.email, role: "editor" }]);
            expect((await mallory.db.from("playbooks").select("id").eq("id", temp)).data).toHaveLength(1);
            await admin().from("playbook_shares").delete().eq("playbook_id", temp);
            expect((await mallory.db.from("playbooks").select("id").eq("id", temp)).data).toHaveLength(0);
            expect((await mallory.db.from("playbooks").update({ name: "late" }).eq("id", temp).select("id")).data).toHaveLength(0);
        });
    });

    // ---------------------------------------------------------------------
    // playbook_runs
    // ---------------------------------------------------------------------

    describe("playbook_runs", () => {
        it("shows each user only their own runs", async () => {
            expect(ids((await alice.db.from("playbook_runs").select("id")).data)).toEqual([RUN_ALICE]);
            expect(ids((await bob.db.from("playbook_runs").select("id")).data)).toEqual([RUN_BOB]);
            expect(ids((await mike.db.from("playbook_runs").select("id")).data)).toEqual([RUN_OPUB]);
            expect(ids((await mallory.db.from("playbook_runs").select("id")).data)).toEqual([]);
            // Not even the playbook's owner reads another user's run.
            expect((await alice.db.from("playbook_runs").select("id").eq("id", RUN_BOB)).data).toHaveLength(0);
        });

        it("records a running run of a playbook and document the caller can open", async () => {
            const id = randomUUID();
            const ok = await bob.db.from("playbook_runs").insert({ ...runRow(id, P, bob.id), findings_json: [] });
            expect(ok.error).toBeNull();
            expect(await row("playbook_runs", id)).toMatchObject({ user_id: bob.id, status: "running" });

            const withDoc = randomUUID();
            expect((await alice.db.from("playbook_runs").insert(runRow(withDoc, P, alice.id, { document_id: DOC_ALICE }))).error).toBeNull();

            const refused: [RlsUser, Record<string, unknown>][] = [
                [bob, runRow(randomUUID(), OPRIV, bob.id)], // cannot open the playbook
                [bob, runRow(randomUUID(), P, alice.id)], // someone else's run
                [bob, runRow(randomUUID(), P, bob.id, { status: "completed" })],
                [bob, runRow(randomUUID(), P, bob.id, { findings_json: [{ forged: true }] })],
                [alice, runRow(randomUUID(), P, alice.id, { document_id: DOC_MALLORY })], // her document
                [eve, runRow(randomUUID(), P, eve.id)],
            ];
            for (const [user, value] of refused) {
                const result = await user.db.from("playbook_runs").insert(value);
                expect({ id: value.id, code: result.error?.code }).toEqual({ id: value.id, code: "42501" });
                expect(await row("playbook_runs", String(value.id))).toBeNull();
            }
            for (const column of ["summary", "error", "edited_version_id", "completed_at"]) {
                const value = runRow(randomUUID(), P, bob.id, {
                    [column]: column === "edited_version_id" ? randomUUID() : column === "completed_at" ? new Date().toISOString() : "x",
                });
                expect((await bob.db.from("playbook_runs").insert(value)).error?.code).toBe("42501");
            }
        });

        it("lets a running run be failed by its runner, and nothing else", async () => {
            const id = randomUUID();
            await seed("playbook_runs", [runRow(id, P, bob.id)]);
            const failed = await bob.db
                .from("playbook_runs")
                .update({ status: "failed", error: "stopped", completed_at: new Date().toISOString() })
                .eq("id", id)
                .select("id");
            expect(failed.data).toHaveLength(1);
            expect(await row("playbook_runs", id)).toMatchObject({ status: "failed", error: "stopped" });
            // A finished run is final.
            const reopen = await bob.db.from("playbook_runs").update({ status: "running" }).eq("id", id).select("id");
            expect(reopen.data).toHaveLength(0);
            expect((await row("playbook_runs", id))?.status).toBe("failed");

            const running = randomUUID();
            await seed("playbook_runs", [runRow(running, P, bob.id)]);
            const complete = await bob.db.from("playbook_runs").update({ status: "completed" }).eq("id", running);
            expect(complete.error?.code).toBe("42501");
            for (const value of [{ summary: "s" }, { findings_json: [] }, { edited_version_id: randomUUID() }, { user_id: alice.id }, { playbook_id: P2 }, { content_json: {} }, { document_id: DOC_ALICE }]) {
                expect((await bob.db.from("playbook_runs").update(value).eq("id", running)).error?.code).toBe("42501");
            }
            const other = await bob.db.from("playbook_runs").update({ status: "failed" }).eq("id", RUN_ALICE).select("id");
            expect(other.data).toHaveLength(0);
            expect((await row("playbook_runs", RUN_ALICE))?.status).toBe("running");
        });

        it("deletes only the caller's own runs", async () => {
            const id = randomUUID();
            await seed("playbook_runs", [runRow(id, P, bob.id, { status: "completed" })]);
            expect((await alice.db.from("playbook_runs").delete().eq("id", id).select("id")).data).toHaveLength(0);
            expect(await row("playbook_runs", id)).not.toBeNull();
            expect((await bob.db.from("playbook_runs").delete().eq("id", id).select("id")).data).toHaveLength(1);
            expect(await row("playbook_runs", id)).toBeNull();
        });

        it("hides a run once its playbook can no longer be opened", async () => {
            const temp = randomUUID();
            const run = randomUUID();
            await seed("playbooks", [playbook(temp, alice.id, null)]);
            playbookIds.push(temp);
            await seed("playbook_shares", [{ playbook_id: temp, shared_with_email: mallory.email, role: "viewer" }]);
            await seed("playbook_runs", [runRow(run, temp, mallory.id)]);
            expect((await mallory.db.from("playbook_runs").select("id").eq("id", run)).data).toHaveLength(1);
            await admin().from("playbook_shares").delete().eq("playbook_id", temp);
            expect((await mallory.db.from("playbook_runs").select("id").eq("id", run)).data).toHaveLength(0);
        });
    });

    // ---------------------------------------------------------------------
    // playbook_imports
    // ---------------------------------------------------------------------

    describe("playbook_imports", () => {
        it("shows each user only their own attempts", async () => {
            expect(ids((await alice.db.from("playbook_imports").select("id")).data)).toEqual([IMPORT_ALICE]);
            expect(ids((await bob.db.from("playbook_imports").select("id")).data)).toEqual([IMPORT_BOB]);
            expect(ids((await mallory.db.from("playbook_imports").select("id")).data)).toEqual([]);
        });

        it("records a running attempt for the caller only", async () => {
            const id = randomUUID();
            expect((await bob.db.from("playbook_imports").insert(importRow(id, bob.id, { org_id: null }))).error).toBeNull();
            expect(await row("playbook_imports", id)).toMatchObject({ user_id: bob.id, status: "running" });
            const refused = [
                importRow(randomUUID(), alice.id),
                importRow(randomUUID(), bob.id, { status: "completed" }),
                importRow(randomUUID(), bob.id, { org_id: org }), // not a member
            ];
            for (const value of refused) {
                expect((await bob.db.from("playbook_imports").insert(value)).error?.code).toBe("42501");
                expect(await row("playbook_imports", String(value.id))).toBeNull();
            }
            for (const column of ["target_updated_at", "error", "completed_at"]) {
                const value = importRow(randomUUID(), bob.id, { [column]: column === "error" ? "x" : new Date().toISOString() });
                expect((await bob.db.from("playbook_imports").insert(value)).error?.code).toBe("42501");
            }
        });

        it("advances or fails a running attempt, and holds a playbook only for an editor", async () => {
            const id = randomUUID();
            await seed("playbook_imports", [importRow(id, bob.id, { playbook_id: P })]);
            expect((await bob.db.from("playbook_imports").update({ stage: "checking_model" }).eq("id", id).select("id")).data).toHaveLength(1);
            // bob only views P: he may not hold it against its editors.
            const hold = await bob.db.from("playbook_imports").update({ target_updated_at: new Date().toISOString() }).eq("id", id);
            expect(hold.error?.code).toBe("42501");
            expect((await row("playbook_imports", id))?.target_updated_at).toBeNull();
            expect((await bob.db.from("playbook_imports").update({ status: "completed" }).eq("id", id)).error?.code).toBe("42501");
            for (const value of [{ playbook_id: P2 }, { user_id: alice.id }, { filename: "x" }, { model: "x" }]) {
                expect((await bob.db.from("playbook_imports").update(value).eq("id", id)).error?.code).toBe("42501");
            }
            expect((await bob.db.from("playbook_imports").update({ status: "failed", error: "refused" }).eq("id", id).select("id")).data).toHaveLength(1);
            expect((await bob.db.from("playbook_imports").update({ status: "running" }).eq("id", id).select("id")).data).toHaveLength(0);
            expect((await row("playbook_imports", id))?.status).toBe("failed");

            const carolImport = randomUUID();
            await seed("playbook_imports", [importRow(carolImport, carol.id, { playbook_id: P })]);
            expect((await carol.db.from("playbook_imports").update({ target_updated_at: new Date().toISOString() }).eq("id", carolImport).select("id")).data).toHaveLength(1);
            expect((await mallory.db.from("playbook_imports").update({ stage: "x" }).eq("id", IMPORT_ALICE).select("id")).data).toHaveLength(0);
        });

        it("is deleted only by its importer, running or not", async () => {
            // One still compiling too: Privacy & Data cancels its job first
            // (cancel_playbook_work), and it saves nothing once its row is gone.
            const compiling = randomUUID();
            await seed("playbook_imports", [importRow(compiling, bob.id, { status: "running" })]);
            expect((await mallory.db.from("playbook_imports").delete().eq("id", compiling).select("id")).data).toEqual([]);
            expect((await bob.db.from("playbook_imports").delete().eq("id", compiling).select("id")).data).toHaveLength(1);
            const done = randomUUID();
            await seed("playbook_imports", [importRow(done, bob.id, { status: "failed" })]);
            expect((await mallory.db.from("playbook_imports").delete().eq("id", done).select("id")).data).toEqual([]);
            expect((await bob.db.from("playbook_imports").delete().eq("id", done).select("id")).data).toHaveLength(1);
            expect(await row("playbook_imports", done)).toBeNull();
        });
    });

    // ---------------------------------------------------------------------
    // playbook_sources and the storage cleanup trigger
    // ---------------------------------------------------------------------

    describe("playbook_sources", () => {
        it("is read by the playbook's viewers only", async () => {
            expect(ids((await bob.db.from("playbook_sources").select("id")).data)).toEqual([SOURCE]);
            expect(ids((await mallory.db.from("playbook_sources").select("id")).data)).toEqual([]);
            expect(ids((await eve.db.from("playbook_sources").select("id")).data)).toEqual([]);
        });

        it("is never written directly", async () => {
            const forged = {
                id: randomUUID(),
                playbook_id: P,
                filename: "x.docx",
                file_type: "docx",
                storage_key: `documents/${mallory.id}/secret.docx`,
                size_bytes: 1,
            };
            expect((await carol.db.from("playbook_sources").insert(forged)).error?.code).toBe("42501");
            expect((await carol.db.from("playbook_sources").update({ storage_key: forged.storage_key }).eq("id", SOURCE)).error?.code).toBe("42501");
            expect((await carol.db.from("playbook_sources").update({ filename: "y" }).eq("id", SOURCE)).error?.code).toBe("42501");
            expect((await row("playbook_sources", SOURCE))?.storage_key).toBe(`playbooks/${alice.id}/${P}/sources/${SOURCE}.docx`);
        });

        it("adds a source under a key the database derives, for editors only", async () => {
            const args = (user: RlsUser, sourceId = randomUUID(), playbookId = P) => ({
                p_playbook_id: playbookId,
                p_user_id: user.id,
                p_user_email: user.email,
                p_source_id: sourceId,
                p_filename: "../../escape.docx",
                p_file_type: "docx",
                p_size_bytes: 100,
                p_extracted_text: "text",
            });
            const sourceId = randomUUID();
            const added = await carol.db.rpc("add_playbook_source", args(carol, sourceId));
            expect(added.error).toBeNull();
            expect(added.data).toBe(`playbooks/${alice.id}/${P}/sources/${sourceId}.docx`);
            expect(await row("playbook_sources", sourceId)).toMatchObject({
                storage_key: `playbooks/${alice.id}/${P}/sources/${sourceId}.docx`,
                created_by: carol.id,
                text_length: 4,
            });

            expect((await bob.db.rpc("add_playbook_source", args(bob))).error?.code).toBe("42501");
            expect((await mallory.db.rpc("add_playbook_source", args(mallory))).error?.code).toBe("42501");
            expect((await mallory.db.rpc("add_playbook_source", { ...args(mallory), p_user_id: carol.id })).error?.code).toBe("42501");
            expect((await mallory.db.rpc("add_playbook_source", { ...args(mallory), p_user_id: carol.id, p_user_email: carol.email })).error?.code).toBe("42501");
            expect((await carol.db.rpc("add_playbook_source", { ...args(carol), p_file_type: "exe" })).error?.code).toBe("22023");
            expect((await carol.db.rpc("add_playbook_source", { ...args(carol), p_size_bytes: 0 })).error?.code).toBe("22023");
            // A storage key is not a parameter at all.
            expect((await carol.db.rpc("add_playbook_source", { ...args(carol), p_storage_key: "documents/x" })).error).not.toBeNull();
        });

        it("keeps a playbook to 20 sources", async () => {
            const book = randomUUID();
            await seed("playbooks", [playbook(book, alice.id, null)]);
            playbookIds.push(book);
            for (let index = 0; index < 20; index += 1) {
                const result = await alice.db.rpc("add_playbook_source", {
                    p_playbook_id: book, p_user_id: alice.id, p_user_email: alice.email,
                    p_source_id: randomUUID(), p_filename: `s${index}.pdf`, p_file_type: "pdf",
                    p_size_bytes: 1, p_extracted_text: "",
                });
                expect(result.error).toBeNull();
            }
            const over = await alice.db.rpc("add_playbook_source", {
                p_playbook_id: book, p_user_id: alice.id, p_user_email: alice.email,
                p_source_id: randomUUID(), p_filename: "s.pdf", p_file_type: "pdf",
                p_size_bytes: 1, p_extracted_text: "",
            });
            expect(over.error?.code).toBe("22023");
        });

        it("deletes for editors and queues cleanup of exactly the row's own key", async () => {
            const sourceId = randomUUID();
            const key = `playbooks/${alice.id}/${P}/sources/${sourceId}.pdf`;
            expect((await carol.db.rpc("add_playbook_source", {
                p_playbook_id: P, p_user_id: carol.id, p_user_email: carol.email, p_source_id: sourceId,
                p_filename: "a.pdf", p_file_type: "pdf", p_size_bytes: 5, p_extracted_text: "",
            })).error).toBeNull();
            expect((await bob.db.from("playbook_sources").delete().eq("id", sourceId).select("id")).data).toHaveLength(0);
            expect((await mallory.db.from("playbook_sources").delete().eq("id", sourceId).select("id")).data).toHaveLength(0);
            expect(await row("playbook_sources", sourceId)).not.toBeNull();
            const queuedBefore = Number(sql(`select count(*) from public.db_jobs where kind = 'storage.cleanup' and payload->'keys' ? '${key}'`));
            expect(queuedBefore).toBe(0);
            const removed = await carol.db.from("playbook_sources").delete().eq("id", sourceId).select("storage_key");
            expect(removed.error).toBeNull();
            expect(removed.data).toEqual([{ storage_key: key }]);
            expect(await row("playbook_sources", sourceId)).toBeNull();
            expect(sql(`select payload::text from public.db_jobs where kind = 'storage.cleanup' and payload->'keys' ? '${key}'`)).toBe(
                JSON.stringify({ keys: [key] }).replace(/,/g, ", ").replace(/:/g, ": "),
            );
        });

        it("queues a deleted playbook's files, which only the worker could have recorded", async () => {
            const book = randomUUID();
            const workerKey = `playbooks/${alice.id}/${book}/source-${randomUUID()}.docx`;
            await seed("playbooks", [{ ...playbook(book, alice.id, null), source_storage_key: workerKey }]);
            const sourceId = randomUUID();
            await alice.db.rpc("add_playbook_source", {
                p_playbook_id: book, p_user_id: alice.id, p_user_email: alice.email, p_source_id: sourceId,
                p_filename: "a.docx", p_file_type: "docx", p_size_bytes: 5, p_extracted_text: "",
            });
            const before = Number(sql("select count(*) from public.db_jobs where kind = 'storage.cleanup'"));
            expect((await alice.db.from("playbooks").delete().eq("id", book).select("id")).data).toHaveLength(1);
            const queued = sql(
                `select string_agg(payload->'keys'->>0, ',' order by payload->'keys'->>0) from public.db_jobs where kind = 'storage.cleanup' and (payload->'keys' ? '${workerKey}' or payload->'keys' ? 'playbooks/${alice.id}/${book}/sources/${sourceId}.docx')`,
            );
            expect(queued.split(",").sort()).toEqual(
                [workerKey, `playbooks/${alice.id}/${book}/sources/${sourceId}.docx`].sort(),
            );
            expect(Number(sql("select count(*) from public.db_jobs where kind = 'storage.cleanup'")) - before).toBe(2);
        });
    });

    // ---------------------------------------------------------------------
    // Permission rows
    // ---------------------------------------------------------------------

    describe("playbook_shares and playbook_org_access_overrides", () => {
        it("shows a personal playbook's recipients to its viewers and a grant to its holder", async () => {
            expect((await bob.db.from("playbook_shares").select("id").eq("playbook_id", P)).data).toHaveLength(4);
            expect((await mallory.db.from("playbook_shares").select("id")).data).toHaveLength(0);
            // eve's address matches a grant she cannot use.
            expect((await eve.db.from("playbook_shares").select("id")).data).toHaveLength(0);
        });

        it("shows deny overrides to the playbook's owners and the denied member only", async () => {
            const read = async (user: RlsUser) =>
                ((await user.db.from("playbook_org_access_overrides").select("user_id, role").eq("playbook_id", OPUB)).data ?? [])
                    .map((entry) => `${entry.user_id === dan.id ? "dan" : entry.user_id === oscar.id ? "oscar" : "?"}:${entry.role}`)
                    .sort();
            expect(await read(alice)).toEqual(["dan:deny", "oscar:editor"]);
            expect(await read(olga)).toEqual(["dan:deny", "oscar:editor"]);
            expect(await read(mike)).toEqual(["oscar:editor"]);
            expect(await read(dan)).toEqual(["dan:deny"]);
            expect(await read(mallory)).toEqual([]);
            expect(await read(larry)).toEqual([]);
        });

        it("refuses every direct write", async () => {
            const share = { playbook_id: P, shared_with_email: mallory.email, role: "owner" };
            expect((await mallory.db.from("playbook_shares").insert(share)).error?.code).toBe("42501");
            expect((await alice.db.from("playbook_shares").insert(share)).error?.code).toBe("42501");
            expect((await alice.db.from("playbook_shares").update({ role: "owner" }).eq("playbook_id", P)).error?.code).toBe("42501");
            expect((await alice.db.from("playbook_shares").update({ shared_with_email: mallory.email }).eq("playbook_id", P)).error?.code).toBe("42501");
            expect((await alice.db.from("playbook_shares").delete().eq("playbook_id", P)).error?.code).toBe("42501");
            const override = { playbook_id: OPUB, org_id: org, user_id: mike.id, role: "owner" };
            expect((await mike.db.from("playbook_org_access_overrides").insert(override)).error?.code).toBe("42501");
            expect((await alice.db.from("playbook_org_access_overrides").update({ role: "owner" }).eq("playbook_id", OPUB)).error?.code).toBe("42501");
            expect((await dan.db.from("playbook_org_access_overrides").delete().eq("user_id", dan.id)).error?.code).toBe("42501");
            expect((await admin().from("playbook_shares").select("id").eq("playbook_id", P)).data).toHaveLength(4);
            expect((await row("playbook_org_access_overrides", ((await admin().from("playbook_org_access_overrides").select("id").eq("user_id", dan.id).eq("playbook_id", OPUB).single()).data as { id: string }).id))?.role).toBe("deny");
        });

        it("shares a personal playbook through share_playbook, for owners only", async () => {
            const call = (user: RlsUser, extra: Record<string, unknown> = {}) =>
                user.db.rpc("share_playbook", {
                    p_playbook_id: P,
                    p_user_id: user.id,
                    p_user_email: user.email,
                    p_emails: [mallory.email.toUpperCase()],
                    p_role: "viewer",
                    ...extra,
                });
            expect((await call(bob)).error?.code).toBe("42501"); // a viewer
            expect((await call(carol)).error?.code).toBe("42501"); // an editor
            expect((await call(mallory, { p_emails: [mallory.email] })).error?.code).toBe("42501");
            expect((await call(mallory, { p_user_id: alice.id })).error?.code).toBe("42501");
            expect((await call(mallory, { p_user_id: alice.id, p_user_email: alice.email })).error?.code).toBe("42501");
            expect((await call(eve)).error?.code).toBe("42501");
            expect(await outcome(admin().from("playbook_shares").select("id").eq("shared_with_email", mallory.email))).toEqual({ rows: 0, errorCode: null });

            const missing = await call(alice, { p_emails: ["nobody-at-all@test.local"] });
            expect(missing.error?.code).toBe("22023");
            expect(missing.error?.message).toBe("nobody-at-all@test.local does not belong to a Mike user.");
            expect((await call(alice, { p_role: "deny" })).error?.message).toBe("Choose owner, editor or viewer.");
            expect((await call(alice, { p_emails: [alice.email] })).error?.message).toBe("You cannot share a playbook with yourself.");
            expect((await call(alice, { p_emails: [] })).error?.message).toBe("Add between 1 and 50 email addresses.");

            expect((await call(alice)).error).toBeNull();
            expect((await admin().from("playbook_shares").select("role, shared_by_user_id").eq("playbook_id", P).eq("shared_with_email", mallory.email).single()).data).toEqual({ role: "viewer", shared_by_user_id: alice.id });
            expect((await call(dave, { p_role: "editor" })).error).toBeNull(); // owner by share
            expect((await admin().from("playbook_shares").select("role").eq("playbook_id", P).eq("shared_with_email", mallory.email).single()).data?.role).toBe("editor");
            expect(asUser(mallory, `authz.playbook_role('${P}')`)).toBe("editor");

            const share = (await admin().from("playbook_shares").select("id").eq("playbook_id", P).eq("shared_with_email", mallory.email).single()).data as { id: string };
            const revoke = (user: RlsUser, grant = share.id) =>
                user.db.rpc("revoke_playbook_access", { p_playbook_id: P, p_user_id: user.id, p_user_email: user.email, p_grant_id: grant });
            expect((await revoke(carol)).error?.code).toBe("42501");
            expect((await revoke(mallory)).error?.code).toBe("42501");
            expect(await row("playbook_shares", share.id)).not.toBeNull();
            expect((await revoke(alice)).data).toBe(true);
            expect(await row("playbook_shares", share.id)).toBeNull();
            expect((await revoke(alice)).data).toBe(false);
            expect(asUser(mallory, `authz.playbook_role('${P}')`)).toBe("<null>");
        });

        it("gives organization members a role through share_playbook, for owners only", async () => {
            const call = (user: RlsUser, playbookId: string, emails: string[], role: string) =>
                user.db.rpc("share_playbook", {
                    p_playbook_id: playbookId, p_user_id: user.id, p_user_email: user.email, p_emails: emails, p_role: role,
                });
            expect((await call(oscar, OPRIV, [adam.email], "editor")).error?.code).toBe("42501"); // an editor
            expect((await call(olga, OPRIV, [adam.email], "owner")).error?.code).toBe("42501"); // org owner, private
            expect((await call(alice, OPRIV, [mallory.email], "viewer")).error?.message).toBe("Only current organization members can be assigned a role");
            expect((await call(alice, OPRIV, [larry.email], "viewer")).error?.message).toBe("Only current organization members can be assigned a role");
            expect((await call(alice, OPUB, [olga.email], "deny")).error?.message).toBe("Organization owners always own a public item");
            expect((await call(dan, OPRIV_OSCAR, [oscar.email], "viewer")).error?.message).toBe("The creator is always an owner");
            expect((await call(alice, OPRIV, [adam.email], "maintainer")).error?.message).toBe("Choose owner, editor, viewer or deny.");
            // One refused address refuses the whole batch.
            expect((await call(alice, OPRIV, [adam.email, mallory.email], "editor")).error?.code).toBe("22023");
            expect(asUser(adam, `authz.playbook_role('${OPRIV}')`)).toBe("<null>");

            expect((await call(alice, OPRIV, [adam.email], "editor")).error).toBeNull();
            expect(asUser(adam, `authz.playbook_role('${OPRIV}')`)).toBe("editor");
            expect((await admin().from("playbook_org_access_overrides").select("assigned_by, org_id").eq("playbook_id", OPRIV).eq("user_id", adam.id).single()).data).toEqual({ assigned_by: alice.id, org_id: org });
            expect((await call(dan, OPRIV_OSCAR, [adam.email], "deny")).error).toBeNull(); // owner by override

            const revoke = (user: RlsUser, grant: string) =>
                user.db.rpc("revoke_playbook_access", { p_playbook_id: OPRIV, p_user_id: user.id, p_user_email: user.email, p_grant_id: grant });
            expect((await revoke(oscar, adam.id)).error?.code).toBe("42501");
            expect((await revoke(alice, adam.id)).data).toBe(true);
            expect(asUser(adam, `authz.playbook_role('${OPRIV}')`)).toBe("<null>");
        });

        it("gives a member with an unconfirmed address nothing, and lifts no wall from one", async () => {
            const notConfirmed = {
                code: "22023",
                message: "This member hasn't confirmed their email address yet, so they can't be given access",
            };
            const ula = await stack.createUser("pb-ula", { confirmed: false });
            const call = (playbookId: string, emails: string[], role: string) =>
                alice.db.rpc("share_playbook", {
                    p_playbook_id: playbookId, p_user_id: alice.id, p_user_email: alice.email, p_emails: emails, p_role: role,
                });
            const revoke = (playbookId: string) =>
                alice.db.rpc("revoke_playbook_access", { p_playbook_id: playbookId, p_user_id: alice.id, p_user_email: alice.email, p_grant_id: ula.id });
            const overrides = async (playbookId: string) =>
                (await admin().from("playbook_org_access_overrides").select("role").eq("playbook_id", playbookId).eq("user_id", ula.id)).data;
            sql(`insert into public.org_members (org_id, user_id, role) values ('${org}', '${ula.id}', 'member')`);
            try {
                for (const role of ["viewer", "editor", "owner"]) {
                    expect((await call(OPRIV, [ula.email], role)).error, role).toMatchObject(notConfirmed);
                }
                expect(await overrides(OPRIV)).toEqual([]);

                // Anybody can be walled off ...
                expect((await call(OPUB, [ula.email], "deny")).error).toBeNull();
                // ... and on a public playbook the wall stays until the address is confirmed.
                expect((await revoke(OPUB)).error).toMatchObject(notConfirmed);
                expect(await overrides(OPUB)).toEqual([{ role: "deny" }]);
                // On a private playbook, removing a role only takes away.
                sql(`insert into public.playbook_org_access_overrides (playbook_id, org_id, user_id, role)
                     values ('${OPRIV}', '${org}', '${ula.id}', 'deny')`);
                expect((await revoke(OPRIV)).data).toBe(true);

                // Control: once the address is confirmed, both go through.
                sql(`update auth.users set email_confirmed_at = now() where id = '${ula.id}'`);
                expect((await call(OPRIV, [ula.email], "viewer")).error).toBeNull();
                expect((await revoke(OPUB)).data).toBe(true);
            } finally {
                sql(`delete from public.playbook_org_access_overrides where user_id = '${ula.id}';
                     delete from public.org_members where user_id = '${ula.id}' and org_id = '${org}'`);
            }
        });

        it("lists the organization roster with deny shown to owners only", async () => {
            const roster = async (user: RlsUser, playbookId = OPUB) => {
                const { data, error } = await user.db.rpc("playbook_member_roster", {
                    p_playbook_id: playbookId, p_user_id: user.id, p_user_email: user.email,
                });
                if (error) return error.code;
                return ((data ?? []) as { user_id: string; role: string; has_override: boolean }[])
                    .map((person) => `${users.find((user) => user.id === person.user_id)?.email.split("-")[1]}:${person.role}${person.has_override ? "*" : ""}`)
                    .sort();
            };
            expect(await roster(alice)).toEqual(["adam:viewer", "alice:owner", "dan:deny*", "mike:viewer", "olga:owner", "oscar:editor*"]);
            expect(await roster(mike)).toEqual(["adam:viewer", "alice:owner", "mike:viewer", "olga:owner", "oscar:editor*"]);
            expect(await roster(dan)).toBe("42501");
            expect(await roster(mallory)).toBe("42501");
            expect(await roster(larry)).toBe("42501");
            expect(await roster(mike, OPRIV)).toEqual(["alice:owner", "mike:viewer*", "olga:viewer*", "oscar:editor*"]);
            // In the order people joined, as the member list has them.
            const listed = (await alice.db.rpc("playbook_member_roster", { p_playbook_id: OPUB, p_user_id: alice.id, p_user_email: alice.email })).data as { user_id: string }[];
            const joined = sql(`select string_agg(user_id::text, ',' order by created_at, user_id) from public.org_members where org_id = '${org}'`).split(",");
            expect(listed.map((person) => person.user_id)).toEqual(joined.filter((id) => listed.some((person) => person.user_id === id)));
            const spoof = await mallory.db.rpc("playbook_member_roster", { p_playbook_id: OPUB, p_user_id: alice.id, p_user_email: alice.email });
            expect(spoof.error?.code).toBe("42501");
        });
    });

    // ---------------------------------------------------------------------
    // Other functions
    // ---------------------------------------------------------------------

    describe("functions", () => {
        it("answers playbook_running_replacements for viewers, with job liveness", async () => {
            const replacing = randomUUID();
            await seed("playbook_imports", [
                importRow(replacing, carol.id, { playbook_id: P, target_updated_at: new Date().toISOString() }),
            ]);
            const call = (user: RlsUser, extra: Record<string, unknown> = {}) =>
                user.db.rpc("playbook_running_replacements", { p_playbook_id: P, p_user_id: user.id, p_user_email: user.email, ...extra });
            const result = await call(alice);
            expect(result.error).toBeNull();
            const mine = (data: unknown) =>
                ((data ?? []) as { id: string }[]).filter((entry) => entry.id === replacing);
            expect(mine(result.data)).toEqual([expect.objectContaining({ status: "running", job_live: false })]);
            sql(`insert into public.db_jobs (kind, payload, dedupe_key) values ('playbook.import', '{}', 'playbook.import:${replacing}')`);
            expect(mine((await call(alice)).data)).toEqual([expect.objectContaining({ job_live: true })]);
            // A replacement of another playbook is not listed.
            expect(mine((await alice.db.rpc("playbook_running_replacements", { p_playbook_id: OPUB, p_user_id: alice.id, p_user_email: alice.email })).data)).toEqual([]);
            sql(`delete from public.db_jobs where dedupe_key = 'playbook.import:${replacing}'`);
            expect((await call(mallory)).error?.code).toBe("42501");
            expect((await call(eve)).error?.code).toBe("42501");
            expect((await call(mallory, { p_user_id: alice.id })).error?.code).toBe("42501");
        });

        it("binds publish_playbook_review to the caller's own running run and derived version path", async () => {
            const publish = (user: RlsUser, args: Record<string, unknown>) =>
                user.db.rpc("publish_playbook_review", { p_summary: "Done", p_findings: [], ...args });
            const bobRun = randomUUID();
            await seed("playbook_runs", [runRow(bobRun, P, bob.id)]);

            expect((await publish(mallory, { p_run_id: bobRun, p_user_id: bob.id })).error?.code).toBe("42501");
            expect((await row("playbook_runs", bobRun))?.status).toBe("running");
            // Another user's run under the caller's own id is simply missing.
            expect((await publish(mallory, { p_run_id: bobRun, p_user_id: mallory.id })).data).toEqual({ disposition: "missing" });
            expect((await row("playbook_runs", bobRun))?.status).toBe("running");

            const version = (documentId: string, extra: Record<string, unknown> = {}) => {
                const id = randomUUID();
                return {
                    p_document_id: documentId,
                    p_expected_version_id: randomUUID(),
                    p_expected_storage_path: "documents/x/y.docx",
                    p_version: {
                        id,
                        storage_path: `documents/${alice.id}/${documentId}/edits/${id.replace(/-/g, "")}.docx`,
                        source: "assistant_edit",
                        filename: "Contract.docx",
                        file_type: "docx",
                        size_bytes: 10,
                        page_count: null,
                        content_sha256: "0".repeat(64),
                        ...extra,
                    },
                    p_edits: [{ finding_index: 0, id: randomUUID(), change_id: "1" }],
                };
            };
            const aliceRun = randomUUID();
            await seed("playbook_runs", [runRow(aliceRun, P, alice.id, { document_id: DOC_ALICE })]);
            const forgedPath = version(DOC_ALICE);
            (forgedPath.p_version as Record<string, unknown>).storage_path = `documents/${mallory.id}/${DOC_MALLORY}/secret.docx`;
            expect((await publish(alice, { p_run_id: aliceRun, p_user_id: alice.id, p_findings: [{}], ...forgedPath })).error?.code).toBe("22023");
            expect((await publish(alice, { p_run_id: aliceRun, p_user_id: alice.id, p_findings: [{}], ...version(DOC_ALICE, { pdf_storage_path: "documents/other.pdf" }) })).error?.code).toBe("22023");
            // A version on a document she cannot edit, at the path she would derive.
            const theirs = version(DOC_MALLORY);
            expect((await publish(alice, { p_run_id: aliceRun, p_user_id: alice.id, p_findings: [{}], ...theirs })).error?.code).toBe("42501");
            expect((await row("playbook_runs", aliceRun))?.status).toBe("running");
            expect(Number(sql(`select count(*) from public.document_versions where document_id in ('${DOC_ALICE}', '${DOC_MALLORY}')`))).toBe(0);

            // The normal text-only publication.
            const done = await publish(bob, { p_run_id: bobRun, p_user_id: bob.id, p_findings: [{ status: "acceptable" }] });
            expect(done.error).toBeNull();
            expect((done.data as { disposition: string }).disposition).toBe("published");
            expect(await row("playbook_runs", bobRun)).toMatchObject({ status: "completed", summary: "Done", findings_json: [{ status: "acceptable" }] });
        });

        it("purges an organization's playbooks for its owners only", async () => {
            const purgeOrg = randomUUID();
            await seed("organizations", [{ id: purgeOrg, name: "Purge", created_by: olga.id, kind: "team" }]);
            await seed("org_members", [
                { org_id: purgeOrg, user_id: olga.id, role: "owner" },
                { org_id: purgeOrg, user_id: mike.id, role: "member" },
            ]);
            const pub = randomUUID();
            const priv = randomUUID();
            await seed("playbooks", [playbook(pub, mike.id, purgeOrg, "organization"), playbook(priv, mike.id, purgeOrg)]);
            await seed("playbook_imports", [importRow(randomUUID(), mike.id, { org_id: purgeOrg, status: "failed" })]);
            const purge = (user: RlsUser, extra: Record<string, unknown> = {}) =>
                user.db.rpc("purge_org_playbooks", { p_org_id: purgeOrg, p_user_id: user.id, ...extra });
            expect((await purge(mike)).error?.code).toBe("42501");
            expect((await purge(mallory, { p_user_id: olga.id })).error?.code).toBe("42501");
            // Owning a deleted organization gives nothing.
            expect((await purge(olga, { p_org_id: deletedOrg })).error?.code).toBe("42501");
            expect(await row("playbooks", DPUB)).not.toBeNull();
            expect(await row("playbooks", priv)).not.toBeNull();
            const done = await purge(olga);
            expect(done.error).toBeNull();
            expect(done.data).toBe(2);
            expect(await row("playbooks", priv)).toBeNull();
            expect(await outcome(admin().from("playbook_imports").select("id").eq("org_id", purgeOrg))).toEqual({ rows: 0, errorCode: null });
            await admin().from("organizations").delete().eq("id", purgeOrg);
        });

        it("keeps the internal access rule and the cleanup trigger out of reach", async () => {
            const internal = await mallory.db.rpc("playbook_access_role", { p_playbook_id: P, p_user_id: alice.id, p_user_email: alice.email });
            expect(internal.error).not.toBeNull();
            expect((await mallory.db.rpc("queue_playbook_storage_cleanup")).error).not.toBeNull();
            expect(sql("select has_function_privilege('authenticated', 'public.playbook_access_role(uuid,uuid,text)', 'execute')")).toBe("f");
            expect(sql("select has_function_privilege('authenticated', 'public.queue_playbook_storage_cleanup()', 'execute')")).toBe("f");
        });

        it("refuses a request without the gate header", async () => {
            expect((await outcome(alice.direct.from("playbooks").select("id"))).errorCode).toBe("42501");
            expect((await outcome(alice.direct.from("playbook_runs").select("id"))).errorCode).toBe("42501");
            const rpc = await alice.direct.rpc("share_playbook", {
                p_playbook_id: P, p_user_id: alice.id, p_user_email: alice.email, p_emails: [bob.email], p_role: "viewer",
            });
            expect(rpc.error?.code).toBe("42501");
        });
    });

    // ---------------------------------------------------------------------
    // The module's own request paths, as the user (DB_ACCESS_MODE=user)
    // ---------------------------------------------------------------------

    describe("module operations in user mode", () => {
        let previousMode: string | undefined;
        beforeAll(() => {
            previousMode = process.env.DB_ACCESS_MODE;
            process.env.DB_ACCESS_MODE = "user";
        });
        afterAll(() => {
            if (previousMode === undefined) delete process.env.DB_ACCESS_MODE;
            else process.env.DB_ACCESS_MODE = previousMode;
        });

        // Personal playbooks only: organization workspaces also read
        // org_members and user_profiles, which other migrations open.
        it("creates, edits, shares, lists and deletes a personal playbook as its users", async () => {
            const created = await operations.createPlaybook(bob.id, "Mine", bob.db, undefined, undefined, bob.email);
            playbookIds.push(created.id);
            expect(created).toMatchObject({ role: "owner", userId: bob.id });
            const blank = created.content;
            const updated = await operations.updatePlaybookContent(bob.id, created.id, { ...blank, name: "Renamed" }, bob.db, {}, bob.email);
            expect(updated.name).toBe("Renamed");

            await sharing.sharePlaybook(bob.id, bob.email, created.id, { emails: [carol.email], role: "editor" }, bob.db);
            await expect(
                sharing.sharePlaybook(bob.id, bob.email, created.id, { emails: ["nobody-here@test.local"], role: "viewer" }, bob.db),
            ).rejects.toThrow("nobody-here@test.local does not belong to a Mike user.");
            const shares = await sharing.listPlaybookShares(bob.id, bob.email, created.id, bob.db);
            expect(shares.map((share) => [share.shared_with_email, share.role])).toEqual([[carol.email, "editor"]]);
            expect((await operations.getPlaybook(carol.id, created.id, carol.db, carol.email)).role).toBe("editor");
            await expect(
                sharing.sharePlaybook(carol.id, carol.email, created.id, { emails: [dave.email], role: "owner" }, carol.db),
            ).rejects.toThrow("Only an owner of this playbook can do that.");
            await expect(operations.getPlaybook(mallory.id, created.id, mallory.db, mallory.email)).rejects.toThrow("Playbook not found.");

            expect(await sources.listPlaybookSources(carol.id, created.id, carol.db, carol.email)).toEqual([]);
            expect(await operations.listPlaybookRuns(bob.id, created.id, bob.db, bob.email)).toEqual([]);
            expect(await operations.playbookRunStatuses(bob.id, [RUN_BOB, RUN_ALICE], bob.db)).toEqual([
                expect.objectContaining({ id: RUN_BOB }),
            ]);
            expect(await operations.getPlaybookSource(carol.id, created.id, carol.db, carol.email)).toBeNull();

            // A replacement import in progress holds the playbook against edits.
            const replacing = randomUUID();
            await seed("playbook_imports", [
                importRow(replacing, bob.id, { playbook_id: created.id, target_updated_at: updated.updatedAt }),
            ]);
            await expect(
                operations.updatePlaybookContent(carol.id, created.id, { ...blank, name: "During" }, carol.db, {}, carol.email),
            ).rejects.toThrow("This playbook is being replaced.");
            await admin().from("playbook_imports").update({ status: "failed" }).eq("id", replacing);

            await sharing.revokePlaybookShare(bob.id, bob.email, created.id, shares[0].id, bob.db);
            await expect(operations.getPlaybook(carol.id, created.id, carol.db, carol.email)).rejects.toThrow("Playbook not found.");
            await expect(operations.deletePlaybook(carol.id, created.id, carol.db, carol.email)).rejects.toThrow();
            await operations.deletePlaybook(bob.id, created.id, bob.db, bob.email);
            expect(await row("playbooks", created.id)).toBeNull();
        });
    });

    // ---------------------------------------------------------------------
    // Catalog
    // ---------------------------------------------------------------------

    it("grants authenticated exactly these privileges, and anon none", () => {
        const list = TABLES.map((table) => `'${table}'`).join(",");
        const tableGrants = sql(
            `select table_name || ':' || privilege_type from information_schema.role_table_grants where table_schema = 'public' and grantee = 'authenticated' and table_name in (${list}) order by 1`,
        ).split("\n").filter(Boolean);
        expect(tableGrants).toEqual([
            "playbook_imports:DELETE",
            "playbook_imports:SELECT",
            "playbook_org_access_overrides:SELECT",
            "playbook_runs:DELETE",
            "playbook_runs:SELECT",
            "playbook_shares:SELECT",
            "playbook_sources:DELETE",
            "playbook_sources:SELECT",
            "playbooks:DELETE",
            "playbooks:SELECT",
        ]);
        const columnGrants = sql(
            `select table_name || '.' || privilege_type || ':' || string_agg(column_name, ',' order by column_name) from information_schema.column_privileges where table_schema = 'public' and grantee = 'authenticated' and privilege_type in ('INSERT', 'UPDATE') and table_name in (${list}) group by table_name, privilege_type order by 1`,
        ).split("\n").filter(Boolean);
        expect(columnGrants).toEqual([
            "playbook_imports.INSERT:created_at,filename,id,model,org_id,playbook_id,requested_name,stage,started_at,status,updated_at,user_id",
            "playbook_imports.UPDATE:completed_at,error,org_id,stage,status,target_updated_at,updated_at",
            "playbook_runs.INSERT:content_json,created_at,document_id,document_name,findings_json,id,model,playbook_id,review_mode,review_scope,started_at,status,updated_at,user_id",
            "playbook_runs.UPDATE:completed_at,error,status,updated_at",
            "playbooks.INSERT:content_json,created_at,description,id,name,org_id,updated_at,user_id,visibility",
            "playbooks.UPDATE:content_json,description,name,updated_at,visibility",
        ]);
        expect(
            sql(
                `select count(*) from information_schema.role_table_grants where table_schema = 'public' and grantee = 'anon' and table_name in (${list})`,
            ),
        ).toBe("0");
        expect(
            sql(
                `select count(*) from information_schema.column_privileges where table_schema = 'public' and grantee = 'anon' and table_name in (${list})`,
            ),
        ).toBe("0");
        expect(
            sql(`select string_agg(relname, ',' order by relname) from pg_class where relnamespace = 'public'::regnamespace and relname in (${list}) and relrowsecurity`),
        ).toBe([...TABLES].sort().join(","));
        const policies = sql(
            `select tablename || ':' || string_agg(cmd || '/' || array_to_string(roles, '+'), ',' order by cmd) from pg_policies where schemaname = 'public' and tablename in (${list}) group by tablename order by 1`,
        ).split("\n").filter(Boolean);
        expect(policies).toEqual([
            "playbook_imports:DELETE/authenticated,INSERT/authenticated,SELECT/authenticated,UPDATE/authenticated",
            "playbook_org_access_overrides:SELECT/authenticated",
            "playbook_runs:DELETE/authenticated,INSERT/authenticated,SELECT/authenticated,UPDATE/authenticated",
            "playbook_shares:SELECT/authenticated",
            "playbook_sources:DELETE/authenticated,SELECT/authenticated",
            "playbooks:DELETE/authenticated,INSERT/authenticated,SELECT/authenticated,UPDATE/authenticated",
        ]);
        const callable = sql(
            `select string_agg(p.proname, ',' order by p.proname) from pg_proc p where p.pronamespace = 'public'::regnamespace and (p.proname like '%playbook%') and has_function_privilege('authenticated', p.oid, 'execute')`,
        );
        expect(callable).toBe(
            "add_playbook_source,cancel_playbook_work,playbook_member_roster,playbook_running_replacements,publish_playbook_review,purge_org_playbooks,revoke_playbook_access,share_playbook",
        );
        expect(
            sql(`select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like '%playbook%' and has_function_privilege('anon', p.oid, 'execute')`),
        ).toBe("0");
    });
});
