import { deleteUserPrivateMemories } from "../../lib/memory/bulk";
import {
    deleteAllUserChats,
    deleteAllUserLibrary,
    deleteAllUserPlaybooks,
    deleteAllUserSkills,
    deleteAllUserTabularReviews,
    deleteUserProjects,
    type BulkDeleteOutcome,
} from "./dataCleanup";
import type { Db } from "../../lib/supabase";
import {
    deleteExportArtifacts,
    EXPORTS_DELETED_WITH,
} from "../exports/exportArtifacts";
import { withKind, type ErrorKind } from "../../lib/appError";

/**
 * The failure as the route's sendInternalError should report it: its kind
 * names the flow that broke, the thrown value (an Error or a PostgREST
 * object) stays the cause so its code still extracts. Nothing is logged
 * here — the route logs the same object once, with the request id.
 */
function deletionFailure(kind: ErrorKind, message: string, cause: unknown): Error {
    return withKind(cause, kind, message);
}

type BulkDeleteResult =
    | ({ ok: true } & BulkDeleteOutcome)
    | { ok: false; error: unknown };

export async function deleteUserChats(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: string | null,
): Promise<BulkDeleteResult> {
    try {
        const outcome = await deleteAllUserChats(db, userId, orgId, userEmail);
        await deleteExportArtifacts(db, userId, orgId, EXPORTS_DELETED_WITH.chats);
        return { ok: true, ...outcome };
    } catch (err) {
        return {
            ok: false,
            error: deletionFailure("db.query_failed", "chat deletion failed", err),
        };
    }
}

/**
 * Nothing is ever kept here: a project's creator is always its Owner
 * (public.project_access_role), and only Owners delete projects.
 */
export async function deleteUserProjectsData(
    db: Db,
    userId: string,
    orgId: string | null,
): Promise<BulkDeleteResult> {
    try {
        const deleted = await deleteUserProjects(db, userId, orgId);
        await deleteExportArtifacts(db, userId, orgId, EXPORTS_DELETED_WITH.projects);
        return { ok: true, deleted, kept: 0 };
    } catch (err) {
        return {
            ok: false,
            error: deletionFailure("db.query_failed", "project deletion failed", err),
        };
    }
}

export async function deleteUserTabularReviews(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: string | null,
): Promise<BulkDeleteResult> {
    try {
        const outcome = await deleteAllUserTabularReviews(db, userId, orgId, userEmail);
        await deleteExportArtifacts(db, userId, orgId, EXPORTS_DELETED_WITH["tabular-reviews"]);
        return { ok: true, ...outcome };
    } catch (err) {
        return {
            ok: false,
            error: deletionFailure("db.query_failed", "tabular review deletion failed", err),
        };
    }
}

/** The library files, templates and folders a user keeps in one workspace. */
export async function deleteUserLibrary(
    db: Db,
    userId: string,
    orgId: string | null,
): Promise<BulkDeleteResult> {
    try {
        const outcome = await deleteAllUserLibrary(db, userId, orgId);
        await deleteExportArtifacts(db, userId, orgId, EXPORTS_DELETED_WITH.library);
        return { ok: true, ...outcome };
    } catch (err) {
        return {
            ok: false,
            error: deletionFailure("db.query_failed", "library deletion failed", err),
        };
    }
}

/** The skills a user created in one workspace and still owns, with their assets. */
export async function deleteUserSkills(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: string | null,
): Promise<BulkDeleteResult> {
    try {
        const outcome = await deleteAllUserSkills(db, userId, orgId, userEmail);
        await deleteExportArtifacts(db, userId, orgId, EXPORTS_DELETED_WITH.skills);
        return { ok: true, ...outcome };
    } catch (err) {
        return {
            ok: false,
            error: deletionFailure("db.query_failed", "skill deletion failed", err),
        };
    }
}

/** A user's playbooks, reviews and imports in one workspace. */
export async function deleteUserPlaybooks(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: string | null,
): Promise<BulkDeleteResult> {
    try {
        const outcome = await deleteAllUserPlaybooks(db, userId, orgId, userEmail);
        await deleteExportArtifacts(db, userId, orgId, EXPORTS_DELETED_WITH.playbooks);
        return { ok: true, ...outcome };
    } catch (err) {
        return {
            ok: false,
            error: deletionFailure("db.query_failed", "playbook deletion failed", err),
        };
    }
}

/**
 * Wipe the user's own memory for one workspace (`orgId` null is Personal)
 * and, in Personal, the memories of private projects they created.
 * Organization and merely shared projects are intentionally outside this
 * destructive action.
 */
export async function deletePrivateMemories(
    db: Db,
    userId: string,
    orgId: string | null,
): Promise<{ ok: true } | { ok: false; error: unknown }> {
    try {
        await deleteUserPrivateMemories(db, userId, orgId);
        await deleteExportArtifacts(db, userId, orgId, EXPORTS_DELETED_WITH.memory);
        return { ok: true };
    } catch (err) {
        return {
            ok: false,
            error: deletionFailure("db.query_failed", "private memory deletion failed", err),
        };
    }
}

/** What "Delete all data" did, kind by kind. Memory keeps nothing. */
export type WorkspaceDataOutcome = {
    projects: BulkDeleteOutcome;
    chats: BulkDeleteOutcome;
    tabular_reviews: BulkDeleteOutcome;
    library: BulkDeleteOutcome;
    playbooks: BulkDeleteOutcome;
    skills: BulkDeleteOutcome;
    /** The person's export files of the workspace; one still building is canceled. */
    exports: BulkDeleteOutcome;
};

/**
 * Everything a user keeps in one workspace (`orgId` null is Personal), as
 * each "Delete all" above would delete it, in one request: their projects
 * (whose chats, reviews and documents go with them), then their other
 * chats and reviews, their library, playbooks, skills and memory, and the
 * export files that copy any of it. The account itself, its settings and
 * its memberships stay.
 *
 * Each step deletes only what the person could delete one at a time and
 * counts what it kept, so the answer says, kind by kind, what stayed.
 * Every step deletes by filter, so a retry after a failure part-way
 * finishes the job rather than starting over.
 */
export async function deleteUserWorkspaceData(
    db: Db,
    userId: string,
    userEmail: string | null | undefined,
    orgId: string | null,
): Promise<({ ok: true } & WorkspaceDataOutcome) | { ok: false; error: unknown }> {
    try {
        const projects = await deleteUserProjects(db, userId, orgId);
        const chats = await deleteAllUserChats(db, userId, orgId, userEmail);
        const reviews = await deleteAllUserTabularReviews(db, userId, orgId, userEmail);
        const library = await deleteAllUserLibrary(db, userId, orgId);
        const playbooks = await deleteAllUserPlaybooks(db, userId, orgId, userEmail);
        const skills = await deleteAllUserSkills(db, userId, orgId, userEmail);
        await deleteUserPrivateMemories(db, userId, orgId);
        // Last, so an export that finished while the rest was deleted goes too.
        const exports = await deleteExportArtifacts(db, userId, orgId, EXPORTS_DELETED_WITH.data);
        return {
            ok: true,
            exports,
            projects: { deleted: projects, kept: 0 },
            chats,
            tabular_reviews: reviews,
            library,
            playbooks,
            skills,
        };
    } catch (err) {
        return {
            ok: false,
            error: deletionFailure("db.query_failed", "workspace data deletion failed", err),
        };
    }
}
