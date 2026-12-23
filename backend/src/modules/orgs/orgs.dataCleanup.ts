// Bulk deletion of what an organization owns.
//
// Behind the facade, used when an owner clears content from the
// organization's Privacy & data page. Organization deletion itself retains
// content during its recovery period; the lifecycle SQL sweep owns expiry.
//
// Callers authorize first (owner only). Nothing here checks a role, and every
// function throws on a failed read or write so a partial purge is never
// reported as a finished one.

import {
    captureInlineDocumentCleanup,
    completeInlineDocumentCleanup,
} from "../documents/documents.service";
import { deleteProjectsByIds } from "../projects/projects.service";
import { chunkArray } from "../../lib/arrays";
import { selectAllByKey, selectInBatches } from "../../lib/batchedQuery";
import { wipeMemoryFiles as wipeMemoryFilesBatch } from "../../lib/memory/files";
import { dbJobsEnabled } from "../../lib/dbq/runner";
import { deleteFilesBestEffort, storageBroker } from "../../lib/storage";
import type { Db } from "../../lib/supabase";
import { playbookImportJobKey, playbookReviewJobKey } from "../playbooks/playbooks.service";

/** `in(...)` travels in the request URL; 50 uuids stay under the gateway's limit. */
const BATCH_SIZE = 50;

/**
 * Upper bound on select-then-delete rounds. A round that deletes nothing
 * ends the loop on its own; this only stops a store that keeps answering
 * with the same rows from spinning forever.
 */
const MAX_ROUNDS = 10_000;

type OrgContentTable =
    | "projects"
    | "documents"
    | "chats"
    | "tabular_reviews"
    | "skills"
    | "playbooks";

function fail(message: string): never {
    throw new Error(message);
}

/**
 * One page of the ids this organization owns in `table`. Read a page at a
 * time, and again after each delete, so the API's row cap cannot leave a
 * tail behind and rows created mid-purge are still picked up.
 */
async function nextOrgIds(
    db: Db,
    table: OrgContentTable,
    orgId: string,
): Promise<string[]> {
    const { data, error } = await db
        .from(table)
        .select("id")
        .eq("org_id", orgId)
        .limit(BATCH_SIZE);
    if (error) fail(`Failed to load organization ${table}`);
    return ((data ?? []) as { id?: unknown }[])
        .map((row) => row.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
}

async function purgeOrgTable(
    db: Db,
    table: OrgContentTable,
    orgId: string,
    deleteBatch: (ids: string[]) => Promise<void>,
): Promise<number> {
    let deleted = 0;
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
        const ids = await nextOrgIds(db, table, orgId);
        if (ids.length === 0) return deleted;
        await deleteBatch(ids);
        deleted += ids.length;
    }
    return fail(`Failed to finish deleting organization ${table}`);
}

/** Every project the organization owns, with its documents, chats and reviews. */
export async function deleteOrgProjects(db: Db, orgId: string): Promise<number> {
    return purgeOrgTable(db, "projects", orgId, async (ids) => {
        await deleteProjectsByIds(db, ids);
    });
}

/** Every skill the organization owns, with its attached documents. */
export async function deleteOrgSkills(db: Db, orgId: string): Promise<number> {
    // One capture, one delete and one cleanup hand-off per page of (at most
    // BATCH_SIZE) skills, not three round trips per skill.
    return purgeOrgTable(db, "skills", orgId, async (ids) => {
        const keys = await captureInlineDocumentCleanup(db, { skillIds: ids });
        const { error } = await db
            .from("skills")
            .delete()
            .in("id", ids)
            .eq("org_id", orgId);
        if (error) fail("Failed to delete organization skills");
        await completeInlineDocumentCleanup(db, keys);
    });
}

/** Organization documents that sit outside any project or skill. */
export async function deleteOrgDocuments(db: Db, orgId: string): Promise<number> {
    return purgeOrgTable(db, "documents", orgId, async (ids) => {
        const keys = await captureInlineDocumentCleanup(db, { documentIds: ids });
        const { error } = await db
            .from("documents")
            .delete()
            .eq("org_id", orgId)
            .in("id", ids);
        if (error) fail("Failed to delete organization documents");
        await completeInlineDocumentCleanup(db, keys);
    });
}

/**
 * The organization's library: every member's files and templates outside
 * any project, and the folders they are filed in. Project documents and
 * skill assets stay with their project or skill.
 */
export async function deleteOrgLibrary(db: Db, orgId: string): Promise<number> {
    let deleted = 0;
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
        // library_kind is never null; "skill_asset" rows are a skill's.
        const { data, error } = await db
            .from("documents")
            .select("id")
            .eq("org_id", orgId)
            .is("project_id", null)
            .is("skill_id", null)
            .in("library_kind", ["file", "template"])
            .limit(BATCH_SIZE);
        if (error) fail("Failed to load organization library documents");
        const ids = ((data ?? []) as { id?: unknown }[])
            .map((row) => row.id)
            .filter((id): id is string => typeof id === "string" && id.length > 0);
        if (ids.length === 0) {
            // A folder delete cascades to the folders inside it.
            const folders = await db.from("library_folders").delete().eq("org_id", orgId);
            if (folders.error) fail("Failed to delete organization library folders");
            return deleted;
        }
        const keys = await captureInlineDocumentCleanup(db, { documentIds: ids });
        const deletion = await db
            .from("documents")
            .delete()
            .eq("org_id", orgId)
            .is("project_id", null)
            .in("id", ids);
        if (deletion.error) fail("Failed to delete organization library documents");
        await completeInlineDocumentCleanup(db, keys);
        deleted += ids.length;
    }
    return fail("Failed to finish deleting organization library documents");
}

/** Every tabular review the organization owns, with its cells and chats. */
export async function deleteOrgTabularReviews(
    db: Db,
    orgId: string,
): Promise<number> {
    return purgeOrgTable(db, "tabular_reviews", orgId, async (ids) => {
        // The parent delete is atomic; its cascades fence each child chat.
        const { error } = await db
            .from("tabular_reviews")
            .delete()
            .eq("org_id", orgId)
            .in("id", ids);
        if (error) fail("Failed to delete organization tabular reviews");
    });
}

/**
 * The files a batch of playbooks owns: each imported guide and every
 * supplementary document. Read only when DB jobs are disabled; otherwise the
 * playbook storage triggers queue their durable cleanup with the delete.
 */
async function inlinePlaybookStorageKeys(
    db: Db,
    orgId: string,
    ids: string[],
): Promise<string[]> {
    // The playbook storage triggers queue the files' durable cleanup with the
    // delete; inline removal is only for deployments without DB jobs, and
    // never through the storage broker, which refuses deletes from the API.
    if (dbJobsEnabled() || storageBroker()) return [];
    const [playbooks, sources] = await Promise.all([
        db
            .from("playbooks")
            .select("source_storage_key")
            .eq("org_id", orgId)
            .in("id", ids),
        db.from("playbook_sources").select("storage_key").in("playbook_id", ids),
    ]);
    if (playbooks.error || sources.error)
        fail("Failed to load organization playbook files");
    return [
        ...((playbooks.data ?? []) as { source_storage_key?: unknown }[]).map(
            (row) => row.source_storage_key,
        ),
        ...((sources.data ?? []) as { storage_key?: unknown }[]).map(
            (row) => row.storage_key,
        ),
    ].filter((key): key is string => typeof key === "string" && key.length > 0);
}

/**
 * Every playbook the organization owns, public or private, with its runs,
 * supplementary documents, shares and files, then its import records. A
 * review still running or an import still compiling is stopped first
 * (public.cancel_db_jobs), and writes nothing once its row is gone.
 */
export async function deleteOrgPlaybooks(
    db: Db,
    orgId: string,
): Promise<number> {
    const deleted = await purgeOrgTable(db, "playbooks", orgId, async (ids) => {
        const keys = await inlinePlaybookStorageKeys(db, orgId, ids);
        await cancelRunningPlaybookWork(db, "playbook_runs", "playbook_id", ids);
        // Runs, sources, shares and overrides cascade in this statement.
        const { error } = await db
            .from("playbooks")
            .delete()
            .eq("org_id", orgId)
            .in("id", ids);
        if (error) fail("Failed to delete organization playbooks");
        await deleteFilesBestEffort(keys, "org-playbook-purge");
    });

    await cancelRunningPlaybookWork(db, "playbook_imports", "org_id", [orgId]);
    const { error } = await db
        .from("playbook_imports")
        .delete()
        .eq("org_id", orgId);
    if (error) fail("Failed to delete organization playbook imports");
    return deleted;
}

/** Cancel the jobs of the running reviews or imports matched. */
async function cancelRunningPlaybookWork(
    db: Db,
    table: "playbook_runs" | "playbook_imports",
    column: string,
    values: string[],
): Promise<void> {
    const { data, error } = await db
        .from(table)
        .select("id")
        .in(column, values)
        .eq("status", "running");
    if (error) fail(`Failed to load running ${table}`);
    const ids = ((data ?? []) as { id: string }[]).map((row) => row.id);
    if (ids.length === 0) return;
    const key = table === "playbook_runs" ? playbookReviewJobKey : playbookImportJobKey;
    const cancel = await db.rpc("cancel_db_jobs", { p_dedupe_keys: ids.map(key) });
    if (cancel.error) fail("Failed to stop running playbook work");
}

/**
 * Every id the organization owns in `table`, without deleting anything.
 * Used where the rows stay and only something attached to them goes.
 */
async function allOrgIds(
    db: Db,
    table: OrgContentTable,
    orgId: string,
): Promise<string[]> {
    const ids: string[] = [];
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
        const { data, error } = await db
            .from(table)
            .select("id")
            .eq("org_id", orgId)
            .order("id", { ascending: true })
            .range(ids.length, ids.length + 999);
        if (error) fail(`Failed to load organization ${table}`);
        const page = ((data ?? []) as { id?: unknown }[])
            .map((row) => row.id)
            .filter((id): id is string => typeof id === "string" && id.length > 0);
        ids.push(...page);
        if (page.length < 1000) return ids;
    }
    return fail(`Failed to load organization ${table}`);
}

/**
 * The organization's chat history: assistant chats it owns, chats inside its
 * projects, and the chats attached to its tabular reviews. The projects and
 * reviews themselves stay.
 */
export async function deleteOrgChats(db: Db, orgId: string): Promise<void> {
    await purgeOrgTable(db, "chats", orgId, async (ids) => {
        const { error } = await db
            .from("chats")
            .delete()
            .eq("org_id", orgId)
            .in("id", ids);
        if (error) fail("Failed to delete organization chats");
    });

    const projectIds = await allOrgIds(db, "projects", orgId);
    for (const batch of chunkArray(projectIds, BATCH_SIZE)) {
        const { error } = await db.from("chats").delete().in("project_id", batch);
        if (error) fail("Failed to delete organization project chats");
    }

    const reviewIds = await allOrgIds(db, "tabular_reviews", orgId);
    for (const batch of chunkArray(reviewIds, BATCH_SIZE)) {
        const { error } = await db
            .from("tabular_review_chats")
            .delete()
            .in("review_id", batch);
        if (error) fail("Failed to delete organization tabular review chats");
    }
}

/**
 * Empty the organization's memory: every project it owns, and each member's
 * own memory for this organization. The files stay,
 * and stay enabled, so memory rebuilds from later conversations; the database
 * function empties each body under its row lock so an in-flight curator job
 * cannot write the old content back.
 */
export async function deleteOrgMemories(db: Db, orgId: string): Promise<void> {
    // Each member's own memory for this organization. It is private to them
    // and nobody here reads it; clearing the organization's memory clears
    // these too, so that nothing learned in it is left anywhere.
    const memberFiles = await (async () => {
        try {
            return await selectAllByKey<{ id: string }>("organization member memory", () =>
                  db
                    .from("memory_files")
                    .select("id")
                    .eq("scope", "user")
                    .eq("org_id", orgId));
        } catch (error) {
            // 42703: a database from before memory was per workspace has none.
            const code = (error as { cause?: { code?: string } }).cause?.code;
            if (code === "42703" || code === "PGRST204") return [];
            return fail("Failed to load organization memory");
        }
    })();
    await wipeMemoryFiles(db, memberFiles.map((row) => row.id));

    const projectIds = await allOrgIds(db, "projects", orgId);
    let projectFiles: { id: string }[];
    try {
        projectFiles = await selectInBatches<{ id: string }>(
            "organization project memory",
            projectIds,
            (batch) =>
                db
                    .from("memory_files")
                    .select("id")
                    .eq("scope", "project")
                    .in("project_id", batch),
        );
    } catch {
        return fail("Failed to load organization memory");
    }
    await wipeMemoryFiles(db, projectFiles.map((row) => row.id));
}

/** Empty the files (keeping each one's enabled setting under its lock). */
async function wipeMemoryFiles(db: Db, ids: string[]): Promise<void> {
    try {
        await wipeMemoryFilesBatch(db, ids, { enabled: null });
    } catch {
        fail("Failed to delete organization memory");
    }
}
