// Direct, role-aware grants for assistant chats and tabular reviews.
//
// Both resources use the same access ladder as projects. Their creator has
// implicit Owner standing; these rows represent only additional recipients.

import type { Db } from "./supabase";
import { isProjectRole, type ProjectRole } from "./permissions";
import { findProfileUserByEmail } from "./userLookup";
import { requestsActAsUser } from "./requestAccessMode";

const normalizeEmail = (email: string | null | undefined) => {
    const normalized = (email ?? "").trim().toLowerCase();
    return normalized || null;
};

export type ContentGrantKind = "chat" | "tabular_review";

/*
 * Grant rows are permissions, so a signed-in user (DB_ACCESS_MODE=user) never
 * writes them directly: each kind names the database functions that change
 * them after checking the caller manages the resource and validating the
 * recipient exactly as upsertContentGrant does. With the secret key the rows
 * are written directly, as before.
 *
 * Chat grants stay readable to the chat's members, so they are read from the
 * table in both modes. Tabular review grants are closed to users entirely:
 * in user mode they are read through their functions as well, which need the
 * acting user's id (`actorId`).
 */
type RpcCall = { fn: string; args: Record<string, unknown> };

type GrantFunctions = {
    set(p: { resourceId: string; email: string; role: ProjectRole; actorId: string }): RpcCall;
    remove(p: { resourceId: string; email: string; actorId: string }): RpcCall;
    /** Null where the user may read the grants table itself. */
    read: {
        list(resourceId: string, actorId: string): RpcCall;
        has(resourceId: string, actorId: string): RpcCall;
        role(resourceId: string, actorId: string, email: string): RpcCall;
    } | null;
    /** Null where the user deletes their own grants from the table. */
    removeForEmail: ((email: string) => RpcCall) | null;
};

const GRANT_CONFIG: Record<
    ContentGrantKind,
    {
        table: string;
        resourceColumn: string;
        label: string;
        functions: GrantFunctions;
    }
> = {
    chat: {
        table: "chat_access_grants",
        resourceColumn: "chat_id",
        label: "chat",
        functions: {
            set: (p) => ({
                fn: "set_chat_access_grant",
                args: { p_resource_id: p.resourceId, p_email: p.email, p_role: p.role, p_actor_id: p.actorId },
            }),
            remove: (p) => ({
                fn: "remove_chat_access_grant",
                args: { p_resource_id: p.resourceId, p_email: p.email, p_actor_id: p.actorId },
            }),
            read: null,
            removeForEmail: null,
        },
    },
    tabular_review: {
        table: "tabular_review_access_grants",
        resourceColumn: "tabular_review_id",
        label: "tabular review",
        // The functions take the acting user's address too; a signed-in
        // caller's is read from the session instead, so none is sent.
        functions: {
            set: (p) => ({
                fn: "upsert_tabular_review_grant",
                args: { p_user_id: p.actorId, p_user_email: null, p_review_id: p.resourceId, p_email: p.email, p_role: p.role },
            }),
            remove: (p) => ({
                fn: "delete_tabular_review_grant",
                args: { p_user_id: p.actorId, p_user_email: null, p_review_id: p.resourceId, p_email: p.email },
            }),
            read: {
                list: (resourceId, actorId) => ({
                    fn: "list_tabular_review_grants",
                    args: { p_user_id: actorId, p_user_email: null, p_review_id: resourceId },
                }),
                has: (resourceId, actorId) => ({
                    fn: "tabular_review_has_grants",
                    args: { p_user_id: actorId, p_user_email: null, p_review_id: resourceId },
                }),
                role: (resourceId, actorId, email) => ({
                    fn: "get_tabular_review_grant_role",
                    args: { p_user_id: actorId, p_user_email: email, p_review_id: resourceId },
                }),
            },
            removeForEmail: (email) => ({
                fn: "remove_tabular_review_grants_for_email",
                args: { p_email: email },
            }),
        },
    },
};

/** This kind's grant functions, in user mode only. */
function grantFunctions(kind: ContentGrantKind): GrantFunctions | null {
    return requestsActAsUser() ? GRANT_CONFIG[kind].functions : null;
}

/** This kind's read functions, in user mode only, where its table is closed. */
function grantReadFunctions(kind: ContentGrantKind): GrantFunctions["read"] {
    return grantFunctions(kind)?.read ?? null;
}

function missingActor(kind: ContentGrantKind): Error {
    return new Error(`Reading ${GRANT_CONFIG[kind].label} grants needs the acting user`);
}

export type ContentAccessGrant = {
    id: string;
    email: string;
    role: ProjectRole;
    created_by: string | null;
    created_at: string;
    updated_at: string;
    chat_id?: string;
    tabular_review_id?: string;
};

export type ContentGrantListResult =
  | { ok: true; grants: ContentAccessGrant[] }
  | { ok: false; detail: string };

/**
 * Whether a standalone resource has any collaborator. Creator provenance is
 * deliberately irrelevant: once a grant exists, every persisted response has
 * a shared audience even while the creator is the active actor.
 */
export async function hasDirectContentGrants(
  db: Db,
  kind: ContentGrantKind,
  resourceId: string,
  /** The acting user; required in user mode for a kind whose grants are closed. */
  actorId?: string,
): Promise<boolean> {
  const config = GRANT_CONFIG[kind];
  const read = grantReadFunctions(kind);
  if (read) {
    if (!actorId) throw missingActor(kind);
    const call = read.has(resourceId, actorId);
    const { data, error } = await db.rpc(call.fn, call.args);
    if (error) throw new Error(`Failed to resolve ${config.label} audience`);
    return data === true;
  }
  const { data, error } = await db
    .from(config.table)
    .select("id")
    .eq(config.resourceColumn, resourceId)
    .limit(1);
  if (error) {
    throw new Error(`Failed to resolve ${config.label} audience`);
  }
  return (data ?? []).length > 0;
}

export async function listContentGrants(
  db: Db,
  kind: ContentGrantKind,
    resourceId: string,
    /** The acting user; required in user mode for a kind whose grants are closed. */
    actorId?: string,
): Promise<ContentGrantListResult> {
    const config = GRANT_CONFIG[kind];
    const read = grantReadFunctions(kind);
    if (read) {
        if (!actorId) return { ok: false, detail: missingActor(kind).message };
        const call = read.list(resourceId, actorId);
        const { data, error } = await db.rpc(call.fn, call.args);
        if (error)
            return {
                ok: false,
                detail: error.message ?? `Failed to load ${config.label} grants`,
            };
        return { ok: true, grants: (data ?? []) as ContentAccessGrant[] };
    }
    const { data, error } = await db
        .from(config.table)
        .select("*")
        .eq(config.resourceColumn, resourceId)
        .order("created_at", { ascending: true });
    if (error)
        return {
            ok: false,
            detail: error.message ?? `Failed to load ${config.label} grants`,
        };
    return { ok: true, grants: (data ?? []) as ContentAccessGrant[] };
}

export async function getContentGrantRole(
    db: Db,
    kind: ContentGrantKind,
    resourceId: string,
    userEmail: string | null | undefined,
    /** The acting user; required in user mode for a kind whose grants are closed. */
    actorId?: string,
): Promise<ProjectRole | null> {
    const email = normalizeEmail(userEmail);
    if (!email) return null;
    const config = GRANT_CONFIG[kind];
    const read = grantReadFunctions(kind);
    if (read) {
        if (!actorId) throw missingActor(kind);
        const call = read.role(resourceId, actorId, email);
        const { data, error } = await db.rpc(call.fn, call.args);
        if (error) throw new Error(`Failed to resolve ${config.label} access`);
        return isProjectRole(data) ? data : null;
    }
    const { data } = await db
        .from(config.table)
        .select("role")
        .eq(config.resourceColumn, resourceId)
        .eq("email", email)
        .maybeSingle();
    return isProjectRole((data as { role?: unknown } | null)?.role)
        ? (data as { role: ProjectRole }).role
        : null;
}

export type ContentGrantWriteResult =
    | { ok: true; grant: ContentAccessGrant }
    | { ok: false; kind: "validation"; detail: string }
    | { ok: false; kind: "db_error"; detail: string };

export async function upsertContentGrant(
    db: Db,
    params: {
        kind: ContentGrantKind;
        resourceId: string;
        email: unknown;
        role: unknown;
        createdBy: string;
        creatorEmail?: string | null;
        /**
         * The team organization the resource belongs to, when it belongs to
         * one. Its content is never shared outside it, so the recipient must
         * be one of its members.
         */
        orgId?: string | null;
    },
): Promise<ContentGrantWriteResult> {
    const email =
        typeof params.email === "string" ? normalizeEmail(params.email) : null;
    if (!email || !email.includes("@"))
        return {
            ok: false,
            kind: "validation",
            detail: "A valid email address is required",
        };
    if (!isProjectRole(params.role))
        return {
            ok: false,
            kind: "validation",
            detail: "role must be owner, editor or viewer",
        };
    const creatorEmail = normalizeEmail(params.creatorEmail);
    const config = GRANT_CONFIG[params.kind];
    const functions = grantFunctions(params.kind);
    if (functions) {
        // The function checks the caller, the creator, the recipient and the
        // organization itself.
        const call = functions.set({
            resourceId: params.resourceId,
            email,
            role: params.role,
            actorId: params.createdBy,
        });
        const { data, error } = await db.rpc(call.fn, call.args);
        if (error)
            return error.code === "22023"
                ? { ok: false, kind: "validation", detail: error.message }
                : {
                      ok: false,
                      kind: "db_error",
                      detail: error.message ?? `Failed to save ${config.label} grant`,
                  };
        const grant = (Array.isArray(data) ? data[0] : data) as ContentAccessGrant | null;
        if (!grant)
            return { ok: false, kind: "db_error", detail: `Failed to save ${config.label} grant` };
        return { ok: true, grant };
    }
    if (creatorEmail && creatorEmail === email)
        return {
            ok: false,
            kind: "validation",
            detail: `The ${config.label} creator already has owner access`,
        };

    try {
        const recipient = await findProfileUserByEmail(db, email);
        if (!recipient)
            return {
                ok: false,
                kind: "validation",
                detail: `${email} does not belong to a Mike user.`,
            };
        if (params.orgId) {
            const { data: membership, error: membershipError } = await db
                .from("org_members")
                .select("role")
                .eq("org_id", params.orgId)
                .eq("user_id", recipient.id)
                .maybeSingle();
            if (membershipError) throw membershipError;
            if (!membership)
                return {
                    ok: false,
                    kind: "validation",
                    detail: `${email} is not a member of this organization.`,
                };
        }
    } catch (error) {
        return {
            ok: false,
            kind: "db_error",
            detail:
                error && typeof error === "object" && "message" in error
                    ? String(error.message)
                    : `Failed to verify ${config.label} grant recipient`,
        };
    }

    const { data, error } = await db
        .from(config.table)
        .upsert(
            {
                [config.resourceColumn]: params.resourceId,
                email,
                role: params.role,
                created_by: params.createdBy,
                updated_at: new Date().toISOString(),
            },
            { onConflict: `${config.resourceColumn},email` },
        )
        .select("*")
        .single();
    if (error || !data)
        return {
            ok: false,
            kind: "db_error",
            detail: error?.message ?? `Failed to save ${config.label} grant`,
        };
    return { ok: true, grant: data as ContentAccessGrant };
}

export async function deleteContentGrant(
    db: Db,
    params: {
        kind: ContentGrantKind;
        resourceId: string;
        email: string;
        /** The user revoking; required where grants are written by function. */
        actorId?: string;
    },
): Promise<{ ok: true; removed: boolean } | { ok: false; detail: string }> {
    const email = normalizeEmail(params.email);
    if (!email) return { ok: true, removed: false };
    const config = GRANT_CONFIG[params.kind];
    const functions = grantFunctions(params.kind);
    if (functions) {
        if (!params.actorId)
            return { ok: false, detail: `Removing a ${config.label} grant needs the acting user` };
        const call = functions.remove({
            resourceId: params.resourceId,
            email,
            actorId: params.actorId,
        });
        const { data, error } = await db.rpc(call.fn, call.args);
        if (error) return { ok: false, detail: error.message };
        return { ok: true, removed: data === true };
    }
    const { data, error } = await db
        .from(config.table)
        .delete()
        .eq(config.resourceColumn, params.resourceId)
        .eq("email", email)
        .select("id");
    if (error) return { ok: false, detail: error.message };
    return { ok: true, removed: ((data ?? []) as unknown[]).length > 0 };
}

export async function removeContentGrantsForEmail(
    db: Db,
    email: string | null | undefined,
): Promise<void> {
    const normalized = normalizeEmail(email);
    if (!normalized) return;
    const results = await Promise.all(
        (Object.keys(GRANT_CONFIG) as ContentGrantKind[]).map(async (kind) => {
            const config = GRANT_CONFIG[kind];
            const removeForEmail = grantFunctions(kind)?.removeForEmail;
            if (removeForEmail) {
                const call = removeForEmail(normalized);
                return db.rpc(call.fn, call.args);
            }
            return db.from(config.table).delete().eq("email", normalized);
        }),
    );
    const failed = results.find((result) => result.error)?.error;
    if (failed)
        throw new Error(
            `Failed to revoke content access grants: ${failed.message ?? "unknown error"}`,
        );
}
