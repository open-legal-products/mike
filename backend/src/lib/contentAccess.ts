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
 * SEAM: `writeFunctions` is null for a kind whose functions do not exist yet
 * (tabular reviews: owned by the tabular change). To plug one in, create
 *   set_<kind>_access_grant(p_resource_id uuid, p_email text, p_role text,
 *                           p_actor_id uuid) returns the grant row
 *   remove_<kind>_access_grant(p_resource_id uuid, p_email text,
 *                              p_actor_id uuid) returns boolean
 * raising 22023 with the API's message for a validation failure, and name
 * them here. Nothing else in this file changes.
 */
type GrantWriteFunctions = { set: string; remove: string } | null;

const GRANT_CONFIG: Record<
    ContentGrantKind,
    {
        table: string;
        resourceColumn: string;
        label: string;
        writeFunctions: GrantWriteFunctions;
    }
> = {
    chat: {
        table: "chat_access_grants",
        resourceColumn: "chat_id",
        label: "chat",
        writeFunctions: {
            set: "set_chat_access_grant",
            remove: "remove_chat_access_grant",
        },
    },
    tabular_review: {
        table: "tabular_review_access_grants",
        resourceColumn: "tabular_review_id",
        label: "tabular review",
        writeFunctions: null,
    },
};

/** The functions to write this kind's grants with, in user mode only. */
function grantWriteFunctions(kind: ContentGrantKind): GrantWriteFunctions {
    return requestsActAsUser() ? GRANT_CONFIG[kind].writeFunctions : null;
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
): Promise<boolean> {
  const config = GRANT_CONFIG[kind];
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
): Promise<ContentGrantListResult> {
    const config = GRANT_CONFIG[kind];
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
): Promise<ProjectRole | null> {
    const email = normalizeEmail(userEmail);
    if (!email) return null;
    const config = GRANT_CONFIG[kind];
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
    const functions = grantWriteFunctions(params.kind);
    if (functions) {
        // The function checks the caller, the creator, the recipient and the
        // organization itself.
        const { data, error } = await db.rpc(functions.set, {
            p_resource_id: params.resourceId,
            p_email: email,
            p_role: params.role,
            p_actor_id: params.createdBy,
        });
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
    const functions = grantWriteFunctions(params.kind);
    if (functions) {
        if (!params.actorId)
            return { ok: false, detail: `Removing a ${config.label} grant needs the acting user` };
        const { data, error } = await db.rpc(functions.remove, {
            p_resource_id: params.resourceId,
            p_email: email,
            p_actor_id: params.actorId,
        });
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
        Object.values(GRANT_CONFIG).map((config) =>
            db.from(config.table).delete().eq("email", normalized),
        ),
    );
    const failed = results.find((result) => result.error)?.error;
    if (failed)
        throw new Error(
            `Failed to revoke content access grants: ${failed.message ?? "unknown error"}`,
        );
}
