import { deleteUserPrivateMemories } from "../../lib/memory/bulk";
import {
    deleteAllUserChats,
    deleteAllUserLibrary,
    deleteAllUserPlaybooks,
    deleteAllUserSkills,
    deleteAllUserTabularReviews,
    deleteUserProjects,
} from "./dataCleanup";
import type { Db } from "../../lib/supabase";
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

export async function deleteUserChats(
    db: Db,
    userId: string,
    orgId: string | null,
): Promise<{ ok: true } | { ok: false; error: unknown }> {
    try {
        await deleteAllUserChats(db, userId, orgId);
        return { ok: true };
    } catch (err) {
        return {
            ok: false,
            error: deletionFailure("db.query_failed", "chat deletion failed", err),
        };
    }
}

export async function deleteUserProjectsData(
    db: Db,
    userId: string,
    orgId: string | null,
): Promise<{ ok: true } | { ok: false; error: unknown }> {
    try {
        await deleteUserProjects(db, userId, orgId);
        return { ok: true };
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
    orgId: string | null,
): Promise<{ ok: true } | { ok: false; error: unknown }> {
    try {
        await deleteAllUserTabularReviews(db, userId, orgId);
        return { ok: true };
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
): Promise<{ ok: true } | { ok: false; error: unknown }> {
    try {
        await deleteAllUserLibrary(db, userId, orgId);
        return { ok: true };
    } catch (err) {
        return {
            ok: false,
            error: deletionFailure("db.query_failed", "library deletion failed", err),
        };
    }
}

/** The skills a user created in one workspace, with their assets. */
export async function deleteUserSkills(
    db: Db,
    userId: string,
    orgId: string | null,
): Promise<{ ok: true } | { ok: false; error: unknown }> {
    try {
        await deleteAllUserSkills(db, userId, orgId);
        return { ok: true };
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
    orgId: string | null,
): Promise<{ ok: true } | { ok: false; error: unknown }> {
    try {
        await deleteAllUserPlaybooks(db, userId, orgId);
        return { ok: true };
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
        return { ok: true };
    } catch (err) {
        return {
            ok: false,
            error: deletionFailure("db.query_failed", "private memory deletion failed", err),
        };
    }
}

/**
 * Everything a user keeps in one workspace (`orgId` null is Personal), as
 * each "Delete all" above would delete it, in one request: their projects
 * (whose chats, reviews and documents go with them), then their other
 * chats and reviews, their library, playbooks, skills and memory. The
 * account itself, its settings and its memberships stay.
 *
 * Every step deletes by filter, so a retry after a failure part-way
 * finishes the job rather than starting over.
 */
export async function deleteUserWorkspaceData(
    db: Db,
    userId: string,
    orgId: string | null,
): Promise<{ ok: true } | { ok: false; error: unknown }> {
    try {
        await deleteUserProjects(db, userId, orgId);
        await deleteAllUserChats(db, userId, orgId);
        await deleteAllUserTabularReviews(db, userId, orgId);
        await deleteAllUserLibrary(db, userId, orgId);
        await deleteAllUserPlaybooks(db, userId, orgId);
        await deleteAllUserSkills(db, userId, orgId);
        await deleteUserPrivateMemories(db, userId, orgId);
        return { ok: true };
    } catch (err) {
        return {
            ok: false,
            error: deletionFailure("db.query_failed", "workspace data deletion failed", err),
        };
    }
}
