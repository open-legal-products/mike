import { deleteProjectsByIds } from "../../modules/projects/projects.service";
import {
    cancelPlaybookWork,
    deletePlaybook,
    deletePlaybookRun,
    PlaybookRequestError,
} from "../../modules/playbooks/playbooks.service";
import {
    captureInlineDocumentCleanup,
    completeInlineDocumentCleanup,
    deleteCollectionDocuments,
} from "../../modules/documents/documents.service";
import { type Db } from "../../lib/supabase";
import { assertStorageConfigured, deleteFile, deleteFileBestEffort, listFiles } from "../../lib/storage";
import { NonRetryableJobError } from "../../lib/dbq/runner";
import { removeGrantsForEmail } from "../../lib/projectAccess";
import {
    checkSkillAccess,
    createSharedRowAccessChecker,
    creatorScopedAllowed,
} from "../../lib/access";
import {
    canDeleteChat,
    canDeleteSkill,
    canDeleteTabularReview,
    type ProjectRole,
} from "../../lib/permissions";
import { mapWithConcurrency } from "../../lib/concurrency";
import { removeContentGrantsForEmail } from "../../lib/contentAccess";
import { chunkArray } from "../../lib/arrays";
import { wipeMemoryFiles } from "../../lib/memory/files";
import { listPersonalOrgIds } from "../../lib/personalOrgs";
import { deleteOrgContent } from "../organizations/purgeContent";
import { throwIfError } from "../../lib/serviceData";
import {
    ID_FILTER_BATCH_SIZE,
    queryFailureCause,
    selectAllByKey,
    uniqueIds,
} from "../../lib/batchedQuery";

// Every `.in()` id list travels in the request URL, for reads, updates and
// deletes alike. 500 UUIDs is about 18 KB of URL, past the gateway's limit;
// batches of ID_FILTER_BATCH_SIZE stay under it (as lib/access.ts does).
const DELETE_BATCH_SIZE = ID_FILTER_BATCH_SIZE;

async function deleteByIds(db: Db, table: string, ids: string[]) {
    for (const batch of chunkArray(ids, DELETE_BATCH_SIZE)) {
        const { error } = await (db as any).from(table).delete().in("id", batch);
        await throwIfError(error, `Failed to delete ${table}`);
    }
}

/**
 * Every row of a filtered read, keyset-paged by id. A single select returns at
 * most PostgREST's max_rows (1000 in supabase/config.toml) without an error,
 * so a cleanup that acted on one would delete (or keep) only that prefix and
 * still report success. `build` returns the filtered builder, without order
 * or limit. A failure throws "<context>: <message>", like throwIfError.
 */
async function selectEveryRow<T extends Record<string, unknown>>(
    context: string,
    build: () => unknown,
): Promise<T[]> {
    try {
        return await selectAllByKey<T>(context, build);
    } catch (error) {
        const failure = queryFailureCause(error) as { message?: string } | null;
        throw new Error(`${context}: ${failure?.message ?? "unknown error"}`, {
            cause: error,
        });
    }
}

/** {@link selectEveryRow} for a filter on many ids, one URL-safe batch at a time. */
async function selectEveryRowIn<T extends Record<string, unknown>>(
    context: string,
    ids: string[],
    build: (batch: string[]) => unknown,
): Promise<T[]> {
    const rows: T[] = [];
    for (const batch of chunkArray(ids, DELETE_BATCH_SIZE)) {
        rows.push(...(await selectEveryRow<T>(context, () => build(batch))));
    }
    return rows;
}

/**
 * Fence and purge scoped memory before its owner row cascades away. The
 * database function empties the body under the file's row lock and advances
 * its epoch in the same transaction, so a curator job that is already in
 * flight cannot write learned content back onto a deleted owner.
 */
async function wipeMemoryForOwners(
    db: Db,
    scope: "user" | "project",
    ownerIds: string[],
) {
    const uniqueOwnerIds = uniqueIds(ownerIds);
    if (uniqueOwnerIds.length === 0) return;
    const ownerColumn = scope === "user" ? "user_id" : "project_id";

    for (const ownerBatch of chunkArray(uniqueOwnerIds, DELETE_BATCH_SIZE)) {
        const { data, error } = await db
            .from("memory_files")
            .select("id")
            .eq("scope", scope)
            .in(ownerColumn, ownerBatch);
        await throwIfError(error, `Failed to load ${scope} memory files`);

        const ids = ((data ?? []) as { id?: unknown }[]).flatMap((row) =>
            typeof row.id === "string" && row.id ? [row.id] : [],
        );
        try {
            await wipeMemoryFiles(db, ids, { enabled: false });
        } catch (error) {
            throw new Error(`Failed to purge ${scope} memory`, { cause: error });
        }
    }
}

/**
 * Split the projects a user created into the personal ones (destroyed on
 * account deletion) and the organization ones (kept, and detached).
 */
async function partitionOwnedProjects(
    db: Db,
    userId: string,
): Promise<{ personal: string[]; org: string[] }> {
    const rows = await selectEveryRow<{ id: string | null; org_id?: string | null }>(
        "Failed to load user projects",
        () => db.from("projects").select("id, org_id").eq("user_id", userId),
    );
    return {
        personal: uniqueIds(
            rows.filter((row) => !row.org_id).map((row) => row.id),
        ),
        org: uniqueIds(rows.filter((row) => !!row.org_id).map((row) => row.id)),
    };
}

/** The project-tree tables that carry both a `user_id` and a `project_id`. */
const PROJECT_CONTENT_TABLES = [
    "documents",
    "chats",
    "tabular_reviews",
    "project_subfolders",
] as const;

/**
 * Every organization-owned project this user left content in — including
 * projects somebody else created.
 *
 * The distinction matters more than it looks. A departing associate's
 * uploads mostly live in matters a partner opened, so scoping retention to
 * "org projects this user created" keeps the container and deletes the
 * contents: the firm is left with an empty matter and no idea what used to
 * be in it. What the organization owns is the project, and therefore
 * everything inside it, whoever happened to put it there.
 */
async function orgProjectIdsHoldingUserContent(
    db: Db,
    userId: string,
): Promise<string[]> {
    const results = await Promise.all(
        PROJECT_CONTENT_TABLES.map((table) =>
            selectEveryRow<{ project_id: string | null }>(
                `Failed to load ${table} projects`,
                () =>
                    (db as any)
                        .from(table)
                        .select("id, project_id")
                        .eq("user_id", userId)
                        .not("project_id", "is", null),
            ),
        ),
    );

    const unique = uniqueIds(results.flat().map((row) => row.project_id));
    if (unique.length === 0) return [];

    const orgProjectIds: string[] = [];
    for (const batch of chunkArray(unique, DELETE_BATCH_SIZE)) {
        const { data, error } = await db
            .from("projects")
            .select("id, org_id")
            .in("id", batch);
        await throwIfError(error, "Failed to classify projects holding content");
        orgProjectIds.push(
            ...uniqueIds(
                (
                    (data ?? []) as {
                        id: string | null;
                        org_id?: string | null;
                    }[]
                )
                    .filter((row) => !!row.org_id)
                    .map((row) => row.id),
            ),
        );
    }
    return uniqueIds(orgProjectIds);
}

/**
 * Documents that must go when this account is erased: the ones they uploaded
 * plus everything sitting in a personal project of theirs — MINUS anything
 * the organization owns, which stays behind.
 *
 * A document is the organization's if it lives in an org project or carries
 * an `org_id` of its own (org-tagged documents can sit outside any project).
 */
async function getDocumentIdsForAccountDeletion(
    db: Db,
    userId: string,
    personalProjectIds: string[],
    orgProjectIds: string[],
): Promise<string[]> {
    type DocRow = {
        id: string | null;
        org_id?: string | null;
        skill_id?: string | null;
    };
    const [ownedDocs, projectDocs, orgProjectDocs] = await Promise.all([
        selectEveryRow<DocRow>("Failed to load user documents", () =>
            db.from("documents").select("id, org_id, skill_id").eq("user_id", userId),
        ),
        selectEveryRowIn<DocRow>(
            "Failed to load project documents",
            personalProjectIds,
            (batch) =>
                db
                    .from("documents")
                    .select("id, org_id, skill_id")
                    .in("project_id", batch),
        ),
        selectEveryRowIn<DocRow>(
            "Failed to load organization project documents",
            orgProjectIds,
            (batch) =>
                db.from("documents").select("id, org_id").in("project_id", batch),
        ),
    ]);

    const candidates = [...ownedDocs, ...projectDocs];

    // A skill asset (documents.skill_id) belongs to its skill. When
    // the skill is organization-owned it survives this deletion, and an
    // asset stripped from a surviving skill is a skill that silently
    // stopped working — so those documents are kept (and detached) too.
    const skillIds = uniqueIds(
        candidates.map((row) => row.skill_id ?? null),
    );
    const survivingSkillIds = new Set<string>();
    for (const batch of chunkArray(skillIds, DELETE_BATCH_SIZE)) {
        const { data: skillRows, error: skillError } = await db
            .from("skills")
            .select("id, org_id")
            .in("id", batch);
        await throwIfError(skillError, "Failed to classify skills");
        for (const row of (skillRows ?? []) as {
            id: string | null;
            org_id?: string | null;
        }[]) {
            if (row.id && row.org_id) survivingSkillIds.add(row.id);
        }
    }

    const keep = new Set([
        ...uniqueIds(orgProjectDocs.map((row) => row.id)),
        ...uniqueIds(
            candidates.filter((row) => !!row.org_id).map((row) => row.id),
        ),
        ...uniqueIds(
            candidates
                .filter(
                    (row) =>
                        !!row.skill_id &&
                        survivingSkillIds.has(row.skill_id),
                )
                .map((row) => row.id),
        ),
    ]);

    return uniqueIds(candidates.map((row) => row.id)).filter(
        (id) => !keep.has(id),
    );
}

/**
 * Re-anchor the content the departing user left inside organization projects.
 * Their rows survive with `user_id = NULL` — the content belongs to the
 * organization, and its FKs are ON DELETE SET NULL so the auth.users cascade
 * that follows this cleanup will not take them.
 */
async function detachOrgProjectContent(
    db: Db,
    userId: string,
    orgProjectIds: string[],
) {
    if (orgProjectIds.length > 0) {
        for (const table of PROJECT_CONTENT_TABLES) {
            for (const batch of chunkArray(orgProjectIds, DELETE_BATCH_SIZE)) {
                const { error } = await (db as any)
                    .from(table)
                    .update({ user_id: null })
                    .eq("user_id", userId)
                    .in("project_id", batch);
                await throwIfError(error, `Failed to detach ${table}`);
            }
        }
        // Only the projects this user actually created change hands. The set
        // above deliberately includes colleagues' projects — that is how
        // their content gets kept — and blanking `user_id` there would erase
        // a living colleague's authorship of a project they still own.
        for (const batch of chunkArray(orgProjectIds, DELETE_BATCH_SIZE)) {
            const { error } = await db
                .from("projects")
                .update({ user_id: null })
                .eq("user_id", userId)
                .in("id", batch);
            await throwIfError(error, "Failed to detach organization projects");
        }
    }

    // Org-tagged content that sits outside any project still belongs to the
    // organization; `org_id` is the whole claim.
    for (const table of ["documents", "tabular_reviews", "chats"] as const) {
        const { error } = await (db as any)
            .from(table)
            .update({ user_id: null })
            .eq("user_id", userId)
            .not("org_id", "is", null);
        await throwIfError(error, `Failed to detach organization ${table}`);
    }

    // A firm's shared skills are not the personal property of whoever
    // first drafted them.
    const { error: skillError } = await db
        .from("skills")
        .update({ user_id: null })
        .eq("user_id", userId)
        .not("org_id", "is", null);
    await throwIfError(skillError, "Failed to detach organization skills");

    await detachChildrenOfSurvivingContent(db, userId);
}

/**
 * Two kinds of row hang off content that has just been handed to an
 * organization and carry a `user_id` of their own: the chat threads attached
 * to a review, and the asset documents attached to a skill
 * (documents.skill_id). Their parent FKs already cascade, so keeping the
 * parent while cascading the child away would leave a review nobody appears
 * to have worked on and a skill whose assets have silently vanished.
 */
async function detachChildrenOfSurvivingContent(db: Db, userId: string) {
    const pairs = [
        {
            table: "tabular_review_chats",
            fk: "review_id",
            parent: "tabular_reviews",
            label: "review chats",
        },
        {
            // Skill assets are `documents` rows with a skill_id since
            // 20260901_03 folded skill_reference_documents away.
            table: "documents",
            fk: "skill_id",
            parent: "skills",
            label: "skill assets",
        },
    ] as const;

    for (const { table, fk, parent, label } of pairs) {
        const rows = await selectEveryRow<Record<string, string | null>>(
            `Failed to load ${label}`,
            () => (db as any).from(table).select(`id, ${fk}`).eq("user_id", userId),
        );

        const parentIds = uniqueIds(rows.map((row) => row[fk]));
        if (parentIds.length === 0) continue;

        // A parent survives when it is org-owned — either detached moments
        // ago (user_id now null) or created by somebody still present.
        const survivors: string[] = [];
        for (const batch of chunkArray(parentIds, DELETE_BATCH_SIZE)) {
            const { data: parents, error: parentError } = await (db as any)
                .from(parent)
                .select("id, org_id")
                .in("id", batch);
            await throwIfError(parentError, `Failed to classify ${label}`);
            survivors.push(
                ...uniqueIds(
                    (
                        (parents ?? []) as {
                            id: string | null;
                            org_id?: string | null;
                        }[]
                    )
                        .filter((row) => !!row.org_id)
                        .map((row) => row.id),
                ),
            );
        }
        if (survivors.length === 0) continue;

        for (const batch of chunkArray(
            uniqueIds(survivors),
            DELETE_BATCH_SIZE,
        )) {
            const { error: detachError } = await (db as any)
                .from(table)
                .update({ user_id: null })
                .eq("user_id", userId)
                .in(fk, batch);
            await throwIfError(detachError, `Failed to detach ${label}`);
        }
    }
}

/**
 * Which of these storage keys is still spoken for by a surviving database row.
 *
 * Storage keys are namespaced by the *uploader*, not by the owner:
 * `documents/{uploaderId}/{documentId}/…`. Once an organization keeps a
 * departing user's uploads, "everything under this user's prefix" and
 * "everything this account is losing" stop being the same set of bytes, and
 * the only authority on which is which is the rows themselves.
 */
async function claimedStoragePaths(
    db: Db,
    paths: string[],
): Promise<Set<string>> {
    const claimed = new Set<string>();
    const claim = (value: unknown) => {
        if (typeof value === "string" && paths.includes(value))
            claimed.add(value);
    };

    for (const batch of chunkArray(paths, DELETE_BATCH_SIZE)) {
        // Skill-asset files are claimed through document_versions too:
        // 20260901_03 gave every legacy reference file a version row carrying
        // its original workflow-references/ storage path.
        const [versions, pdfVersions] = await Promise.all([
            db
                .from("document_versions")
                .select("storage_path, pdf_storage_path")
                .in("storage_path", batch),
            db
                .from("document_versions")
                .select("storage_path, pdf_storage_path")
                .in("pdf_storage_path", batch),
        ]);
        await throwIfError(versions.error, "Failed to classify stored versions");
        await throwIfError(
            pdfVersions.error,
            "Failed to classify stored version PDFs",
        );

        for (const row of [
            ...((versions.data ?? []) as Record<string, unknown>[]),
            ...((pdfVersions.data ?? []) as Record<string, unknown>[]),
        ]) {
            claim(row.storage_path);
            claim(row.pdf_storage_path);
        }

        // A public playbook handed to the organization keeps its files under
        // the departed creator's prefix.
        const [playbooks, playbookSources] = await Promise.all([
            db
                .from("playbooks")
                .select("source_storage_key")
                .in("source_storage_key", batch),
            db
                .from("playbook_sources")
                .select("storage_key")
                .in("storage_key", batch),
        ]);
        await throwIfError(playbooks.error, "Failed to classify playbook files");
        await throwIfError(
            playbookSources.error,
            "Failed to classify playbook source files",
        );
        for (const row of (playbooks.data ?? []) as Record<string, unknown>[])
            claim(row.source_storage_key);
        for (const row of (playbookSources.data ?? []) as Record<string, unknown>[])
            claim(row.storage_key);
    }

    return claimed;
}

/**
 * Sweep whatever is left under the departing user's storage prefixes — but
 * only the objects that nothing in the database still points at.
 *
 * This used to delete the prefixes wholesale, which was correct only while
 * "the uploader's account is gone" implied "the uploaded rows are gone". It
 * no longer does: an organization keeps the documents and skill references
 * its departing member created, and those rows still address bytes filed
 * under that member's id. Deleting the prefix left the firm holding a
 * document row whose every version pointed at a 404.
 *
 * MUST run after the row deletions, so "a row still claims this key" is
 * simply a question the database can answer.
 */
async function deleteOrphanedUserStorage(db: Db, userId: string) {
    try {
        const paths = [
            ...new Set([
                ...(await listFiles(`documents/${userId}/`)),
                ...(await listFiles(`workflow-references/${userId}/`)),
                // Playbook files, plus staged imports and source uploads that
                // an interrupted request never consumed: no row or trigger
                // owns those.
                ...(await listFiles(`playbooks/${userId}/`)),
                // Staged and sealed objects of an upload that had not
                // finished, and PDF renditions. Session rows cascade with
                // the user; a rendition a kept version still points at is
                // claimed below.
                ...(await listFiles(`upload-sessions/${userId}/`)),
                ...(await listFiles(`converted-pdfs/${userId}/`)),
            ]),
        ];
        if (paths.length === 0) return;

        const claimed = await claimedStoragePaths(db, paths);
        await Promise.all(
            paths
                .filter((path) => !claimed.has(path))
                .map((path) =>
                    deleteFileBestEffort(path, "user-prefix-cleanup"),
                ),
        );
    } catch {
        // Version-linked objects are deleted above. Prefix cleanup is best-effort
        // for orphaned files left behind by interrupted uploads.
    }
}

/**
 * Purge the account's export artifacts (`exports/<userId>/…`). Each object
 * here is a complete copy of the account's data, and once account deletion
 * purges the user's db_jobs rows this listing is the last enumeration of
 * those objects anywhere. So unlike the orphan sweep above, failures MUST
 * propagate: the caller is a durable job (or the route's inline fallback,
 * which surfaces a 5xx) and a retry re-runs this with the listing intact.
 * Swallowing here would let erasure report success while a full export of
 * the user's data survives with nothing left pointing at it.
 */
async function deleteUserExportArtifacts(userId: string) {
    let paths: string[];
    try {
        paths = await listFiles(`exports/${userId}/`);
    } catch (err) {
        throw new Error(
            `Failed to list export artifacts: ${
                err instanceof Error ? err.message : "unknown error"
            }`,
        );
    }
    let failures = 0;
    for (const path of paths) {
        try {
            await deleteFile(path);
        } catch {
            failures += 1;
        }
    }
    if (failures > 0) {
        throw new Error(
            `Failed to delete ${failures}/${paths.length} export artifacts`,
        );
    }
}

/** One organization that stands between a user and deleting their account. */
export type AccountDeletionOrgBlocker = {
    org_id: string;
    name: string;
    /**
     * "members" — other people are still in the org and would be left with
     * nobody able to administer it (or, worse, with an arbitrary successor).
     * "content" — legacy wire value for no other members. The organization
     * still requires explicit deletion, even when it owns no content.
     */
    reason: "members" | "content";
};

/**
 * The organizations that make this account undeletable, and why.
 *
 * An account that is the sole owner of any team organization cannot be
 * deleted, including when that organization is empty.
 * The user must appoint another owner or delete the organization first.
 *
 * Both of the alternatives were implemented here before, and both were wrong:
 *
 *  - Auto-promoting "the earliest remaining member" hands a firm's matters to
 *    whoever happened to join first, with no audit row and no consent. Worse,
 *    the cleanup_org_admin_access_overrides trigger then deletes that
 *    member's `deny` overrides — so a person deliberately walled off from a
 *    matter becomes its owner as a side effect of somebody else closing their
 *    account.
 *  - Leaving the membership row "for the auth.users cascade" produced an
 *    organization with zero members: invisible in every listing, undeletable
 *    (its content FKs are ON DELETE RESTRICT), and holding content nobody can
 *    reach. In practice the cascade did not even get that far — the
 *    org_member_protect_resource_ownership trigger refuses to remove a member
 *    who still owns the org's projects, so the durable account.delete job
 *    failed forever while the user, whose sessions were revoked and who had
 *    been sent to the login page, could simply log back in.
 *
 * Refusing up front is the only outcome that leaves the database, the
 * organization and the user in a state each of them agrees with.
 */
export async function listOrgsBlockingAccountDeletion(
    db: Db,
    userId: string,
): Promise<AccountDeletionOrgBlocker[]> {
    const { data: memberships, error: membershipError } = await db
        .from("org_members")
        .select("id, org_id, role, organizations!inner(id)")
        .is("organizations.deleted_at", null)
        .eq("user_id", userId);
    await throwIfError(membershipError, "Failed to load org memberships");
    // The account's own organization is the account's: what it holds is
    // deleted with everything else of theirs, so it never stands in the way.
    const personalOrgIds = await listPersonalOrgIds(db, userId);

    const blockers: AccountDeletionOrgBlocker[] = [];
    for (const m of (memberships ?? []) as {
        id: string;
        org_id: string;
        role: string;
    }[]) {
        if (m.role !== "owner") continue;
        if (personalOrgIds.has(m.org_id)) continue;

        const { data: otherOwners, error: otherOwnersError } = await db
            .from("org_members")
            .select("id")
            .eq("org_id", m.org_id)
            .eq("role", "owner")
            .neq("id", m.id)
            .limit(1);
        await throwIfError(otherOwnersError, "Failed to load org owners");
        // Somebody else owns it too: leaving is unremarkable.
        if (((otherOwners ?? []) as unknown[]).length > 0) continue;

        const { data: otherMembers, error: otherMembersError } = await db
            .from("org_members")
            .select("id")
            .eq("org_id", m.org_id)
            .neq("id", m.id)
            .limit(1);
        await throwIfError(
            otherMembersError,
            "Failed to load remaining org members",
        );
        const hasOtherMembers = ((otherMembers ?? []) as unknown[]).length > 0;

        const { data: org, error: orgError } = await db
            .from("organizations")
            .select("id, name")
            .eq("id", m.org_id)
            .maybeSingle();
        await throwIfError(orgError, "Failed to load organization");
        blockers.push({
            org_id: m.org_id,
            name:
                typeof (org as { name?: unknown } | null)?.name === "string"
                    ? ((org as { name: string }).name)
                    : "your organization",
            reason: hasOtherMembers ? "members" : "content",
        });
    }
    return blockers;
}

/** Remove remaining membership references and cancel pending invitations.
 * The account deletion transaction normally already removed team memberships.
 * Keep the last-owner check here for direct callers and interrupted old jobs.
 */
export async function deleteUserOrganizations(
    db: Db,
    userId: string,
    userEmail?: string | null,
) {
    const { data: memberships, error: membershipError } = await db
        .from("org_members")
        .select("id, org_id, role, organizations!inner(id)")
        .is("organizations.deleted_at", null)
        .eq("user_id", userId);
    await throwIfError(membershipError, "Failed to load org memberships");
    // Left alone: the account's own organization is removed with the account
    // itself (organizations.personal_user_id cascades), so a deletion that is
    // interrupted and resumed never leaves an account without one.
    const personalOrgIds = await listPersonalOrgIds(db, userId);

    for (const m of (memberships ?? []) as {
        id: string;
        org_id: string;
        role: string;
    }[]) {
        if (personalOrgIds.has(m.org_id)) continue;
        if (m.role === "owner") {
            const { data: otherOwners, error: otherOwnersError } = await db
                .from("org_members")
                .select("id")
                .eq("org_id", m.org_id)
                .eq("role", "owner")
                .neq("id", m.id)
                .limit(1);
            await throwIfError(otherOwnersError, "Failed to load org owners");
            if (((otherOwners ?? []) as unknown[]).length === 0) {
                throw new NonRetryableJobError(
                    `Cannot delete this account while it is the only owner of organization ${m.org_id}`,
                );
            }
        }

        const { error: deleteError } = await db
            .from("org_members")
            .delete()
            .eq("id", m.id);
        await throwIfError(deleteError, "Failed to remove org membership");
    }

    const normalizedEmail = userEmail?.trim().toLowerCase();
    if (normalizedEmail) {
        const { error: inviteError } = await db
            .from("org_invitations")
            .update({
                status: "cancelled",
                cancelled_at: new Date().toISOString(),
            })
            .eq("email", normalizedEmail)
            .eq("status", "pending");
        await throwIfError(inviteError, "Failed to cancel org invitations");
    }
}

/** What a Settings "Delete all" did: rows deleted, and rows it left alone. */
export type BulkDeleteOutcome = { deleted: number; kept: number };

type SharedRow = {
    id: string;
    user_id: string | null;
    project_id: string | null;
    org_id?: string | null;
};

/** Distinct projects (and organizations) checked at once, not rows. */
const ACCESS_CHECK_CONCURRENCY = 8;

/**
 * Split rows into the ones the caller may delete one at a time and the rest,
 * using the same access derivation as the single-item routes. The checker
 * resolves each project's verdict once, and the caller's own standalone rows
 * once per organization, so the cost follows the containers, not the rows.
 * A row the caller can no longer reach at all is kept, as its single delete
 * would answer 404.
 */
async function partitionDeletable(
    rows: SharedRow[],
    check: ReturnType<typeof createSharedRowAccessChecker>,
    allowed: (access: { isCreator: boolean; projectRole: ProjectRole }) => boolean,
): Promise<{ deletable: string[]; kept: number }> {
    const verdicts = await mapWithConcurrency(
        rows,
        ACCESS_CHECK_CONCURRENCY,
        async (row) => {
            const access = await check(row);
            return access.ok && allowed(access);
        },
    );
    const deletable = rows.filter((_, index) => verdicts[index]).map((row) => row.id);
    return { deletable, kept: rows.length - deletable.length };
}

/** Narrow a query to one workspace, matching public.workspace_matches. */
function inWorkspace<Q>(query: Q, orgId: string | null): Q {
    const filter = query as unknown as {
        eq(column: string, value: string): Q;
        is(column: string, value: null): Q;
    };
    return orgId ? filter.eq("org_id", orgId) : filter.is("org_id", null);
}

/**
 * The chats a user started in one workspace: an organization's (`orgId`), or
 * Personal's (`orgId` null), matching public.workspace_matches. Settings'
 * "Delete all" works on the active workspace only, so clearing Personal
 * history never reaches a firm's, nor one firm's another's.
 *
 * It deletes exactly what DELETE /chat/:chatId would let the caller delete
 * (canDeleteChat): a chat they started in a project where they are now a
 * Viewer, or can no longer open, stays and is counted as kept.
 */
export async function deleteAllUserChats(
    db: Db,
    userId: string,
    orgId: string | null,
    userEmail: string | null | undefined,
): Promise<BulkDeleteOutcome> {
    // Conversation BEFORE DELETE triggers fence in-flight curator promotion
    // in the same transaction, including Word chats removed by document
    // cascades. A Word chat belongs to its author alone (no project, no
    // grants), so it is deleted by filter; the document rows stay, since one
    // document can hold chats in several workspaces.
    const assistantChats = await selectEveryRow<SharedRow>(
        "Failed to load assistant chats",
        () =>
            inWorkspace(
                db
                    .from("chats")
                    .select("id, user_id, project_id, org_id")
                    .eq("user_id", userId),
                orgId,
            ),
    );
    const assistant = await partitionDeletable(
        assistantChats,
        createSharedRowAccessChecker("chat", userId, userEmail, db),
        canDeleteChat,
    );
    for (const batch of chunkArray(assistant.deletable, DELETE_BATCH_SIZE)) {
        const { error } = await db.from("chats").delete().in("id", batch);
        await throwIfError(error, "Failed to delete assistant chats");
    }

    const wordResult = await inWorkspace(
        db.from("word_chats").delete().eq("user_id", userId),
        orgId,
    ).select("id");
    await throwIfError(wordResult.error, "Failed to delete Word chats");
    const wordDeleted = (wordResult.data ?? []).length;
    await deleteUnusedWordDocuments(db, userId);

    const reviewChats = await deleteUserTabularReviewChats(
        db,
        userId,
        orgId,
        userEmail,
    );
    return {
        deleted: assistant.deletable.length + wordDeleted + reviewChats.deleted,
        kept: assistant.kept + reviewChats.kept,
    };
}

/**
 * The Word documents a user has no chat about any more, in any workspace.
 * A row only links a document open in Word to its chats, so once its last
 * chat is gone nothing else refers to it; one that still has a chat in
 * another workspace stays.
 */
async function deleteUnusedWordDocuments(db: Db, userId: string) {
    const documents = await selectEveryRow<{ id: string | null }>(
        "Failed to load Word documents",
        () => db.from("word_documents").select("id").eq("user_id", userId),
    );
    const documentIds = uniqueIds(documents.map((row) => row.id));
    if (documentIds.length === 0) return;
    const inUse = new Set(
        (
            await selectEveryRowIn<{ id: string | null; word_document_id: string | null }>(
                "Failed to load Word chats",
                documentIds,
                (batch) =>
                    db
                        .from("word_chats")
                        .select("id, word_document_id")
                        .eq("user_id", userId)
                        .in("word_document_id", batch),
            )
        ).map((row) => row.word_document_id),
    );
    const unused = documentIds.filter((id) => !inUse.has(id));
    for (const batch of chunkArray(unused, DELETE_BATCH_SIZE)) {
        const { error } = await db
            .from("word_documents")
            .delete()
            .eq("user_id", userId)
            .in("id", batch);
        await throwIfError(error, "Failed to delete Word documents");
    }
}

/**
 * A tabular review chat has no workspace of its own; it is in its review's.
 * The user's chats on other people's reviews count too. Its single delete
 * (ensureReviewChatWriteAccess) needs access to the review and authorship of
 * the chat, so a chat on a review the caller can no longer open is kept.
 */
async function deleteUserTabularReviewChats(
    db: Db,
    userId: string,
    orgId: string | null,
    userEmail: string | null | undefined,
): Promise<BulkDeleteOutcome> {
    const rows = await selectEveryRow<{
        id: string | null;
        review_id: string | null;
    }>("Failed to load tabular chats", () =>
        db.from("tabular_review_chats").select("id, review_id").eq("user_id", userId),
    );

    const reviews = await selectEveryRowIn<SharedRow>(
        "Failed to load tabular reviews",
        uniqueIds(rows.map((row) => row.review_id)),
        (batch) =>
            inWorkspace(
                db
                    .from("tabular_reviews")
                    .select("id, user_id, project_id, org_id")
                    .in("id", batch),
                orgId,
            ),
    );
    const reachable = await partitionDeletable(
        reviews,
        createSharedRowAccessChecker("tabular_review", userId, userEmail, db),
        // Every chat here is the caller's own, so the creator rule passes
        // whenever the review can be opened at all.
        (access) => creatorScopedAllowed({ ...access, isCreator: true }, userId),
    );
    const reachableReviews = new Set(reachable.deletable);
    const inWorkspaceReviews = new Set(reviews.map((review) => review.id));

    const chatsInWorkspace = rows.filter(
        (row) => !!row.id && !!row.review_id && inWorkspaceReviews.has(row.review_id),
    );
    const deletable = uniqueIds(
        chatsInWorkspace
            .filter((row) => reachableReviews.has(row.review_id as string))
            .map((row) => row.id),
    );
    await deleteByIds(db, "tabular_review_chats", deletable);
    return { deleted: deletable.length, kept: chatsInWorkspace.length - deletable.length };
}

/**
 * The tabular reviews a user created in one workspace (`orgId` null is
 * Personal) that they may delete one at a time (canDeleteTabularReview): their
 * standalone reviews, and the reviews in projects they own. A review in a
 * project where they are an Editor or Viewer stays and is counted as kept.
 */
export async function deleteAllUserTabularReviews(
    db: Db,
    userId: string,
    orgId: string | null,
    userEmail: string | null | undefined,
): Promise<BulkDeleteOutcome> {
    const reviews = await selectEveryRow<SharedRow>(
        "Failed to load tabular reviews",
        () =>
            inWorkspace(
                db
                    .from("tabular_reviews")
                    .select("id, user_id, project_id, org_id")
                    .eq("user_id", userId),
                orgId,
            ),
    );
    if (reviews.length === 0) return { deleted: 0, kept: 0 };

    const { deletable, kept } = await partitionDeletable(
        reviews,
        createSharedRowAccessChecker("tabular_review", userId, userEmail, db),
        (access) => canDeleteTabularReview(access.projectRole),
    );

    // The parent delete is atomic. Its FK cascades fire the conversation
    // fence trigger for every child chat, including one created concurrently.
    await deleteByIds(db, "tabular_reviews", deletable);

    return { deleted: deletable.length, kept };
}

/**
 * The library a user keeps in one workspace (`orgId` null is Personal):
 * every file and template they filed there, and the folders. Project
 * documents and skill assets are not the library's and stay.
 *
 * A library item belongs to its creator alone, and its single delete
 * (POST /library/:kind/documents/bulk-delete, DELETE
 * /library/:kind/folders/:folderId) asks only that, so nothing is ever
 * kept here.
 */
export async function deleteAllUserLibrary(
    db: Db,
    userId: string,
    orgId: string | null,
): Promise<BulkDeleteOutcome> {
    const rows = await selectEveryRow<{
        id: string | null;
        skill_id?: string | null;
        library_kind?: string | null;
    }>("Failed to load library documents", () =>
        inWorkspace(
            db
                .from("documents")
                .select("id, skill_id, library_kind")
                .eq("user_id", userId)
                .is("project_id", null),
            orgId,
        ),
    );
    // Skill assets belong to their skill, so the skills delete owns them.
    const library = rows.filter((row) => !row.skill_id);
    const idsOf = (kind: "file" | "template") =>
        uniqueIds(
            library
                .filter((row) =>
                    kind === "file"
                        ? row.library_kind == null || row.library_kind === "file"
                        : row.library_kind === "template",
                )
                .map((row) => row.id),
        );

    // The same delete as the library's own bulk delete, so both follow one
    // rule for eligibility and storage cleanup.
    let deleted = 0;
    for (const kind of ["file", "template"] as const) {
        for (const batch of chunkArray(idsOf(kind), DELETE_BATCH_SIZE)) {
            const result = await deleteCollectionDocuments(
                db,
                { kind: "library", userId, libraryKind: kind },
                batch,
            );
            if (!result.ok) {
                throw new Error("Failed to delete library documents", {
                    cause: result.kind === "error" ? result.error : result.detail,
                });
            }
            deleted += result.data.deletedIds.length;
        }
    }

    // A folder delete cascades to the folders inside it.
    const { error: folderError } = await inWorkspace(
        db.from("library_folders").delete().eq("user_id", userId),
        orgId,
    );
    await throwIfError(folderError, "Failed to delete library folders");

    return { deleted, kept: 0 };
}

/**
 * The skills a user created in one workspace (`orgId` null is Personal)
 * that they may delete one at a time (canDeleteSkill, as DELETE
 * /skills/:skillId asks it): those they are still an Owner of. One an
 * override has taken them off, or one they can no longer open, stays and is
 * counted as kept. Shares, quick actions and default installations of a
 * skill cascade with it, and its asset documents go with it.
 */
export async function deleteAllUserSkills(
    db: Db,
    userId: string,
    orgId: string | null,
    userEmail: string | null | undefined,
): Promise<BulkDeleteOutcome> {
    const skills = await selectEveryRow<{ id: string | null }>(
        "Failed to load skills",
        () => inWorkspace(db.from("skills").select("id").eq("user_id", userId), orgId),
    );
    const skillIds = uniqueIds(skills.map((row) => row.id));
    const verdicts = await mapWithConcurrency(
        skillIds,
        ACCESS_CHECK_CONCURRENCY,
        async (skillId) => {
            const access = await checkSkillAccess(skillId, userId, userEmail, db);
            return access.ok && canDeleteSkill(access.projectRole);
        },
    );
    const deletable = skillIds.filter((_, index) => verdicts[index]);

    for (const batch of chunkArray(deletable, DELETE_BATCH_SIZE)) {
        const keys = await captureInlineDocumentCleanup(db, { skillIds: batch });
        const { error } = await db
            .from("skills")
            .delete()
            .eq("user_id", userId)
            .in("id", batch);
        await throwIfError(error, "Failed to delete skills");
        await completeInlineDocumentCleanup(db, keys);
    }
    return { deleted: deletable.length, kept: skillIds.length - deletable.length };
}

/** Single playbook deletes running at once: each reads, deletes and audits. */
const PLAYBOOK_DELETE_CONCURRENCY = 4;

/**
 * Runs one single-item playbook delete and says whether it happened. The
 * refusals the single route answers with a 403, 404 or 409 (not an owner,
 * no longer reachable, a conflict) mean the item is kept; anything else is
 * a failure and throws. Running work is no refusal: the single deletes stop
 * it first.
 */
async function deletedUnlessRefused(remove: () => Promise<unknown>): Promise<boolean> {
    try {
        await remove();
        return true;
    } catch (error) {
        if (error instanceof PlaybookRequestError && error.status !== 400) return false;
        throw error;
    }
}

/**
 * A user's playbooks in one workspace (`orgId` null is Personal): the ones
 * they created, with their review history, supplementary documents and
 * shares; the reviews they ran with anyone else's playbook there; and their
 * imports. A review still running or an import still compiling is stopped,
 * then deleted (cancelPlaybookWork): it writes nothing afterwards.
 *
 * Each playbook and each review goes through its own single delete
 * (deletePlaybook, deletePlaybookRun), so it deletes exactly what the
 * person could delete one at a time and records the same audit events. A
 * playbook they are no longer an Owner of stays and is counted as kept.
 */
export async function deleteAllUserPlaybooks(
    db: Db,
    userId: string,
    orgId: string | null,
    userEmail: string | null | undefined,
): Promise<BulkDeleteOutcome> {
    const playbooks = await selectEveryRow<{ id: string | null }>(
        "Failed to load playbooks",
        () =>
            inWorkspace(db.from("playbooks").select("id").eq("user_id", userId), orgId),
    );
    const playbookIds = uniqueIds(playbooks.map((row) => row.id));
    const playbookResults = await mapWithConcurrency(
        playbookIds,
        PLAYBOOK_DELETE_CONCURRENCY,
        (playbookId) =>
            deletedUnlessRefused(() => deletePlaybook(userId, playbookId, db, userEmail)),
    );

    // A run has no workspace of its own; it is in its playbook's. Runs of a
    // deleted playbook went with it.
    const runs = await selectEveryRow<{
        id: string | null;
        playbook_id: string | null;
    }>("Failed to load playbook runs", () =>
        db.from("playbook_runs").select("id, playbook_id").eq("user_id", userId),
    );
    const playbooksInWorkspace = new Set<string>();
    for (const batch of chunkArray(
        uniqueIds(runs.map((row) => row.playbook_id)),
        DELETE_BATCH_SIZE,
    )) {
        const { data, error } = await inWorkspace(
            db.from("playbooks").select("id").in("id", batch),
            orgId,
        );
        await throwIfError(error, "Failed to load run playbooks");
        for (const row of (data ?? []) as { id: string | null }[]) {
            if (row.id) playbooksInWorkspace.add(row.id);
        }
    }
    const runIds = uniqueIds(
        runs
            .filter((row) => !!row.playbook_id && playbooksInWorkspace.has(row.playbook_id))
            .map((row) => row.id),
    );
    const runResults = await mapWithConcurrency(
        runIds,
        PLAYBOOK_DELETE_CONCURRENCY,
        (runId) => deletedUnlessRefused(() => deletePlaybookRun(userId, runId, db, userEmail)),
    );

    // An import still compiling is stopped first, then deleted with the
    // rest: it stores nothing once its row is gone.
    const runningImports = await selectEveryRow<{ id: string | null }>(
        "Failed to load playbook imports",
        () =>
            inWorkspace(
                db
                    .from("playbook_imports")
                    .select("id")
                    .eq("user_id", userId)
                    .eq("status", "running"),
                orgId,
            ),
    );
    await cancelPlaybookWork(db, userId, {
        importIds: uniqueIds(runningImports.map((row) => row.id)),
    });
    const { error: importError } = await inWorkspace(
        db.from("playbook_imports").delete().eq("user_id", userId),
        orgId,
    );
    await throwIfError(importError, "Failed to delete playbook imports");

    const results = [...playbookResults, ...runResults];
    const deleted = results.filter(Boolean).length;
    return { deleted, kept: results.length - deleted };
}

/**
 * Hand each organization-public playbook this user created to an owner of
 * that organization before the account goes.
 *
 * `playbooks.user_id` is NOT NULL and cascades from auth.users, so unlike a
 * project or skill a playbook cannot be detached to a null creator: left
 * alone, the firm's published policy would vanish with whoever first wrote
 * it. The organization's owners already own every public playbook, so the
 * creator moves to the same successor the departure functions pick for the
 * rest of a leaver's work. A private playbook is not the organization's and
 * is deleted with the account, matching docs/playbooks.md.
 */
async function handOverOrgPlaybooks(db: Db, userId: string) {
    const rows = await selectEveryRow<{ org_id?: string | null }>(
        "Failed to load organization playbooks",
        () =>
            db
                .from("playbooks")
                .select("id, org_id")
                .eq("user_id", userId)
                .eq("visibility", "organization")
                .not("org_id", "is", null),
    );

    const orgIds = uniqueIds(rows.map((row) => row.org_id ?? null));
    for (const orgId of orgIds) {
        const successor = await db.rpc("org_default_departure_successor", {
            p_org_id: orgId,
            p_departing: [userId],
        });
        await throwIfError(successor.error, "Failed to find a playbook successor");
        // No other owner: nobody is left to own it, so it goes with the account.
        if (typeof successor.data !== "string" || !successor.data) continue;
        const { error: updateError } = await db
            .from("playbooks")
            .update({ user_id: successor.data })
            .eq("user_id", userId)
            .eq("org_id", orgId)
            .eq("visibility", "organization");
        await throwIfError(updateError, "Failed to hand over organization playbooks");
    }
}

/**
 * Delete the playbooks this user created (after handOverOrgPlaybooks kept the
 * organization's), the reviews and imports they ran on anyone's playbook, and
 * the shares addressed to their email. The parent delete cascades runs,
 * sources, shares and overrides; the playbook storage triggers queue durable
 * cleanup of the imported file and every supplementary file in the same
 * transaction. deleteOrphanedUserStorage clears the same bytes promptly.
 */
async function deleteUserPlaybooks(
    db: Db,
    userId: string,
    userEmail?: string | null,
) {
    const normalizedEmail = userEmail?.trim().toLowerCase();
    const results = await Promise.all([
        db.from("playbook_runs").delete().eq("user_id", userId),
        db.from("playbook_imports").delete().eq("user_id", userId),
        normalizedEmail
            ? db
                  .from("playbook_shares")
                  .delete()
                  .eq("shared_with_email", normalizedEmail)
            : Promise.resolve({ error: null }),
    ]);
    for (const result of results) {
        await throwIfError(result.error, "Failed to delete playbook data");
    }

    const { error } = await db.from("playbooks").delete().eq("user_id", userId);
    await throwIfError(error, "Failed to delete playbooks");
}

/**
 * Destroy the projects a user created in one workspace (`orgId` null is
 * Personal), with everything inside them.
 *
 * In an organization this is what deleting each one would do: its creator is
 * its owner (public.project_access_role), and an owner may delete it. Other
 * members' projects, and the projects of other workspaces, are untouched.
 */
export async function deleteUserProjects(
    db: Db,
    userId: string,
    orgId: string | null,
) {
    const projects = await selectEveryRow<{ id: string | null }>(
        "Failed to load user projects",
        () => {
            const created = db.from("projects").select("id").eq("user_id", userId);
            return orgId ? created.eq("org_id", orgId) : created.is("org_id", null);
        },
    );

    return deleteProjectsByIds(
        db,
        projects.map((row) => row.id).filter((id): id is string => !!id),
    );
}

/**
 * Erase personal account data after checking organization ownership blockers.
 * Retain organization work and contributed folder trees in surviving projects,
 * detaching the departing user's attribution before their account is removed.
 */
export async function deleteUserAccountData(
    db: Db,
    userId: string,
    userEmail?: string | null,
) {
    // REFUSAL BEFORE DESTRUCTION — and this must be the first statement in
    // the function. The same question used to be asked by
    // deleteUserOrganizations at the very END of the cascade, by which point
    // the account's documents, storage objects and audit rows were already
    // gone: the refusal was real, but it arrived after the data it was meant
    // to protect had been destroyed, and the failed job could never undo it.
    // Ask while nothing has been touched, so a refusal costs nothing.
    const blockers = await listOrgsBlockingAccountDeletion(db, userId);
    if (blockers.length > 0) {
        throw new NonRetryableJobError(
            `Cannot delete this account while it is the only owner of ${blockers
                .map((blocker) => `${blocker.org_id} (${blocker.reason})`)
                .join(", ")}`,
        );
    }
    if (process.env.DB_JOBS_ENABLED === "false") assertStorageConfigured();

    // The same transaction as member removal, before any grants or creator
    // references are detached. Safe to repeat after the request already ran it.
    const departure = await db.rpc("prepare_account_org_departures", { p_user_id: userId });
    await throwIfError(departure.error, "Failed to hand over organization work");

    for (const personalOrgId of await listPersonalOrgIds(db, userId)) {
        await deleteOrgContent(db, personalOrgId);
    }

    const { personal: personalProjectIds, org: createdOrgProjectIds } =
        await partitionOwnedProjects(db, userId);
    // Retention follows the organization's projects, not this user's. Their
    // own org projects must be kept AND detached; a colleague's org project
    // they contributed to must be kept without changing hands.
    const orgProjectIds = uniqueIds([
        ...createdOrgProjectIds,
        ...(await orgProjectIdsHoldingUserContent(db, userId)),
    ]);
    const documentIds = await getDocumentIdsForAccountDeletion(
        db,
        userId,
        personalProjectIds,
        orgProjectIds,
    );

    // With workers disabled, preserve an inline cleanup snapshot. Normal
    // deployments rely on the version trigger's transactional cleanup jobs.
    const doomedVersionPaths = await captureInlineDocumentCleanup(db, { documentIds });

    await Promise.all([
        // Direct project access is a grant row, so revoking this person's
        // access means deleting every grant addressed to their email.
        removeGrantsForEmail(db, userEmail),
        // Chat and review invitations are grant rows too. They can outlive
        // the recipient's account, so remove them explicitly by email.
        removeContentGrantsForEmail(db, userEmail),
        deleteUserExportArtifacts(userId),
    ]);

    // Hand the organization's projects (and the content inside them) over to
    // the organization BEFORE the by-user deletions below run, so those
    // deletions no longer match the rows we are keeping.
    await detachOrgProjectContent(db, userId, orgProjectIds);
    await handOverOrgPlaybooks(db, userId);

    await deleteByIds(db, "documents", documentIds);

    // A contributed folder can contain other people's nested folders. Keep
    // the tree in surviving projects; deleting owned projects below still
    // cascades their whole tree. The nullable attribution FK survives auth deletion.
    const { error: folderError } = await db.from("project_subfolders")
        .update({ user_id: null }).eq("user_id", userId);
    await throwIfError(folderError, "Failed to preserve contributed folders");

    const deletions = [
        db.from("tabular_review_chats").delete().eq("user_id", userId),
        db.from("tabular_reviews").delete().eq("user_id", userId),
        db.from("chats").delete().eq("user_id", userId),
        db.from("word_documents").delete().eq("user_id", userId),
        db.from("hidden_skills").delete().eq("user_id", userId),
        db
            .from("skill_open_source_submissions")
            .delete()
            .eq("submitted_by_user_id", userId),
        db.from("skill_shares").delete().eq("shared_by_user_id", userId),
        userEmail
            ? db
                  .from("skill_shares")
                  .delete()
                  .eq("shared_with_email", userEmail.trim().toLowerCase())
            : Promise.resolve({ error: null }),
        // Personal history is erased; organization history keeps its action
        // evidence without the departing account identifier or email.
        db.from("audit_events").delete().eq("user_id", userId).is("org_id", null),
        db.from("audit_events").update({ user_id: null, user_email: null }).eq("user_id", userId).not("org_id", "is", null),
        db.from("quick_actions").delete().eq("user_id", userId),
        db
            .from("default_skill_installations")
            .delete()
            .eq("user_id", userId),
    ];

    const results = await Promise.all(deletions);
    for (const result of results) {
        await throwIfError(result.error, "Failed to delete account data");
    }

    const { error: skillsError } = await db
        .from("skills")
        .delete()
        .eq("user_id", userId);
    await throwIfError(skillsError, "Failed to delete skills");

    await deleteUserPlaybooks(db, userId, userEmail);

    // `wipe_memory_file` empties the body under the file's row lock and bumps
    // its epoch, fencing any curator job still in flight. Organization project
    // memory is deliberately excluded: it belongs to the surviving project,
    // not its departing author.
    await wipeMemoryForOwners(db, "user", [userId]);
    // This helper atomically fences every remaining project/review chat before
    // deleting the project and destructively purges its scoped memory.
    await deleteProjectsByIds(db, personalProjectIds);

    // Every doomed row is gone; now the bytes they pointed at may follow.
    // Doing this earlier — before the row deletions — meant any failure in
    // between left a live account whose documents all 404. In this order a
    // failure leaves orphaned bytes instead, and the claim-filtered sweep
    // below reclaims those in the same request.
    await completeInlineDocumentCleanup(db, doomedVersionPaths);

    // Only now — with every doomed row actually gone — is it safe to ask the
    // database which objects under this user's storage prefixes are orphans.
    await deleteOrphanedUserStorage(db, userId);

    // Cancel pending invitations and clean up any remaining membership
    // references. Team memberships were offboarded before personal erasure.
    await deleteUserOrganizations(db, userId, userEmail);
}
