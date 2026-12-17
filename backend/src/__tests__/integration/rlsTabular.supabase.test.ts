import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    createRlsStack,
    outcome,
    rlsStackAvailable,
    sql,
    type RlsStack,
    type RlsUser,
} from "../helpers/rlsStack";

// Tabular reviews as the signed-in user (migration 20261216_17_rls_tabular).
// Every denied case reads the data back with the secret key to prove it is
// unchanged. Runs against a real stack; see scripts/test-stack.sh.
const maybeDescribe = rlsStackAvailable ? describe : describe.skip;

const COLUMNS = [
    { index: 0, name: "Parties", prompt: "Who are the parties?" },
    { index: 1, name: "Term", prompt: "What is the term?" },
];

type Row = Record<string, unknown>;

maybeDescribe("tabular reviews under row-level security", () => {
    let stack: RlsStack;
    // Personal standalone review RA (alice) shared by email.
    let alice: RlsUser; // creator: owner of RA, owner of projects P and X
    let bob: RlsUser; // RA editor by grant
    let carol: RlsUser; // RA viewer by grant
    let dave: RlsUser; // RA owner by grant
    let eve: RlsUser; // stranger
    let una: RlsUser; // unconfirmed address that matches an RA grant
    // Project P (alice, personal) shared through project grants.
    let pam: RlsUser; // P editor
    let vic: RlsUser; // P viewer
    // Team organization O.
    let oscar: RlsUser; // O owner, no grant on mia's private review
    let mia: RlsUser; // O member, creator of RO
    let max: RlsUser; // O member, RO viewer by grant
    let nora: RlsUser; // O member, nothing on RO

    const projectP = randomUUID();
    const projectX = randomUUID();
    const orgO = randomUUID();
    const reviewRA = randomUUID();
    const reviewRP = randomUUID();
    const reviewRO = randomUUID();
    const docP1 = randomUUID();
    const docP2 = randomUUID();
    const docX = randomUUID(); // in X: only alice can read it
    const docE = randomUUID(); // eve's own file
    const docA = randomUUID(); // alice's own standalone file
    const docM = randomUUID(); // mia's standalone file in O
    const rowP1 = randomUUID();
    const rowP2 = randomUUID();
    const rowPX = randomUUID(); // folder row of RP fed by docP1 + docX
    const rowA = randomUUID();
    const rowO = randomUUID();
    const chatPam = randomUUID();
    const chatAlice = randomUUID();
    const msgPam = randomUUID();

    const admin = () => stack.admin;
    const must = async <T>(query: PromiseLike<{ data: T; error: unknown }>): Promise<T> => {
        const { data, error } = await query;
        if (error) throw new Error(JSON.stringify(error));
        return data;
    };
    const readBack = async (table: string, column: string, value: string): Promise<Row[]> =>
        (await must(admin().from(table).select("*").eq(column, value))) as Row[];
    const one = async (table: string, id: string): Promise<Row | null> =>
        ((await must(admin().from(table).select("*").eq("id", id))) as Row[])[0] ?? null;

    beforeAll(async () => {
        stack = createRlsStack();
        [alice, bob, carol, dave, eve, pam, vic, oscar, mia, max, nora] = await Promise.all(
            ["alice", "bob", "carol", "dave", "eve", "pam", "vic", "oscar", "mia", "max", "nora"].map(
                (label) => stack.createUser(label),
            ),
        );
        una = await stack.createUser("una", { confirmed: false });

        await must(admin().from("projects").insert([
            { id: projectP, user_id: alice.id, name: "Project P" },
            { id: projectX, user_id: alice.id, name: "Project X" },
        ]));
        await must(admin().from("project_access_grants").insert([
            { project_id: projectP, email: pam.email, role: "editor" },
            { project_id: projectP, email: vic.email, role: "viewer" },
        ]));
        await must(admin().from("organizations").insert({ id: orgO, name: "Org O", kind: "team", created_by: oscar.id }));
        await must(admin().from("org_members").insert([
            { org_id: orgO, user_id: oscar.id, role: "owner" },
            { org_id: orgO, user_id: mia.id, role: "member" },
            { org_id: orgO, user_id: max.id, role: "member" },
            { org_id: orgO, user_id: nora.id, role: "member" },
        ]));
        await must(admin().from("documents").insert([
            { id: docP1, project_id: projectP, user_id: alice.id, status: "ready" },
            { id: docP2, project_id: projectP, user_id: pam.id, status: "ready" },
            { id: docX, project_id: projectX, user_id: alice.id, status: "ready" },
            { id: docE, user_id: eve.id, status: "ready" },
            { id: docA, user_id: alice.id, status: "ready" },
            { id: docM, user_id: mia.id, org_id: orgO, status: "ready" },
        ]));
        await must(admin().from("tabular_reviews").insert([
            { id: reviewRA, user_id: alice.id, title: "RA", columns_config: COLUMNS, document_ids: [docA] },
            { id: reviewRP, user_id: alice.id, project_id: projectP, title: "RP", columns_config: COLUMNS, document_ids: [docP1, docP2, docX] },
            { id: reviewRO, user_id: mia.id, org_id: orgO, title: "RO", columns_config: COLUMNS, document_ids: [docM] },
        ]));
        await must(admin().from("tabular_review_access_grants").insert([
            { tabular_review_id: reviewRA, email: bob.email, role: "editor" },
            { tabular_review_id: reviewRA, email: carol.email, role: "viewer" },
            { tabular_review_id: reviewRA, email: dave.email, role: "owner" },
            { tabular_review_id: reviewRA, email: una.email, role: "viewer" },
            { tabular_review_id: reviewRO, email: max.email, role: "viewer" },
        ]));
        await must(admin().from("tabular_review_rows").insert([
            { id: rowP1, review_id: reviewRP, label: "P1", row_type: "document", document_id: docP1, sort_index: 0 },
            { id: rowP2, review_id: reviewRP, label: "P2", row_type: "document", document_id: docP2, sort_index: 1 },
            { id: rowPX, review_id: reviewRP, label: "Folder with X", row_type: "folder", sort_index: 2 },
            { id: rowA, review_id: reviewRA, label: "A", row_type: "document", document_id: docA, sort_index: 0 },
            { id: rowO, review_id: reviewRO, label: "M", row_type: "document", document_id: docM, sort_index: 0 },
        ]));
        await must(admin().from("tabular_review_row_sources").insert([
            { row_id: rowP1, document_id: docP1, sort_index: 0 },
            { row_id: rowP2, document_id: docP2, sort_index: 0 },
            { row_id: rowPX, document_id: docP1, sort_index: 0 },
            { row_id: rowPX, document_id: docX, sort_index: 1 },
            { row_id: rowA, document_id: docA, sort_index: 0 },
            { row_id: rowO, document_id: docM, sort_index: 0 },
        ]));
        const cells = [
            [reviewRP, rowP1, docP1], [reviewRP, rowP2, docP2], [reviewRP, rowPX, null],
            [reviewRA, rowA, docA], [reviewRO, rowO, docM],
        ].flatMap(([review_id, row_id, document_id]) =>
            COLUMNS.map((c) => ({
                review_id, row_id, document_id, column_index: c.index,
                status: "done", content: JSON.stringify({ summary: `secret ${row_id}:${c.index}` }),
            })),
        );
        await must(admin().from("tabular_cells").insert(cells));
        await must(admin().from("tabular_review_chats").insert([
            { id: chatPam, review_id: reviewRP, user_id: pam.id, title: "pam's thread" },
            { id: chatAlice, review_id: reviewRA, user_id: alice.id, title: "alice's thread" },
        ]));
        await must(admin().from("tabular_review_chat_messages").insert([
            { id: msgPam, chat_id: chatPam, author_user_id: pam.id, role: "user", content: "question" },
            { id: randomUUID(), chat_id: chatAlice, author_user_id: alice.id, role: "user", content: "alice question" },
        ]));
    }, 60_000);

    afterAll(async () => {
        if (!stack) return;
        await admin().from("tabular_reviews").delete().in("id", [reviewRA, reviewRP, reviewRO]);
        await admin().from("documents").delete().in("id", [docP1, docP2, docX, docE, docA, docM]);
        await admin().from("projects").delete().in("id", [projectP, projectX]);
        await admin().from("org_members").delete().eq("org_id", orgO);
        await admin().from("organizations").delete().eq("id", orgO);
        await stack.cleanup();
    }, 60_000);

    // -----------------------------------------------------------------------
    // tabular_reviews
    // -----------------------------------------------------------------------

    describe("tabular_reviews", () => {
        const visibleIds = async (user: RlsUser) =>
            ((await must(user.db.from("tabular_reviews").select("id"))) as Row[])
                .map((r) => r.id as string)
                .filter((id) => ([reviewRA, reviewRP, reviewRO] as string[]).includes(id))
                .sort();

        it("lists exactly the reviews each user may open, with no filter", async () => {
            // Each user sees only the fixture's rows (nothing else exists for them).
            const all = async (user: RlsUser) =>
                ((await must(user.db.from("tabular_reviews").select("id"))) as Row[]).length;
            expect(await visibleIds(alice)).toEqual([reviewRA, reviewRP].sort());
            expect(await all(alice)).toBe(2);
            expect(await visibleIds(bob)).toEqual([reviewRA]);
            expect(await all(bob)).toBe(1);
            expect(await visibleIds(carol)).toEqual([reviewRA]);
            expect(await visibleIds(dave)).toEqual([reviewRA]);
            expect(await visibleIds(pam)).toEqual([reviewRP]);
            expect(await visibleIds(vic)).toEqual([reviewRP]);
            expect(await visibleIds(mia)).toEqual([reviewRO]);
            expect(await visibleIds(max)).toEqual([reviewRO]);
            // Organization owners get no implicit access to a member's private review.
            expect(await all(oscar)).toBe(0);
            expect(await all(nora)).toBe(0);
            expect(await all(eve)).toBe(0);
            // An unconfirmed address matching a grant gets nothing.
            expect(await all(una)).toBe(0);
        });

        it("refuses reading another user's review by id", async () => {
            expect((await outcome(eve.db.from("tabular_reviews").select("*").eq("id", reviewRA))).rows).toBe(0);
            expect((await outcome(nora.db.from("tabular_reviews").select("*").eq("id", reviewRO))).rows).toBe(0);
        });

        it("lets a creator insert in Personal, in a project they edit, and in their team organization", async () => {
            const personal = randomUUID();
            const inProject = randomUUID();
            const inOrg = randomUUID();
            try {
                expect((await outcome(eve.db.from("tabular_reviews").insert({ id: personal, user_id: eve.id, title: "mine", document_ids: [docE] }).select("id").single())).errorCode).toBe("42501");
                // id is not grantable: a client names the row by what PostgREST returns.
                const created = await eve.db.from("tabular_reviews").insert({ user_id: eve.id, title: "mine", document_ids: [docE] }).select("id, user_id, org_id").single();
                expect(created.error).toBeNull();
                expect(created.data).toMatchObject({ user_id: eve.id, org_id: null });
                await admin().from("tabular_reviews").delete().eq("id", (created.data as Row).id as string);

                const p = await pam.db.from("tabular_reviews").insert({ user_id: pam.id, project_id: projectP, title: "pam in P", document_ids: [docP1] }).select("id, org_id").single();
                expect(p.error).toBeNull();
                await admin().from("tabular_reviews").delete().eq("id", (p.data as Row).id as string);

                const o = await mia.db.from("tabular_reviews").insert({ user_id: mia.id, org_id: orgO, title: "mia in O" }).select("id, org_id").single();
                expect(o.error).toBeNull();
                expect((o.data as Row).org_id).toBe(orgO);
                await admin().from("tabular_reviews").delete().eq("id", (o.data as Row).id as string);
            } finally {
                await admin().from("tabular_reviews").delete().in("id", [personal, inProject, inOrg]);
            }
        });

        it("refuses inserts owned by someone else, in a project the caller cannot edit, or in an organization they are not in", async () => {
            const before = (await must(admin().from("tabular_reviews").select("id"))) as Row[];
            const attempts = [
                eve.db.from("tabular_reviews").insert({ user_id: alice.id, title: "forged owner" }),
                vic.db.from("tabular_reviews").insert({ user_id: vic.id, project_id: projectP, title: "viewer in P" }),
                eve.db.from("tabular_reviews").insert({ user_id: eve.id, project_id: projectP, title: "stranger in P" }),
                eve.db.from("tabular_reviews").insert({ user_id: eve.id, org_id: orgO, title: "outsider in O" }),
                // Server-owned columns are not grantable.
                eve.db.from("tabular_reviews").insert({ user_id: eve.id, title: "x", archived_at: new Date().toISOString() }),
                eve.db.from("tabular_reviews").insert({ user_id: eve.id, title: "x", active_generation_id: randomUUID() }),
                eve.db.from("tabular_reviews").insert({ user_id: eve.id, title: "x", generation_lease_expires_at: new Date().toISOString() }),
                eve.db.from("tabular_reviews").insert({ user_id: eve.id, title: "x", practice: "y" }),
                eve.db.from("tabular_reviews").insert({ user_id: eve.id, title: "x", created_at: "2001-01-01T00:00:00Z" }),
            ];
            for (const attempt of attempts) {
                expect((await outcome(attempt)).errorCode).toBe("42501");
            }
            const after = (await must(admin().from("tabular_reviews").select("id"))) as Row[];
            expect(after.length).toBe(before.length);
        });

        it("refuses a document the creator cannot read (confused deputy on create)", async () => {
            const result = await pam.db.from("tabular_reviews").insert({ user_id: pam.id, project_id: projectP, title: "steal X", document_ids: [docX] });
            expect(result.error?.code).toBe("42501");
            expect(((await must(admin().from("tabular_reviews").select("id").eq("title", "steal X"))) as Row[]).length).toBe(0);
            // A document from another workspace is refused too.
            const wrongWorkspace = await mia.db.from("tabular_reviews").insert({ user_id: mia.id, org_id: orgO, title: "cross", document_ids: [docM, randomUUID()] });
            expect(wrongWorkspace.error).not.toBeNull();
        });

        it("lets editors change content columns and refuses viewers and strangers", async () => {
            const updated = await bob.db.from("tabular_reviews").update({ title: "RA by bob" }).eq("id", reviewRA).select("title").single();
            expect(updated.error).toBeNull();
            expect((await one("tabular_reviews", reviewRA))?.title).toBe("RA by bob");

            for (const user of [carol, eve, una, oscar]) {
                const denied = await outcome(user.db.from("tabular_reviews").update({ title: "hijacked" }).eq("id", reviewRA).select("id"));
                expect(denied.rows).toBe(0);
            }
            const vicDenied = await outcome(vic.db.from("tabular_reviews").update({ title: "hijacked" }).eq("id", reviewRP).select("id"));
            expect(vicDenied.rows).toBe(0);
            expect((await one("tabular_reviews", reviewRA))?.title).toBe("RA by bob");
            expect((await one("tabular_reviews", reviewRP))?.title).toBe("RP");
            await must(admin().from("tabular_reviews").update({ title: "RA" }).eq("id", reviewRA));
        });

        it("refuses writes to server-owned columns, ownership and the lease", async () => {
            const forged = [
                { user_id: bob.id },
                { archived_at: new Date().toISOString() },
                { active_generation_id: randomUUID() },
                { generation_lease_expires_at: new Date(Date.now() + 3_600_000).toISOString() },
                { skill_id: randomUUID() },
                { practice: "x" },
                { created_at: "2001-01-01T00:00:00Z" },
            ];
            for (const change of forged) {
                expect((await outcome(alice.db.from("tabular_reviews").update(change).eq("id", reviewRA))).errorCode).toBe("42501");
            }
            const review = await one("tabular_reviews", reviewRA);
            expect(review).toMatchObject({ user_id: alice.id, archived_at: null, active_generation_id: null, generation_lease_expires_at: null });
        });

        it("keeps a move with the creator, within the organization, and needs write access where it lands", async () => {
            // An editor who is not the creator cannot move it.
            const bobMove = await bob.db.from("tabular_reviews").update({ project_id: projectP }).eq("id", reviewRA);
            expect(bobMove.error?.code).toBe("42501");
            // Pam (P editor) cannot pull RP out of its project: not the creator.
            const pamMove = await pam.db.from("tabular_reviews").update({ project_id: null }).eq("id", reviewRP);
            expect(pamMove.error?.code).toBe("42501");
            // The creator cannot move into a project they cannot edit (eve owns none of P).
            const eveProject = randomUUID();
            await must(admin().from("projects").insert({ id: eveProject, user_id: eve.id, name: "eve's" }));
            try {
                const aliceMove = await alice.db.from("tabular_reviews").update({ project_id: eveProject }).eq("id", reviewRA);
                expect(aliceMove.error?.code).toBe("42501");
            } finally {
                await admin().from("projects").delete().eq("id", eveProject);
            }
            // A team organization's review cannot leave it.
            const miaOut = await mia.db.from("tabular_reviews").update({ org_id: null }).eq("id", reviewRO);
            expect(miaOut.error?.code).toBe("42501");
            expect(await one("tabular_reviews", reviewRA)).toMatchObject({ project_id: null, org_id: null });
            expect(await one("tabular_reviews", reviewRP)).toMatchObject({ project_id: projectP });
            expect(await one("tabular_reviews", reviewRO)).toMatchObject({ org_id: orgO });
        });

        it("keeps a review whose creator left the organization where it is, for its editors", async () => {
            // Departure clears user_id on a retained review: the creator test
            // is then null, which must still refuse the move.
            const retained = randomUUID();
            const projectQ = randomUUID();
            await must(admin().from("projects").insert({ id: projectQ, user_id: oscar.id, org_id: orgO, name: "Q", visibility: "organization" }));
            await must(admin().from("tabular_reviews").insert({ id: retained, user_id: null, org_id: orgO, title: "retained" }));
            await must(admin().from("tabular_review_access_grants").insert({ tabular_review_id: retained, email: max.email, role: "editor" }));
            try {
                const move = await max.db.from("tabular_reviews").update({ project_id: projectQ }).eq("id", retained);
                expect(move.error).toMatchObject({ code: "42501", message: "Only the review's creator can move a review" });
                expect(await one("tabular_reviews", retained)).toMatchObject({ project_id: null, org_id: orgO });
            } finally {
                await admin().from("tabular_reviews").delete().eq("id", retained);
                await admin().from("projects").delete().eq("id", projectQ);
            }
        });

        it("lets only an editor who can read every source regroup a review", async () => {
            // Regrouping rebuilds every row; pam cannot read docX, so rows over
            // it would survive in the old grouping.
            const pamRegroup = await pam.db.from("tabular_reviews").update({ document_grouping: "folder" }).eq("id", reviewRP);
            expect(pamRegroup.error?.code).toBe("42501");
            expect(await one("tabular_reviews", reviewRP)).toMatchObject({ document_grouping: "document" });
            // alice reads them all.
            const aliceRegroup = await alice.db.from("tabular_reviews").update({ document_grouping: "folder" }).eq("id", reviewRP);
            expect(aliceRegroup.error).toBeNull();
            await must(admin().from("tabular_reviews").update({ document_grouping: "document" }).eq("id", reviewRP));
        });

        it("refuses adding a document the editor cannot read, and removing one they cannot see", async () => {
            // Pam cannot read docX: she cannot add it to a review she edits...
            const add = await pam.db.from("tabular_reviews").update({ document_ids: [docP1, docP2, docX, docE] }).eq("id", reviewRP);
            expect(add.error?.code).toBe("42501");
            // ...nor drop it (it is a collaborator's source she cannot see).
            const drop = await pam.db.from("tabular_reviews").update({ document_ids: [docP1, docP2] }).eq("id", reviewRP);
            expect(drop.error?.code).toBe("42501");
            expect((await one("tabular_reviews", reviewRP))?.document_ids).toEqual([docP1, docP2, docX]);
            // Removing one she can read is allowed.
            const ok = await pam.db.from("tabular_reviews").update({ document_ids: [docP1, docX] }).eq("id", reviewRP);
            expect(ok.error).toBeNull();
            expect((await one("tabular_reviews", reviewRP))?.document_ids).toEqual([docP1, docX]);
            await must(admin().from("tabular_reviews").update({ document_ids: [docP1, docP2, docX] }).eq("id", reviewRP));
        });

        it("lets only an owner (or the creator who can still edit) delete a review", async () => {
            const temp = randomUUID();
            await must(admin().from("tabular_reviews").insert({ id: temp, user_id: alice.id, title: "temp" }));
            await must(admin().from("tabular_review_access_grants").insert([
                { tabular_review_id: temp, email: bob.email, role: "editor" },
                { tabular_review_id: temp, email: dave.email, role: "owner" },
            ]));
            try {
                for (const user of [bob, eve, carol]) {
                    await user.db.from("tabular_reviews").delete().eq("id", temp);
                    expect(await one("tabular_reviews", temp)).not.toBeNull();
                }
                const byGrantOwner = await dave.db.from("tabular_reviews").delete().eq("id", temp).select("id");
                expect(byGrantOwner.error).toBeNull();
                expect(await one("tabular_reviews", temp)).toBeNull();
            } finally {
                await admin().from("tabular_reviews").delete().eq("id", temp);
            }
            // A project editor may not delete a colleague's review in it.
            await pam.db.from("tabular_reviews").delete().eq("id", reviewRP);
            expect(await one("tabular_reviews", reviewRP)).not.toBeNull();
        });

        it("drops access the moment a grant is revoked, a member leaves, the review is archived or the organization is deleted", async () => {
            const grant = (await readBack("tabular_review_access_grants", "tabular_review_id", reviewRA)).find((g) => g.email === carol.email)!;
            await must(admin().from("tabular_review_access_grants").delete().eq("id", grant.id as string));
            expect((await outcome(carol.db.from("tabular_reviews").select("id").eq("id", reviewRA))).rows).toBe(0);
            await must(admin().from("tabular_review_access_grants").insert({ tabular_review_id: reviewRA, email: carol.email, role: "viewer" }));
            expect((await outcome(carol.db.from("tabular_reviews").select("id").eq("id", reviewRA))).rows).toBe(1);

            await must(admin().from("org_members").delete().eq("org_id", orgO).eq("user_id", max.id));
            expect((await outcome(max.db.from("tabular_reviews").select("id").eq("id", reviewRO))).rows).toBe(0);
            await must(admin().from("org_members").insert({ org_id: orgO, user_id: max.id, role: "member" }));
            // Leaving the organization also removed max's grant on its reviews.
            expect((await outcome(max.db.from("tabular_reviews").select("id").eq("id", reviewRO))).rows).toBe(0);
            await must(admin().from("tabular_review_access_grants").insert({ tabular_review_id: reviewRO, email: max.email, role: "viewer" }));
            expect((await outcome(max.db.from("tabular_reviews").select("id").eq("id", reviewRO))).rows).toBe(1);

            sql(`update public.tabular_reviews set archived_at = now() where id = '${reviewRA}'`);
            try {
                expect((await outcome(bob.db.from("tabular_reviews").select("id").eq("id", reviewRA))).rows).toBe(0);
                expect((await outcome(alice.db.from("tabular_reviews").select("id").eq("id", reviewRA))).rows).toBe(0);
                expect((await outcome(bob.db.from("tabular_cells").select("id").eq("review_id", reviewRA))).rows).toBe(0);
            } finally {
                sql(`update public.tabular_reviews set archived_at = null where id = '${reviewRA}'`);
            }

            sql(`update public.organizations set deleted_at = now(), purge_after = now() + interval '30 days' where id = '${orgO}'`);
            try {
                expect((await outcome(mia.db.from("tabular_reviews").select("id").eq("id", reviewRO))).rows).toBe(0);
                expect((await outcome(mia.db.from("tabular_cells").select("id").eq("review_id", reviewRO))).rows).toBe(0);
            } finally {
                sql(`update public.organizations set deleted_at = null, purge_after = null where id = '${orgO}'`);
            }
            expect((await outcome(mia.db.from("tabular_reviews").select("id").eq("id", reviewRO))).rows).toBe(1);
        });
    });

    // -----------------------------------------------------------------------
    // rows, row sources, cells: follow the review, narrowed to readable sources
    // -----------------------------------------------------------------------

    describe("rows, sources and cells", () => {
        const ids = async (user: RlsUser, table: string, column = "id") =>
            ((await must(user.db.from(table).select(column))) as Row[]).map((r) => r[column] as string).sort();

        it("shows a row, its sources and its cells only when every source document is readable", async () => {
            expect(await ids(alice, "tabular_review_rows")).toEqual([rowP1, rowP2, rowPX, rowA].sort());
            // Pam and vic can open RP but cannot read docX: the folder row is hidden.
            expect(await ids(pam, "tabular_review_rows")).toEqual([rowP1, rowP2].sort());
            expect(await ids(vic, "tabular_review_rows")).toEqual([rowP1, rowP2].sort());
            expect(await ids(pam, "tabular_review_row_sources", "row_id")).toEqual([rowP1, rowP2].sort());
            const pamCells = (await must(pam.db.from("tabular_cells").select("row_id, content"))) as Row[];
            expect(pamCells.length).toBe(4);
            expect(pamCells.some((c) => c.row_id === rowPX)).toBe(false);
            expect((await must(alice.db.from("tabular_cells").select("id").eq("review_id", reviewRP))) as Row[]).toHaveLength(6);
            // Asking for the hidden row by id returns nothing.
            expect((await outcome(pam.db.from("tabular_cells").select("content").eq("row_id", rowPX))).rows).toBe(0);
            expect((await outcome(pam.db.from("tabular_review_row_sources").select("*").eq("row_id", rowPX))).rows).toBe(0);
        });

        it("returns nothing to strangers and to unconfirmed addresses", async () => {
            for (const user of [eve, una, oscar, nora]) {
                expect(await ids(user, "tabular_review_rows")).toEqual([]);
                expect(await ids(user, "tabular_review_row_sources", "row_id")).toEqual([]);
                expect(await ids(user, "tabular_cells")).toEqual([]);
            }
            // A review grant does not open the creator's private file. Carol and
            // max can open RA and RO, but their only rows read alice's and mia's
            // own standalone files: those rows and their answers stay hidden
            // (filterReadableReviewRows), while the creators see them.
            expect((await outcome(carol.db.from("tabular_reviews").select("id").eq("id", reviewRA))).rows).toBe(1);
            expect(await ids(carol, "tabular_cells", "row_id")).toEqual([]);
            expect(await ids(alice, "tabular_cells", "row_id")).toContain(rowA);
            expect((await outcome(max.db.from("tabular_reviews").select("id").eq("id", reviewRO))).rows).toBe(1);
            expect(await ids(max, "tabular_cells", "row_id")).toEqual([]);
            expect(await ids(max, "tabular_review_rows")).toEqual([]);
            expect(await ids(mia, "tabular_cells", "row_id")).toEqual([rowO, rowO]);
        });

        it("opens rows through the per-document verdict when the cheap rules do not settle them", async () => {
            // Oscar (organization owner) is let into mia's private review through
            // the organization's private-content access: the review's documents
            // open with it, so its row and answers become visible.
            await must(admin().from("org_members").update({ can_access_private_content: true }).eq("org_id", orgO).eq("user_id", oscar.id));
            await must(admin().from("org_private_content_access").insert({ org_id: orgO, user_id: oscar.id, kind: "tabular_review", item_id: reviewRO }));
            try {
                const verdict = sql(`begin; select set_config('request.jwt.claims', '{"sub":"${oscar.id}","role":"authenticated"}', true); select coalesce(authz.review_role('${reviewRO}'), '-') || '|' || coalesce(authz.document_role('${docM}'), '-'); rollback;`).split("\n").pop();
                const [reviewRole, documentRole] = (verdict ?? "-|-").split("|");
                const visible = (await must(oscar.db.from("tabular_cells").select("row_id").eq("review_id", reviewRO))) as Row[];
                expect([reviewRole, documentRole]).toEqual(["viewer", "viewer"]);
                expect(visible.map((c) => c.row_id)).toEqual([rowO, rowO]);
            } finally {
                await admin().from("org_private_content_access").delete().eq("user_id", oscar.id);
                await admin().from("org_members").update({ can_access_private_content: false }).eq("org_id", orgO).eq("user_id", oscar.id);
            }
            expect((await outcome(oscar.db.from("tabular_cells").select("id").eq("review_id", reviewRO))).rows).toBe(0);
        });

        it("lets an editor add a row for a document they can read, with its source and cells", async () => {
            const row = await pam.db.from("tabular_review_rows").insert({ review_id: reviewRP, label: "P2 again", row_type: "document", document_id: docP2, sort_index: 9 }).select("*").single();
            expect(row.error).toBeNull();
            const rowId = (row.data as Row).id as string;
            try {
                expect((await pam.db.from("tabular_review_row_sources").insert({ row_id: rowId, document_id: docP2, sort_index: 0 })).error).toBeNull();
                const cells = await pam.db.from("tabular_cells").insert(COLUMNS.map((c) => ({ review_id: reviewRP, row_id: rowId, document_id: docP2, column_index: c.index, status: "pending" }))).select("id, cache_revision");
                expect(cells.error).toBeNull();
                expect((await readBack("tabular_cells", "row_id", rowId)).length).toBe(2);
                // The trigger, not the client, stamps the revision.
                expect((cells.data as Row[])[0].cache_revision).not.toBe("00000000-0000-0000-0000-000000000000");
            } finally {
                await admin().from("tabular_review_rows").delete().eq("id", rowId);
            }
        });

        it("refuses attaching a document the editor cannot read (confused deputy)", async () => {
            const before = (await readBack("tabular_review_rows", "review_id", reviewRP)).length;
            expect((await pam.db.from("tabular_review_rows").insert({ review_id: reviewRP, label: "x", row_type: "document", document_id: docX })).error?.code).toBe("42501");
            expect((await pam.db.from("tabular_review_rows").insert({ review_id: reviewRP, label: "e", row_type: "document", document_id: docE })).error?.code).toBe("42501");
            // A folder row of her own, then a source she cannot read.
            const folder = await pam.db.from("tabular_review_rows").insert({ review_id: reviewRP, label: "folder", row_type: "folder", sort_index: 7 }).select("id").single();
            expect(folder.error).toBeNull();
            const folderId = (folder.data as Row).id as string;
            try {
                expect((await pam.db.from("tabular_review_row_sources").insert({ row_id: folderId, document_id: docX })).error?.code).toBe("42501");
                // Nor into a row she cannot see.
                expect((await pam.db.from("tabular_review_row_sources").insert({ row_id: rowPX, document_id: docP2 })).error?.code).toBe("42501");
                expect((await readBack("tabular_review_row_sources", "row_id", folderId)).length).toBe(0);
                // Even if a readable source makes the row visible, an unreadable
                // one cannot follow: then reading the hidden content fails.
                expect((await pam.db.from("tabular_review_row_sources").insert({ row_id: folderId, document_id: docP1 })).error).toBeNull();
                expect((await pam.db.from("tabular_review_row_sources").insert({ row_id: folderId, document_id: docX })).error?.code).toBe("42501");
            } finally {
                await admin().from("tabular_review_rows").delete().eq("id", folderId);
            }
            expect((await readBack("tabular_review_rows", "review_id", reviewRP)).length).toBe(before);
        });

        it("refuses rows and cells from viewers, strangers, and into other reviews", async () => {
            const attempts = [
                vic.db.from("tabular_review_rows").insert({ review_id: reviewRP, label: "v", row_type: "document", document_id: docP1 }),
                carol.db.from("tabular_review_rows").insert({ review_id: reviewRA, label: "c", row_type: "document", document_id: null }),
                eve.db.from("tabular_review_rows").insert({ review_id: reviewRA, label: "e", row_type: "document", document_id: docE }),
                vic.db.from("tabular_review_row_sources").insert({ row_id: rowP1, document_id: docP2 }),
                vic.db.from("tabular_cells").insert({ review_id: reviewRP, row_id: rowP1, document_id: docP1, column_index: 5, status: "pending" }),
                // Editor of RP placing a cell in RP that points at RA's row.
                pam.db.from("tabular_cells").insert({ review_id: reviewRP, row_id: rowA, document_id: docA, column_index: 5, status: "pending" }),
                // Content and citations cannot be set on insert.
                pam.db.from("tabular_cells").insert({ review_id: reviewRP, row_id: rowP1, document_id: docP1, column_index: 5, status: "done", content: "forged" }),
                pam.db.from("tabular_cells").insert({ review_id: reviewRP, row_id: rowP1, document_id: docP1, column_index: 5, status: "pending", cache_revision: randomUUID() }),
                // A cell for a row with a different document.
                pam.db.from("tabular_cells").insert({ review_id: reviewRP, row_id: rowP1, document_id: docP2, column_index: 5, status: "pending" }),
            ];
            for (const attempt of attempts) {
                expect((await outcome(attempt)).errorCode).toBe("42501");
            }
            expect((await readBack("tabular_cells", "review_id", reviewRP)).filter((c) => c.column_index === 5)).toHaveLength(0);
            expect((await readBack("tabular_review_rows", "review_id", reviewRP))).toHaveLength(3);
        });

        it("lets an editor write cell results and refuses a viewer forging them", async () => {
            const cell = (await readBack("tabular_cells", "row_id", rowP1)).find((c) => c.column_index === 0)!;
            const forged = await vic.db.from("tabular_cells").update({ content: "forged", status: "done" }).eq("id", cell.id as string).select("id");
            expect(forged.data ?? []).toHaveLength(0);
            expect((await one("tabular_cells", cell.id as string))?.content).toBe(cell.content);

            const stranger = await eve.db.from("tabular_cells").update({ content: "forged" }).eq("review_id", reviewRA).select("id");
            expect(stranger.data ?? []).toHaveLength(0);
            // Pam cannot touch the row she cannot see.
            const hidden = await pam.db.from("tabular_cells").update({ content: null, status: "pending" }).eq("row_id", rowPX).select("id");
            expect(hidden.data ?? []).toHaveLength(0);
            expect((await readBack("tabular_cells", "row_id", rowPX)).every((c) => c.status === "done")).toBe(true);
            // Server-owned and identity columns are not updatable.
            for (const change of [{ cache_revision: randomUUID() }, { review_id: reviewRA }, { row_id: rowA }, { citations: [] }, { document_id: docP2 }]) {
                expect((await outcome(pam.db.from("tabular_cells").update(change).eq("id", cell.id as string))).errorCode).toBe("42501");
            }
            const written = await pam.db.from("tabular_cells").update({ content: "pam's answer", status: "done", generation_id: null }).eq("id", cell.id as string).select("id");
            expect(written.data).toHaveLength(1);
            expect((await one("tabular_cells", cell.id as string))?.content).toBe("pam's answer");
            await must(admin().from("tabular_cells").update({ content: cell.content }).eq("id", cell.id as string));
        });

        it("lets an editor reorder and delete visible rows only", async () => {
            const reorder = await pam.db.rpc("reorder_tabular_review_rows", { p_review_id: reviewRP, p_rows: [{ id: rowP1, sort_index: 5 }, { id: rowPX, sort_index: 6 }] });
            expect(reorder.error).toBeNull();
            expect(reorder.data).toBe(1);
            expect((await one("tabular_review_rows", rowP1))?.sort_index).toBe(5);
            expect((await one("tabular_review_rows", rowPX))?.sort_index).toBe(2);
            const vicReorder = await vic.db.rpc("reorder_tabular_review_rows", { p_review_id: reviewRP, p_rows: [{ id: rowP1, sort_index: 0 }] });
            expect(vicReorder.data).toBe(0);
            expect((await one("tabular_review_rows", rowP1))?.sort_index).toBe(5);
            await must(admin().from("tabular_review_rows").update({ sort_index: 0 }).eq("id", rowP1));
            // Only sort_index is updatable.
            for (const change of [{ document_id: docX }, { review_id: reviewRA }, { label: "renamed" }]) {
                expect((await outcome(pam.db.from("tabular_review_rows").update(change).eq("id", rowP1))).errorCode).toBe("42501");
            }

            for (const user of [vic, eve]) {
                await user.db.from("tabular_review_rows").delete().eq("id", rowP2);
                expect(await one("tabular_review_rows", rowP2)).not.toBeNull();
            }
            // Pam cannot delete the row she cannot see, even though she edits the review.
            await pam.db.from("tabular_review_rows").delete().eq("id", rowPX);
            expect(await one("tabular_review_rows", rowPX)).not.toBeNull();
            await pam.db.from("tabular_cells").delete().eq("row_id", rowPX);
            expect((await readBack("tabular_cells", "row_id", rowPX)).length).toBe(2);
            await vic.db.from("tabular_cells").delete().eq("review_id", reviewRP);
            expect((await readBack("tabular_cells", "review_id", reviewRP)).length).toBe(6);

            const temp = await pam.db.from("tabular_review_rows").insert({ review_id: reviewRP, label: "tmp", row_type: "document", document_id: docP1, sort_index: 8 }).select("id").single();
            const tempId = (temp.data as Row).id as string;
            await pam.db.from("tabular_review_rows").delete().eq("id", tempId);
            expect(await one("tabular_review_rows", tempId)).toBeNull();
        });

        it("refuses updates and deletes of row sources (only inserted, removed with the row)", async () => {
            expect((await outcome(alice.db.from("tabular_review_row_sources").update({ sort_index: 3 }).eq("row_id", rowP1))).errorCode).toBe("42501");
            expect((await outcome(alice.db.from("tabular_review_row_sources").delete().eq("row_id", rowP1))).errorCode).toBe("42501");
            expect((await readBack("tabular_review_row_sources", "row_id", rowP1))).toHaveLength(1);
        });
    });

    // -----------------------------------------------------------------------
    // Permission tables (closed) and their functions
    // -----------------------------------------------------------------------

    describe("direct access grants", () => {
        it("keeps the grant and legacy share tables closed to every user", async () => {
            for (const table of ["tabular_review_access_grants", "tabular_review_legacy_shares"]) {
                for (const user of [alice, bob, eve]) {
                    const read = await outcome(user.db.from(table).select("*"));
                    expect(read.rows).toBe(0);
                    expect(read.errorCode).toBe("42501");
                }
            }
            const grantsBefore = (await readBack("tabular_review_access_grants", "tabular_review_id", reviewRA)).length;
            expect((await outcome(alice.db.from("tabular_review_access_grants").insert({ tabular_review_id: reviewRA, email: eve.email, role: "owner" }))).errorCode).toBe("42501");
            expect((await outcome(alice.db.from("tabular_review_access_grants").update({ role: "owner" }).eq("tabular_review_id", reviewRA))).errorCode).toBe("42501");
            expect((await outcome(alice.db.from("tabular_review_access_grants").delete().eq("tabular_review_id", reviewRA))).errorCode).toBe("42501");
            expect((await outcome(eve.db.from("tabular_review_legacy_shares").insert({ tabular_review_id: reviewRA, email: eve.email }))).errorCode).toBe("42501");
            expect((await readBack("tabular_review_access_grants", "tabular_review_id", reviewRA)).length).toBe(grantsBefore);
        });

        it("lets an owner add, re-role and remove a grant, and refuses everyone else", async () => {
            const args = (user: RlsUser, extra: Row) => ({ p_user_id: user.id, p_user_email: user.email, p_review_id: reviewRA, ...extra });
            const added = await alice.db.rpc("upsert_tabular_review_grant", args(alice, { p_email: ` ${eve.email.toUpperCase()} `, p_role: "viewer" }));
            expect(added.error).toBeNull();
            expect(added.data).toMatchObject({ email: eve.email, role: "viewer", created_by: alice.id });
            expect((await outcome(eve.db.from("tabular_reviews").select("id").eq("id", reviewRA))).rows).toBe(1);
            // An owner by grant manages access too.
            const rerole = await dave.db.rpc("upsert_tabular_review_grant", args(dave, { p_email: eve.email, p_role: "editor" }));
            expect(rerole.error).toBeNull();
            expect((await readBack("tabular_review_access_grants", "tabular_review_id", reviewRA)).find((g) => g.email === eve.email)?.role).toBe("editor");

            for (const user of [bob, carol, una]) {
                const denied = await user.db.rpc("upsert_tabular_review_grant", args(user, { p_email: user === una ? nora.email : eve.email, p_role: "owner" }));
                expect(denied.error?.code).toMatch(/^(42501|P0002)$/);
            }
            const stranger = await nora.db.rpc("upsert_tabular_review_grant", args(nora, { p_email: nora.email, p_role: "owner" }));
            expect(stranger.error?.code).toBe("P0002");
            // Acting as someone else.
            const impersonated = await bob.db.rpc("upsert_tabular_review_grant", args(alice, { p_email: bob.email, p_role: "owner" }));
            expect(impersonated.error?.code).toBe("42501");
            expect((await readBack("tabular_review_access_grants", "tabular_review_id", reviewRA)).find((g) => g.email === bob.email)?.role).toBe("editor");

            expect((await bob.db.rpc("delete_tabular_review_grant", args(bob, { p_email: eve.email }))).error?.code).toBe("42501");
            const removed = await alice.db.rpc("delete_tabular_review_grant", args(alice, { p_email: eve.email }));
            expect(removed.data).toBe(true);
            expect((await alice.db.rpc("delete_tabular_review_grant", args(alice, { p_email: eve.email }))).data).toBe(false);
            expect((await outcome(eve.db.from("tabular_reviews").select("id").eq("id", reviewRA))).rows).toBe(0);
        });

        it("applies the application's validation", async () => {
            const call = (user: RlsUser, reviewId: string, email: string, role: string) =>
                user.db.rpc("upsert_tabular_review_grant", { p_user_id: user.id, p_user_email: user.email, p_review_id: reviewId, p_email: email, p_role: role });
            const cases: Array<[PromiseLike<{ error: { code?: string; message?: string } | null }>, string, RegExp]> = [
                [call(alice, reviewRA, alice.email, "viewer"), "22023", /yourself/],
                [call(alice, reviewRA, eve.email, "deny"), "22023", /Deny/],
                [call(alice, reviewRA, "not-an-email", "viewer"), "22023", /valid email/],
                [call(alice, reviewRA, eve.email, "admin"), "22023", /role must be/],
                [call(dave, reviewRA, alice.email, "viewer"), "22023", /creator already has owner/],
                [call(alice, reviewRA, "nobody@nowhere.test", "viewer"), "22023", /does not belong to a Mike user/],
                [call(mia, reviewRO, eve.email, "viewer"), "22023", /not a member of this organization/],
                [call(alice, reviewRP, eve.email, "viewer"), "23514", /access_inherited/],
            ];
            for (const [query, code, message] of cases) {
                const { error } = await query;
                expect(error?.code).toBe(code);
                expect(error?.message).toMatch(message);
            }
            expect((await readBack("tabular_review_access_grants", "tabular_review_id", reviewRA)).some((g) => g.email === eve.email)).toBe(false);
            // A member of the organization can be granted.
            const ok = await call(mia, reviewRO, nora.email, "viewer");
            expect(ok.error).toBeNull();
            await must(admin().from("tabular_review_access_grants").delete().eq("tabular_review_id", reviewRO).eq("email", nora.email));
        });

        it("lists grants to members only, answers a caller's own grant role, and reports whether any exist", async () => {
            const list = await carol.db.rpc("list_tabular_review_grants", { p_user_id: carol.id, p_user_email: carol.email, p_review_id: reviewRA });
            expect(list.error).toBeNull();
            expect((list.data as Row[]).map((g) => g.email).sort()).toEqual([bob.email, carol.email, dave.email, una.email].sort());
            expect((await eve.db.rpc("list_tabular_review_grants", { p_user_id: eve.id, p_user_email: eve.email, p_review_id: reviewRA })).error?.code).toBe("P0002");
            expect((await eve.db.rpc("list_tabular_review_grants", { p_user_id: carol.id, p_user_email: carol.email, p_review_id: reviewRA })).error?.code).toBe("42501");

            expect((await carol.db.rpc("get_tabular_review_grant_role", { p_user_id: carol.id, p_user_email: carol.email, p_review_id: reviewRA })).data).toBe("viewer");
            expect((await carol.db.rpc("get_tabular_review_grant_role", { p_user_id: bob.id, p_user_email: bob.email, p_review_id: reviewRA })).error?.code).toBe("42501");
            expect((await carol.db.rpc("get_tabular_review_grant_role", { p_user_id: carol.id, p_user_email: bob.email, p_review_id: reviewRA })).error?.code).toBe("42501");
            // The unconfirmed address cannot claim its grant, by its address or by passing none.
            expect((await una.db.rpc("get_tabular_review_grant_role", { p_user_id: una.id, p_user_email: una.email, p_review_id: reviewRA })).error?.code).toBe("42501");
            expect((await una.db.rpc("get_tabular_review_grant_role", { p_user_id: una.id, p_user_email: "", p_review_id: reviewRA })).data).toBeNull();

            expect((await pam.db.rpc("tabular_review_has_grants", { p_user_id: pam.id, p_user_email: pam.email, p_review_id: reviewRP })).data).toBe(false);
            expect((await carol.db.rpc("tabular_review_has_grants", { p_user_id: carol.id, p_user_email: carol.email, p_review_id: reviewRA })).data).toBe(true);
            expect((await eve.db.rpc("tabular_review_has_grants", { p_user_id: eve.id, p_user_email: eve.email, p_review_id: reviewRA })).error?.code).toBe("P0002");

            // The secret key passes any identity (the worker's path).
            expect((await admin().rpc("get_tabular_review_grant_role", { p_user_id: carol.id, p_user_email: carol.email, p_review_id: reviewRA })).data).toBe("viewer");
        });

        it("lets a user drop only grants made to their own address", async () => {
            const other = randomUUID();
            await must(admin().from("tabular_reviews").insert({ id: other, user_id: alice.id, title: "other" }));
            await must(admin().from("tabular_review_access_grants").insert([
                { tabular_review_id: other, email: carol.email, role: "viewer" },
                { tabular_review_id: other, email: bob.email, role: "viewer" },
            ]));
            try {
                expect((await carol.db.rpc("remove_tabular_review_grants_for_email", { p_email: bob.email })).error?.code).toBe("42501");
                expect((await una.db.rpc("remove_tabular_review_grants_for_email", { p_email: una.email })).error?.code).toBe("42501");
                expect((await readBack("tabular_review_access_grants", "tabular_review_id", other))).toHaveLength(2);
                const removed = await carol.db.rpc("remove_tabular_review_grants_for_email", { p_email: carol.email });
                expect(removed.data).toBe(2); // RA and other
                expect((await readBack("tabular_review_access_grants", "tabular_review_id", other)).map((g) => g.email)).toEqual([bob.email]);
            } finally {
                await admin().from("tabular_reviews").delete().eq("id", other);
                await admin().from("tabular_review_access_grants").upsert({ tabular_review_id: reviewRA, email: carol.email, role: "viewer" }, { onConflict: "tabular_review_id,email" });
            }
        });
    });

    // -----------------------------------------------------------------------
    // Generation lease
    // -----------------------------------------------------------------------

    describe("generation lease", () => {
        const begin = (user: RlsUser, reviewId: string, generationId: string, updatedAt: string, lease = 300) =>
            user.db.rpc("begin_tabular_review_generation", { target_review_id: reviewId, expected_updated_at: updatedAt, target_generation_id: generationId, lease_seconds: lease });

        it("lets an editor take, renew and release the lease, and nobody else touch it", async () => {
            const updatedAt = (await one("tabular_reviews", reviewRP))!.updated_at as string;
            const generation = randomUUID();
            expect((await begin(vic, reviewRP, randomUUID(), updatedAt)).error?.code).toBe("42501");
            expect((await begin(eve, reviewRP, randomUUID(), updatedAt)).data).toBe("not_found");
            expect((await one("tabular_reviews", reviewRP))?.active_generation_id).toBeNull();

            const started = await begin(pam, reviewRP, generation, updatedAt, 3600);
            expect(started.data).toBe("started");
            const leased = (await one("tabular_reviews", reviewRP))!;
            expect(leased.active_generation_id).toBe(generation);
            // A user's lease is capped at the application's 300 seconds.
            expect(Date.parse(leased.generation_lease_expires_at as string)).toBeLessThan(Date.now() + 310_000);

            // A second editor is told it is running; the viewer and the stranger
            // can neither renew nor release it, even with the generation id.
            expect((await begin(alice, reviewRP, randomUUID(), leased.updated_at as string)).data).toBe("running");
            for (const user of [vic, eve]) {
                expect((await user.db.rpc("renew_tabular_review_generation", { target_review_id: reviewRP, target_generation_id: generation, lease_seconds: 3600 })).data).toBeNull();
                expect((await user.db.rpc("finish_tabular_review_generation", { target_review_id: reviewRP, target_generation_id: generation })).data).toBeNull();
            }
            expect((await one("tabular_reviews", reviewRP))?.active_generation_id).toBe(generation);
            // Direct writes to the lease columns are refused.
            expect((await outcome(pam.db.from("tabular_reviews").update({ active_generation_id: null }).eq("id", reviewRP))).errorCode).toBe("42501");

            const renewed = await pam.db.rpc("renew_tabular_review_generation", { target_review_id: reviewRP, target_generation_id: generation, lease_seconds: 3600 });
            expect(renewed.data).toBe(true);
            const afterRenew = (await one("tabular_reviews", reviewRP))!;
            expect(Date.parse(afterRenew.generation_lease_expires_at as string)).toBeLessThan(Date.now() + 310_000);
            // A renewal does not make the client's snapshot stale.
            expect(afterRenew.updated_at).toBe(leased.updated_at);
            expect((await pam.db.rpc("finish_tabular_review_generation", { target_review_id: reviewRP, target_generation_id: randomUUID() })).data).toBeNull();
            expect((await pam.db.rpc("finish_tabular_review_generation", { target_review_id: reviewRP, target_generation_id: generation })).data).toBe(true);
            expect((await one("tabular_reviews", reviewRP))?.active_generation_id).toBeNull();
        });

        it("still serves the worker with the secret key", async () => {
            const updatedAt = (await one("tabular_reviews", reviewRA))!.updated_at as string;
            const generation = randomUUID();
            expect((await admin().rpc("begin_tabular_review_generation", { target_review_id: reviewRA, expected_updated_at: updatedAt, target_generation_id: generation, lease_seconds: 3600 })).data).toBe("started");
            expect((await admin().rpc("renew_tabular_review_generation", { target_review_id: reviewRA, target_generation_id: generation, lease_seconds: 3600 })).data).toBe(true);
            expect(Date.parse((await one("tabular_reviews", reviewRA))!.generation_lease_expires_at as string)).toBeGreaterThan(Date.now() + 1_000_000);
            expect((await admin().rpc("finish_tabular_review_generation", { target_review_id: reviewRA, target_generation_id: generation })).data).toBe(true);
        });
    });

    // -----------------------------------------------------------------------
    // Review chats
    // -----------------------------------------------------------------------

    describe("review chats", () => {
        it("shows every thread of a review to its members and nothing to anyone else", async () => {
            const chats = async (user: RlsUser) => ((await must(user.db.from("tabular_review_chats").select("id"))) as Row[]).map((c) => c.id).sort();
            expect(await chats(vic)).toEqual([chatPam]);
            expect(await chats(alice)).toEqual([chatAlice, chatPam].sort());
            expect(await chats(carol)).toEqual([chatAlice]);
            for (const user of [eve, una, nora]) expect(await chats(user)).toEqual([]);
            const messages = async (user: RlsUser) => ((await must(user.db.from("tabular_review_chat_messages").select("chat_id"))) as Row[]).length;
            expect(await messages(vic)).toBe(1);
            expect(await messages(alice)).toBe(2);
            expect(await messages(eve)).toBe(0);
            expect(await messages(una)).toBe(0);
        });

        it("lets an editor start a thread of their own and post into it only", async () => {
            const created = await pam.db.from("tabular_review_chats").insert({ review_id: reviewRP, user_id: pam.id, model: "m" }).select("id, title").single();
            expect(created.error).toBeNull();
            const chatId = (created.data as Row).id as string;
            try {
                const userTurn = randomUUID();
                expect((await pam.db.from("tabular_review_chat_messages").insert({ id: userTurn, chat_id: chatId, role: "user", content: "hi", author_user_id: pam.id })).error).toBeNull();
                const answer = randomUUID();
                expect((await pam.db.from("tabular_review_chat_messages").insert({ id: answer, chat_id: chatId, role: "assistant", content: [{ type: "text" }], author_user_id: pam.id, memory_input_message_id: userTurn })).error).toBeNull();
                expect((await pam.db.from("tabular_review_chat_messages").update({ content: [{ type: "stopped" }] }).eq("id", answer).select("id")).data).toHaveLength(1);
                // Her user turn is not an answer to rewrite.
                expect((await pam.db.from("tabular_review_chat_messages").update({ content: "edited" }).eq("id", userTurn).select("id")).data).toHaveLength(0);
                // The memory link must stay inside the thread.
                expect((await pam.db.from("tabular_review_chat_messages").insert({ id: randomUUID(), chat_id: chatId, role: "assistant", author_user_id: pam.id, memory_input_message_id: msgPam })).error?.code).toBe("42501");
                expect((await readBack("tabular_review_chat_messages", "chat_id", chatId))).toHaveLength(2);
            } finally {
                await admin().from("tabular_review_chats").delete().eq("id", chatId);
            }
        });

        it("refuses threads and turns from viewers, other members and strangers", async () => {
            const attempts = [
                vic.db.from("tabular_review_chats").insert({ review_id: reviewRP, user_id: vic.id }),
                eve.db.from("tabular_review_chats").insert({ review_id: reviewRP, user_id: eve.id }),
                pam.db.from("tabular_review_chats").insert({ review_id: reviewRP, user_id: alice.id }),
                // Posting into someone else's thread, even as the review owner.
                alice.db.from("tabular_review_chat_messages").insert({ id: randomUUID(), chat_id: chatPam, role: "user", content: "x", author_user_id: alice.id }),
                vic.db.from("tabular_review_chat_messages").insert({ id: randomUUID(), chat_id: chatPam, role: "user", content: "x", author_user_id: vic.id }),
                pam.db.from("tabular_review_chat_messages").insert({ id: randomUUID(), chat_id: chatPam, role: "user", content: "x", author_user_id: alice.id }),
                pam.db.from("tabular_review_chat_messages").insert({ id: randomUUID(), chat_id: chatPam, role: "system", content: "x", author_user_id: pam.id }),
                // Server-owned memory columns.
                pam.db.from("tabular_review_chat_messages").insert({ id: randomUUID(), chat_id: chatPam, role: "user", author_user_id: pam.id, memory_eligible_at: new Date().toISOString() }),
                pam.db.from("tabular_review_chat_messages").update({ memory_eligible_at: new Date().toISOString() }).eq("id", msgPam),
                pam.db.from("tabular_review_chat_messages").delete().eq("id", msgPam),
                pam.db.from("tabular_review_chats").update({ user_id: alice.id }).eq("id", chatPam),
                pam.db.from("tabular_review_chats").update({ review_id: reviewRA }).eq("id", chatPam),
            ];
            for (const attempt of attempts) {
                expect((await outcome(attempt)).errorCode).toBe("42501");
            }
            expect(await readBack("tabular_review_chat_messages", "chat_id", chatPam)).toHaveLength(1);
            expect((await readBack("tabular_review_chats", "review_id", reviewRP)).map((c) => c.id)).toEqual([chatPam]);
        });

        it("lets only a thread's creator rename or delete it (or the owner once the creator is gone)", async () => {
            for (const user of [alice, vic, eve]) {
                const renamed = await user.db.from("tabular_review_chats").update({ title: "taken" }).eq("id", chatPam).select("id");
                expect(renamed.data ?? []).toHaveLength(0);
                await user.db.from("tabular_review_chats").delete().eq("id", chatPam);
            }
            expect(await one("tabular_review_chats", chatPam)).toMatchObject({ title: "pam's thread" });
            expect((await pam.db.from("tabular_review_chats").update({ title: "renamed" }).eq("id", chatPam).select("id")).data).toHaveLength(1);
            expect((await one("tabular_review_chats", chatPam))?.title).toBe("renamed");

            const orphan = randomUUID();
            await must(admin().from("tabular_review_chats").insert({ id: orphan, review_id: reviewRP, user_id: null, title: "orphan" }));
            try {
                expect((await pam.db.from("tabular_review_chats").update({ title: "x" }).eq("id", orphan).select("id")).data).toHaveLength(0);
                expect((await alice.db.from("tabular_review_chats").update({ title: "kept by owner" }).eq("id", orphan).select("id")).data).toHaveLength(1);
                await alice.db.from("tabular_review_chats").delete().eq("id", orphan);
                expect(await one("tabular_review_chats", orphan)).toBeNull();
            } finally {
                await admin().from("tabular_review_chats").delete().eq("id", orphan);
            }
        });
    });

    // -----------------------------------------------------------------------
    // Listing functions
    // -----------------------------------------------------------------------

    describe("listing functions", () => {
        const overviewArgs = (user: RlsUser, extra: Row = {}) => ({
            p_user_id: user.id, p_user_email: user.email, p_project_id: null, p_scope: "all",
            p_limit: 100, p_offset: 0, p_search_term: null, p_sort_key: "created", p_sort_direction: "desc",
            ...extra,
        });

        it("returns the same rows to the user as the secret key does for that user", async () => {
            for (const user of [alice, bob, carol, dave, pam, vic, mia, max, eve, oscar]) {
                for (const extra of [{}, { p_project_id: projectP }, { p_workspace: "personal" }, { p_workspace: orgO }, { p_sort_key: "documents", p_sort_direction: "asc" }]) {
                    const asUser = await user.db.rpc("get_tabular_reviews_overview", overviewArgs(user, extra));
                    const asService = await admin().rpc("get_tabular_reviews_overview", overviewArgs(user, extra));
                    expect(asUser.error).toBeNull();
                    expect(asUser.data).toEqual(asService.data);
                }
                const idArgs = { p_user_id: user.id, p_user_email: user.email, p_project_id: null, p_scope: "all", p_search_term: null, p_limit: 100, p_offset: 0 };
                const ids = await user.db.rpc("get_tabular_review_ids_overview", idArgs);
                expect(ids.error).toBeNull();
                expect(ids.data).toEqual((await admin().rpc("get_tabular_review_ids_overview", idArgs)).data);
                const short = await user.db.rpc("get_tabular_reviews_overview", { p_user_id: user.id, p_user_email: user.email });
                expect(short.error).toBeNull();
                expect(short.data).toEqual((await admin().rpc("get_tabular_reviews_overview", { p_user_id: user.id, p_user_email: user.email })).data);
                const statusArgs = { p_user_id: user.id, p_user_email: user.email, p_review_ids: [reviewRA, reviewRP, reviewRO] };
                const status = await user.db.rpc("get_tabular_review_history_status", statusArgs);
                expect(status.error).toBeNull();
                expect(status.data).toEqual((await admin().rpc("get_tabular_review_history_status", statusArgs)).data);
            }
            const aliceRows = (await alice.db.rpc("get_tabular_reviews_overview", overviewArgs(alice))).data as Row[];
            expect(aliceRows.map((r) => r.id).sort()).toEqual([reviewRA, reviewRP].sort());
            expect(((await eve.db.rpc("get_tabular_reviews_overview", overviewArgs(eve))).data as Row[])).toEqual([]);
        });

        it("refuses another user's id or address, and an unconfirmed address", async () => {
            const calls = [
                eve.db.rpc("get_tabular_reviews_overview", overviewArgs(alice)),
                eve.db.rpc("get_tabular_reviews_overview", { ...overviewArgs(eve), p_user_email: carol.email }),
                eve.db.rpc("get_tabular_reviews_overview", { p_user_id: alice.id }),
                eve.db.rpc("get_tabular_review_ids_overview", { p_user_id: alice.id, p_user_email: alice.email, p_project_id: null, p_scope: "all", p_search_term: null, p_limit: 10, p_offset: 0 }),
                eve.db.rpc("get_tabular_review_history_status", { p_user_id: alice.id, p_user_email: alice.email, p_review_ids: [reviewRA] }),
                una.db.rpc("get_tabular_reviews_overview", overviewArgs(una)),
                una.db.rpc("get_tabular_review_history_status", { p_user_id: una.id, p_user_email: una.email, p_review_ids: [reviewRA] }),
            ];
            for (const call of calls) {
                expect((await call).error?.code).toBe("42501");
            }
            // Without the address the unconfirmed account reaches no grant.
            const blank = await una.db.rpc("get_tabular_reviews_overview", { ...overviewArgs(una), p_user_email: "" });
            expect(blank.data).toEqual([]);
            // Ids the caller cannot open come back empty.
            const status = await eve.db.rpc("get_tabular_review_history_status", { p_user_id: eve.id, p_user_email: eve.email, p_review_ids: [reviewRA, reviewRP, reviewRO] });
            expect(status.data).toEqual([]);
        });

        it("keeps the access rules themselves out of reach", async () => {
            expect((await alice.db.rpc("review_list_access", { p_user_id: bob.id, p_user_email: bob.email, p_project_id: null, p_workspace: null })).error).not.toBeNull();
            expect((await alice.db.rpc("review_access_role", { p_review_id: reviewRA, p_review_user_id: alice.id, p_project_id: null, p_org_id: null, p_user_id: bob.id, p_user_email: bob.email })).error).not.toBeNull();
        });
    });

    // -----------------------------------------------------------------------
    // Gate and catalog
    // -----------------------------------------------------------------------

    it("refuses a user's own token without the gate header", async () => {
        expect((await outcome(alice.direct.from("tabular_reviews").select("id"))).errorCode).toBe("42501");
        expect((await outcome(alice.direct.from("tabular_cells").select("id"))).errorCode).toBe("42501");
        expect((await alice.direct.rpc("get_tabular_reviews_overview", overviewArgsFor(alice))).error?.code).toBe("42501");
        expect((await alice.direct.rpc("begin_tabular_review_generation", { target_review_id: reviewRA, expected_updated_at: new Date().toISOString(), target_generation_id: randomUUID() })).error?.code).toBe("42501");
    });

    it("grants exactly the expected privileges, with policies for exactly the granted commands", () => {
        const tables = [
            "tabular_reviews", "tabular_review_access_grants", "tabular_review_legacy_shares",
            "tabular_review_rows", "tabular_review_row_sources", "tabular_cells",
            "tabular_review_chats", "tabular_review_chat_messages",
        ];
        const list = tables.map((t) => `'${t}'`).join(",");
        const tableGrants = sql(`select table_name || ':' || privilege_type from information_schema.role_table_grants where table_schema = 'public' and grantee = 'authenticated' and table_name in (${list}) order by 1`).split("\n").filter(Boolean);
        expect(tableGrants).toEqual([
            "tabular_cells:DELETE", "tabular_cells:SELECT",
            "tabular_review_chat_messages:SELECT",
            "tabular_review_chats:DELETE", "tabular_review_chats:SELECT",
            "tabular_review_row_sources:SELECT",
            "tabular_review_rows:DELETE", "tabular_review_rows:SELECT",
            "tabular_reviews:DELETE", "tabular_reviews:SELECT",
        ]);
        const columnGrants = sql(`select table_name || ':' || privilege_type || ':' || column_name from information_schema.column_privileges where table_schema = 'public' and grantee = 'authenticated' and privilege_type in ('INSERT', 'UPDATE') and table_name in (${list}) order by 1`).split("\n").filter(Boolean);
        const expected: Record<string, { INSERT: string[]; UPDATE: string[] }> = {
            tabular_cells: { INSERT: ["column_index", "document_id", "generation_id", "review_id", "row_id", "status"], UPDATE: ["content", "generation_id", "status"] },
            tabular_review_chat_messages: { INSERT: ["annotations", "author_user_id", "chat_id", "content", "id", "memory_input_message_id", "role"], UPDATE: ["annotations", "content"] },
            tabular_review_chats: { INSERT: ["model", "reasoning_level", "review_id", "title", "user_id"], UPDATE: ["model", "reasoning_level", "title", "updated_at"] },
            tabular_review_row_sources: { INSERT: ["document_id", "row_id", "sort_index"], UPDATE: [] },
            tabular_review_rows: { INSERT: ["document_id", "folder_id", "label", "library_folder_id", "review_id", "row_type", "sort_index"], UPDATE: ["sort_index"] },
            tabular_reviews: { INSERT: ["columns_config", "document_grouping", "document_ids", "model", "org_id", "project_id", "skill_id", "title", "user_id"], UPDATE: ["columns_config", "document_grouping", "document_ids", "model", "org_id", "project_id", "title", "updated_at"] },
        };
        const expectedColumns = Object.entries(expected).flatMap(([table, privileges]) =>
            (["INSERT", "UPDATE"] as const).flatMap((privilege) => privileges[privilege].map((column) => `${table}:${privilege}:${column}`)),
        ).sort();
        expect(columnGrants).toEqual(expectedColumns);
        expect(sql(`select count(*) from information_schema.role_table_grants where table_schema = 'public' and grantee = 'anon' and table_name in (${list})`)).toBe("0");
        expect(sql(`select count(*) from information_schema.column_privileges where table_schema = 'public' and grantee = 'anon' and table_name in (${list})`)).toBe("0");
        expect(sql(`select count(*) from pg_class where oid in (${tables.map((t) => `'public.${t}'::regclass`).join(",")}) and not relrowsecurity`)).toBe("0");
        const policies = sql(`select tablename || ':' || cmd || ':' || array_to_string(roles, ',') from pg_policies where schemaname = 'public' and tablename in (${list}) order by 1`).split("\n").filter(Boolean);
        expect(policies).toEqual([
            "tabular_cells:DELETE:authenticated", "tabular_cells:INSERT:authenticated", "tabular_cells:SELECT:authenticated", "tabular_cells:UPDATE:authenticated",
            "tabular_review_chat_messages:INSERT:authenticated", "tabular_review_chat_messages:SELECT:authenticated", "tabular_review_chat_messages:UPDATE:authenticated",
            "tabular_review_chats:DELETE:authenticated", "tabular_review_chats:INSERT:authenticated", "tabular_review_chats:SELECT:authenticated", "tabular_review_chats:UPDATE:authenticated",
            "tabular_review_row_sources:INSERT:authenticated", "tabular_review_row_sources:SELECT:authenticated",
            "tabular_review_rows:DELETE:authenticated", "tabular_review_rows:INSERT:authenticated", "tabular_review_rows:SELECT:authenticated", "tabular_review_rows:UPDATE:authenticated",
            "tabular_reviews:DELETE:authenticated", "tabular_reviews:INSERT:authenticated", "tabular_reviews:SELECT:authenticated", "tabular_reviews:UPDATE:authenticated",
        ]);
        // No function of this domain that takes a user id is callable by anon,
        // and every security definer one has a fixed search_path.
        const functions = sql(`select p.oid::regprocedure::text || ':' || p.prosecdef || ':' || has_function_privilege('anon', p.oid, 'execute') || ':' || has_function_privilege('authenticated', p.oid, 'execute') || ':' || coalesce(array_to_string(p.proconfig, ';'), '') from pg_proc p where p.pronamespace = 'public'::regnamespace and (p.proname like '%tabular%' or p.proname in ('review_access_role', 'review_list_access')) order by 1`).split("\n").filter(Boolean);
        const byName = Object.fromEntries(functions.map((line) => {
            const [signature, ...rest] = line.split(":");
            return [signature, rest.join(":")];
        }));
        expect(byName["review_access_role(uuid,uuid,uuid,uuid,text,text)"]).toMatch(/^false:false:false:/);
        expect(byName["review_list_access(text,text,text,text)"]).toMatch(/^false:false:false:/);
        expect(byName["stamp_tabular_cell_revision()"]).toMatch(/^false:false:false:/);
        for (const [signature, flags] of Object.entries(byName)) {
            const [definer, anon] = flags.split(":");
            expect(anon, signature).toBe("false");
            if (definer === "true") expect(flags, signature).toMatch(/search_path=""?$|search_path=""/);
        }
    });

    it("never runs the review verdict as a per-cell function on the grid read", () => {
        // The grid's main read (every cell of one review) evaluates the set
        // helpers once per statement: hashed subplans, not a per-row call.
        const explain = sql(`begin; select set_config('request.jwt.claims', '{"sub":"${alice.id}","role":"authenticated"}', true); set local role authenticated; explain (costs off) select * from public.tabular_cells where review_id = '${reviewRP}'; rollback;`);
        expect(explain).toMatch(/hashed SubPlan/);
        expect(explain).not.toMatch(/review_role\(/);
        expect(explain).not.toMatch(/document_role\(/);
    });

    function overviewArgsFor(user: RlsUser) {
        return {
            p_user_id: user.id, p_user_email: user.email, p_project_id: null, p_scope: "all",
            p_limit: 10, p_offset: 0, p_search_term: null, p_sort_key: "created", p_sort_direction: "desc",
        };
    }
});
