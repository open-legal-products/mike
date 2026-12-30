// Business logic + data-access for the organizations / RBAC module.
//
// These functions are the service layer behind modules/orgs/orgs.routes.ts. They take an
// explicit Supabase client (`db`) plus request-derived primitives, enforce the
// owner/admin/member role model, and RETURN typed discriminated results the
// thin route handlers map onto HTTP status codes. They never touch req/res.
//
// Role model (see also backend/src/lib/access.ts):
//   owner  — accountable for the organization: everything an admin can do,
//            plus deleting it and appointing or removing admins and owners.
//   admin  — runs the organization day to day: settings, invitations, and
//            removing members.
//   member — reads the organization and its roster. No org mutations.
// Organization content is private by default. Ordinary access follows
// creation, sharing, public visibility and ownerless recovery. Owners and
// permitted admins can also explicitly open audited read-only private access.
//
// Nobody acts on a peer or a superior, owners excepted (canManageOrgRole): an
// admin cannot appoint a second admin, promote themselves or remove an owner.
//
// Several people may be owners. An earlier owner tier that only one person
// could hold made every org a single point of failure; the database instead
// guarantees an org always retains at least one owner
// (org_members_protect_last_owner), and owners are peers.
//
// Membership is never granted directly. An admin creates an INVITATION; the
// org_members row appears only when the invited account accepts it. Adding
// someone to a firm workspace exposes confidential content, so it takes the
// recipient's consent, not just the inviter's intent.

import type { OrgMemberHandover } from "@mike/contracts";
import { listOrgPrivateContentAccess } from "./orgPrivateContent";
import type { Db } from "./supabase";
import { selectAllByKey, selectInBatches } from "./batchedQuery";
import { INTERNAL_ERROR_MESSAGE } from "./httpError";
import { safeError } from "./safeError";
import { recordAudit } from "./audit";
import {
    canManageOrgRole,
    getOrgRole,
    isOrgAdmin,
    isOrgOwner,
    isOrgRole,
    loadOwnerlessOrgItemIds,
    normalizeEmail,
    resolveOrgContentRole,
    type OrgRole,
} from "./access";
import { isOrgAccessOverrideRole } from "./orgAccessOverrides";
import { isPersonalOrgRow } from "./personalOrgs";
import { log } from "./log";
import { loadProfilesByIds } from "./userLookup";
import { dbFailureDetail, dbRefusalIs, dbRefusalKind, rethrowSessionOver } from "./dbRefusal";

type DbError = { code?: string; message: string } | null;

/** How long a pending invitation stays acceptable (create_org_invitation). */
export const INVITATION_TTL_DAYS = 14;

/**
 * Every table that carries its own `org_id` — the complete inventory of what
 * an organization can directly own.
 *
 * ONE list, because two different call sites ask the same question and used
 * to disagree about the answer: `deleteOrg` below (may this org be deleted?)
 * and account deletion (`listOrgsBlockingAccountDeletion` in
 * application/accounts/dataCleanup.ts). The account-deletion probe omitted
 * `chats`, so an org whose only remaining content was a chat looked empty and
 * was deleted — while `deleteOrg` refused the very same delete over the API.
 *
 * Every one of these foreign keys is ON DELETE RESTRICT, so an incomplete
 * probe does not silently detach content: the database refuses the delete and
 * the caller gets a raw constraint error instead of an intentional 409. The
 * probe exists to answer first.
 */
export const ORG_CONTENT_TABLES = [
    "projects",
    "documents",
    "chats",
    "tabular_reviews",
    "skills",
] as const;

export type InvitationStatus =
    | "pending"
    | "accepted"
    | "declined"
    | "cancelled"
    | "expired";

/**
 * The org_members_protect_last_owner trigger closes the read-then-act race on
 * last-owner protection at the DB level; when it fires, translate its 23514
 * into the same `last_owner` result the sequential in-process check produces.
 */
function isLastOwnerViolation(error: DbError): boolean {
    return dbRefusalIs(error, "conflict", "lastOwner");
}

/** The first row of a set-returning function's result. */
function firstRow<T>(data: unknown): T | null {
    if (Array.isArray(data)) return (data[0] as T | undefined) ?? null;
    return (data as T | null) ?? null;
}

/**
 * The outcome row of an invitation function (create_org_invitation,
 * change_org_invitation): what happened, and the invitation as it now is.
 */
type InvitationOutcome = {
    outcome: string;
    invitation: (InvitationRow & { invited_by_email?: string | null }) | null;
};

/** An invitation as the admin endpoints return it, without the inviter's address. */
function invitationRow(
    row: InvitationRow & { invited_by_email?: string | null },
): InvitationRow {
    const { invited_by_email: _inviter, ...invitation } = row;
    return invitation;
}

export type OrgResult<T> =
    | ({ ok: true } & T)
    | { ok: false; kind: "validation"; detail: string }
    | { ok: false; kind: "forbidden" }
    // An admin asked for something only an owner may do. Separate from
    // `forbidden` so the refusal can name the role that would be allowed.
    | { ok: false; kind: "owner_required" }
    | { ok: false; kind: "not_found" }
    | { ok: false; kind: "conflict"; detail: string }
    | { ok: false; kind: "last_owner" }
    // The member alone owns projects or skills, and nobody was named to
    // take them over. The counts let the client say what is waiting.
    | {
          ok: false;
          kind: "handover_required";
          projects: number;
          skills: number;
      }
    | { ok: false; kind: "expired" }
    | { ok: false; kind: "db_error"; detail: string };

// ---------------------------------------------------------------------------
// Org CRUD
// ---------------------------------------------------------------------------

export async function listMyOrgs(
    db: Db,
    userId: string,
): Promise<OrgResult<{ orgs: unknown[] }>> {
    const { data: memberships, error } = await db
        .from("org_members")
        .select("org_id, role")
        .eq("user_id", userId);
    if (error) return { ok: false, kind: "db_error", detail: dbFailureDetail(error) };

    const rows = (memberships ?? []) as { org_id: string; role: OrgRole }[];
    const roleByOrg = new Map<string, OrgRole>();
    for (const r of rows) roleByOrg.set(r.org_id, r.role);
    const orgIds = [...roleByOrg.keys()];
    if (orgIds.length === 0) return { ok: true, orgs: [] };

    const { data: allOrgs, error: orgsError } = await db
        .from("organizations")
        .select("*")
        .in("id", orgIds)
        .is("deleted_at", null);
    if (orgsError)
        return { ok: false, kind: "db_error", detail: dbFailureDetail(orgsError) };
    // A person's own organization is not one of "their organizations".
    const orgs = ((allOrgs ?? []) as { id: string }[]).filter(
        (org) => !isPersonalOrgRow(org),
    );

    // Roster sizes let the UI render "N members" without a second round-trip
    // per org.
    const { data: allMembers } = await db
        .from("org_members")
        .select("org_id")
        .in("org_id", orgIds);
    const memberCounts = new Map<string, number>();
    for (const row of (allMembers ?? []) as { org_id?: string | null }[]) {
        if (!row.org_id) continue;
        memberCounts.set(row.org_id, (memberCounts.get(row.org_id) ?? 0) + 1);
    }

    const enriched = orgs.map((o) => ({
        ...o,
        role: roleByOrg.get(o.id) ?? null,
        member_count: memberCounts.get(o.id) ?? 0,
    }));
    return { ok: true, orgs: enriched };
}

export async function createOrg(
    db: Db,
    params: { userId: string; name: unknown; userEmail?: string | null },
): Promise<OrgResult<{ org: Record<string, unknown> }>> {
    const name = typeof params.name === "string" ? params.name.trim() : "";
    if (!name)
        return { ok: false, kind: "validation", detail: "name is required" };

    // The organization and its creator's ownership are written together
    // (create_organization), so there is never an org without an owner. This
    // is the ONLY path that adds a member without an accepted invitation.
    const { data, error } = await db.rpc("create_organization", {
        p_name: name,
        p_actor_id: params.userId,
    });
    const org = firstRow<Record<string, unknown> & { id: string }>(data);
    if (error || !org)
        return {
            ok: false,
            kind: "db_error",
            detail: dbFailureDetail(error, "Failed to create organization"),
        };

    await recordAudit(db, {
        userId: params.userId, userEmail: params.userEmail,
        orgId: String(org.id), action: "org.created", title: name, surface: "organization",
    });
    return { ok: true, org: { ...org, role: "owner", member_count: 1 } };
}

export async function getOrg(
    db: Db,
    params: { userId: string; orgId: string },
): Promise<OrgResult<{ org: Record<string, unknown> }>> {
    const role = await getOrgRole(params.userId, params.orgId, db);
    if (!role) return { ok: false, kind: "not_found" };

    const { data: org, error } = await db
        .from("organizations")
        .select("*")
        .eq("id", params.orgId)
        .maybeSingle();
    if (error || !org) return { ok: false, kind: "not_found" };
    const { data: membership, error: permissionError } = await db
        .from("org_members")
        .select("can_access_private_content")
        .eq("org_id", params.orgId)
        .eq("user_id", params.userId)
        .maybeSingle();
    if (permissionError) return { ok: false, kind: "db_error", detail: dbFailureDetail(permissionError) };
    return {
        ok: true,
        org: {
            ...org, role,
            can_access_private_content: role === "owner" ||
                (role === "admin" && membership?.can_access_private_content === true),
        },
    };
}

export async function updateOrg(
    db: Db,
    params: { userId: string; userEmail?: string | null; orgId: string; name: unknown },
): Promise<OrgResult<{ org: Record<string, unknown> }>> {
    const role = await getOrgRole(params.userId, params.orgId, db);
    if (!role) return { ok: false, kind: "not_found" };
    if (!isOrgAdmin(role)) return { ok: false, kind: "forbidden" };

    const name = typeof params.name === "string" ? params.name.trim() : "";
    if (!name)
        return { ok: false, kind: "validation", detail: "name is required" };

    const { data: previous } = await db
        .from("organizations")
        .select("name")
        .eq("id", params.orgId)
        .maybeSingle();
    const previousName = (previous as { name?: string } | null)?.name ?? null;
    const { data: org, error } = await db
        .from("organizations")
        .update({ name, updated_at: new Date().toISOString() })
        .eq("id", params.orgId)
        .select("*")
        .single();
    if (error || !org)
        return {
            ok: false,
            kind: "db_error",
            detail: dbFailureDetail(error, "Failed to update organization"),
        };
    if (previousName !== name)
        await recordAudit(db, {
            userId: params.userId, userEmail: params.userEmail,
            orgId: params.orgId, action: "org.renamed", title: name, surface: "organization",
            detail: { previous_name: previousName, name },
        });
    return getOrg(db, params);
}

/** Owner-only soft deletion. Content stays recoverable for 30 days. */
export async function deleteOrg(
    db: Db,
    params: { userId: string; userEmail?: string | null; orgId: string },
): Promise<OrgResult<Record<never, never>>> {
    const role = await getOrgRole(params.userId, params.orgId, db);
    if (!role) return { ok: false, kind: "not_found" };
    if (!isOrgAdmin(role)) return { ok: false, kind: "forbidden" };
    if (!isOrgOwner(role)) return { ok: false, kind: "owner_required" };
    const { error } = await db.rpc("soft_delete_organization", { p_org_id: params.orgId, p_actor_id: params.userId });
    if (dbRefusalKind(error) === "not_found" || dbRefusalKind(error) === "invalid_id") return { ok: false, kind: "not_found" };
    if (dbRefusalKind(error) === "forbidden") return { ok: false, kind: "owner_required" };
    if (error) return { ok: false, kind: "db_error", detail: dbFailureDetail(error) };
    return { ok: true };
}

/**
 * The organization's projects and skills, as the CALLER may see them.
 *
 * Membership is what makes this list reachable, but it is not what decides
 * its contents. Inside an organization a project or skill is private until
 * it is shared or made public, so most of what the organization holds is not
 * a given member's to see — and the columns here (a project's name and its
 * cm_number, a skill's title) are exactly the detail privacy withholds.
 * Listing a row whose link then 404s leaks the thing it was meant to hide.
 *
 * The verdict per row is resolveOrgContentRole, the same one the single-item
 * checks and the SQL role functions reach. An organization owner is listed
 * what is public and what has no Owner left — not a member's private work.
 */
export async function listOrgResources(
    db: Db,
    params: { userId: string; orgId: string },
): Promise<
    OrgResult<{
        projects: unknown[];
        skills: unknown[];
    }>
> {
    const role = await getOrgRole(params.userId, params.orgId, db);
    if (!role) return { ok: false, kind: "not_found" };

    // One batched read per override table, not one per resource: this is a
    // filter over a page of rows, and it must not become an N+1. Every
    // override the caller holds is read, not only the denials: a grant is
    // what admits a member to a private item.
    //
    // Every read is paged: PostgREST cuts an unpaged response at max_rows,
    // so an organization past 1000 projects or skills silently lost the
    // rest (or, for the override tables, the grants that admit a member).
    type Row = { id?: unknown; user_id?: unknown; visibility?: unknown; created_at?: unknown };
    const pageBy = <T extends Record<string, unknown>>(label: string, key: string, build: () => unknown) =>
        selectAllByKey<T>(label, build, key);
    let projectRows: Row[];
    let skillRows: Row[];
    let projectOverrideRows: Record<string, unknown>[];
    let skillOverrideRows: Record<string, unknown>[];
    try {
        [projectRows, skillRows, projectOverrideRows, skillOverrideRows] =
            await Promise.all([
                pageBy<Row & Record<string, unknown>>("org projects", "id", () =>
                      db
                        .from("projects")
                        .select("id, user_id, org_id, visibility, name, cm_number, practice, created_at, updated_at")
                        .eq("org_id", params.orgId)
                        .is("archived_at", null),
                ),
                pageBy<Row & Record<string, unknown>>("org skills", "id", () =>
                      db
                        .from("skills")
                        .select(
                            "id, user_id, org_id, visibility, title, type, practice, created_at",
                        )
                        .eq("org_id", params.orgId)
                        .is("archived_at", null),
                ),
                pageBy("project overrides", "project_id", () =>
                      db
                        .from("project_org_access_overrides")
                        .select("project_id, role")
                        .eq("org_id", params.orgId)
                        .eq("user_id", params.userId),
                ),
                pageBy("skill overrides", "skill_id", () =>
                      db
                        .from("skill_org_access_overrides")
                        .select("skill_id, role")
                        .eq("org_id", params.orgId)
                        .eq("user_id", params.userId),
                ),
            ]);
    } catch (error) {
        rethrowSessionOver(error);
        return {
            ok: false,
            kind: "db_error",
            detail: error instanceof Error ? error.message : "Organization resources lookup failed",
        };
    }
    // Newest first, as the unpaged read was ordered.
    const newestFirst = (a: Row, b: Row) =>
        String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")) ||
        String(a.id).localeCompare(String(b.id));
    projectRows.sort(newestFirst);
    skillRows.sort(newestFirst);

    // Fail closed: an unreadable override table is an error above, never an
    // empty map — which would read as "no grants and no denials".
    const overridesBy = (rows: unknown, key: string) =>
        new Map(
            ((rows ?? []) as Record<string, unknown>[])
                .filter((row) => typeof row[key] === "string")
                .map((row) => [row[key] as string, row.role]),
        );
    const projectOverrideById = overridesBy(projectOverrideRows, "project_id");
    const skillOverrideById = overridesBy(
        skillOverrideRows,
        "skill_id",
    );

    const ownerless = await loadOwnerlessOrgItemIds(
        db,
        isOrgOwner(role) ? [params.orgId] : [],
    );

    const privateAccess = await listOrgPrivateContentAccess(
        db, isOrgAdmin(role) ? [params.orgId] : [], params.userId,
    );

    const visible = <
        T extends { id?: unknown; user_id?: unknown; visibility?: unknown },
    >(
        rows: T[],
        overrideById: Map<string, unknown>,
        ownerlessIds: Set<string>,
        privateIds?: Set<string>,
    ) =>
        rows.filter((row) => {
            const override =
                typeof row.id === "string" ? overrideById.get(row.id) : null;
            return (
                resolveOrgContentRole({
                    isCreator: !!row.user_id && row.user_id === params.userId,
                    orgRole: role,
                    override: isOrgAccessOverrideRole(override)
                        ? override
                        : null,
                    visibility: row.visibility,
                    ownerless:
                        typeof row.id === "string" && ownerlessIds.has(row.id),
                }) !== null || (typeof row.id === "string" && privateIds?.has(row.id) === true)
            );
        });

    return {
        ok: true,
        projects: visible(
            projectRows,
            projectOverrideById,
            ownerless.projects,
            privateAccess.get("project"),
        ),
        skills: visible(
            skillRows,
            skillOverrideById,
            ownerless.skills,
            privateAccess.get("skill"),
        ),
    };
}

// ---------------------------------------------------------------------------
// Membership
// ---------------------------------------------------------------------------

/**
 * Decorate membership rows with the profile identity the roster UI needs.
 * user_profiles mirrors auth.users' email precisely so sharing/roster reads
 * never scan the auth schema.
 */
async function attachProfiles(
    db: Db,
    rows: { user_id: string }[],
): Promise<Map<string, { email: string | null; display_name: string | null; profile_photo?: string | null }>> {
    const byUser = new Map<
        string,
        { email: string | null; display_name: string | null; profile_photo?: string | null }
    >();
    type ProfileRow = {
        user_id: string;
        email: string | null;
        display_name: string | null; profile_photo?: string | null;
    };
    let data: ProfileRow[];
    try {
        data = await loadProfilesByIds(
            db,
            rows.map((r) => r.user_id),
            "member profile lookup",
        );
    } catch (error) {
        // Decoration only (some callers run after a committed mutation):
        // degrade to unlabeled rows, as before, but say so.
        log.warn("orgs", "failed to load member profiles", safeError(error));
        return byUser;
    }
    for (const p of data) {
        byUser.set(p.user_id, {
            email: p.email ?? null,
            display_name: p.display_name ?? null,
            profile_photo: p.profile_photo ?? null,
        });
    }
    return byUser;
}

/** Lists organization members and their profile identities after verifying the caller belongs to the organization. */
export async function listMembers(
    db: Db,
    params: { userId: string; orgId: string },
): Promise<OrgResult<{ members: unknown[] }>> {
    const role = await getOrgRole(params.userId, params.orgId, db);
    if (!role) return { ok: false, kind: "not_found" };

    const { data, error } = await db
        .from("org_members")
        .select("id, user_id, role, created_at, can_access_private_content")
        .eq("org_id", params.orgId);
    if (error) return { ok: false, kind: "db_error", detail: dbFailureDetail(error) };

    const rows = (data ?? []) as {
        id: string;
        user_id: string;
        role: OrgRole;
        created_at: string;
    }[];
    const profiles = await attachProfiles(db, rows);
    return {
        ok: true,
        members: rows.map((m) => ({
            ...m,
            email: profiles.get(m.user_id)?.email ?? null,
            display_name: profiles.get(m.user_id)?.display_name ?? null,
            profile_photo: profiles.get(m.user_id)?.profile_photo ?? null,
        })),
    };
}

async function countOwners(db: Db, orgId: string): Promise<number> {
    const { data } = await db
        .from("org_members")
        .select("user_id")
        .eq("org_id", orgId)
        .eq("role", "owner");
    return ((data ?? []) as unknown[]).length;
}

export async function updateMember(
    db: Db,
    params: {
        actorId: string;
        actorEmail?: string | null;
        orgId: string;
        targetUserId: string;
        role: unknown;
    },
): Promise<OrgResult<{ member: Record<string, unknown> }>> {
    const actorRole = await getOrgRole(params.actorId, params.orgId, db);
    if (!actorRole) return { ok: false, kind: "not_found" };
    if (!isOrgAdmin(actorRole)) return { ok: false, kind: "forbidden" };

    if (!isOrgRole(params.role))
        return { ok: false, kind: "validation", detail: "invalid role" };
    const nextRole = params.role;

    const targetRole = await getOrgRole(params.targetUserId, params.orgId, db);
    if (!targetRole) return { ok: false, kind: "not_found" };

    // Both ends of the change are checked: the role the person holds now and
    // the one they would hold after. Checking only the new role would let an
    // admin demote an owner to member; checking only the current one would
    // let an admin promote a member to owner.
    if (
        !canManageOrgRole(actorRole, targetRole) ||
        !canManageOrgRole(actorRole, nextRole)
    )
        return { ok: false, kind: "owner_required" };

    // Last-owner protection: demoting the sole owner would strand the org
    // with nobody able to delete it or appoint an admin.
    if (targetRole === "owner" && nextRole !== "owner") {
        const owners = await countOwners(db, params.orgId);
        if (owners <= 1) return { ok: false, kind: "last_owner" };
    }

    // set_org_member_role checks both ends again under a lock on the
    // organization, and the last-owner trigger still has the final say.
    const { data, error } = await db.rpc("set_org_member_role", {
        p_org_id: params.orgId,
        p_actor_id: params.actorId,
        p_target_user_id: params.targetUserId,
        p_role: nextRole,
    });
    const member = firstRow<Record<string, unknown>>(data);
    if (error || !member) {
        if (isLastOwnerViolation(error))
            return { ok: false, kind: "last_owner" };
        if (dbRefusalKind(error) === "forbidden") return { ok: false, kind: "owner_required" };
        if (dbRefusalKind(error) === "not_found" || (!error && !member))
            return { ok: false, kind: "not_found" };
        return {
            ok: false,
            kind: "db_error",
            detail: dbFailureDetail(error, "Failed to update member"),
        };
    }
    // Role changes move real standing (an org role inherits onto every
    // project the org owns), so they belong in the same audit trail the
    // invitation lifecycle already writes to.
    const profiles = await attachProfiles(db, [
        { user_id: params.targetUserId },
    ]);
    await recordAudit(db, {
        userId: params.actorId,
        userEmail: params.actorEmail ?? null,
        action: "org.member.role_changed",
        title: profiles.get(params.targetUserId)?.email ?? params.targetUserId,
        detail: {
            org_id: params.orgId,
            target_user_id: params.targetUserId,
            previous_role: targetRole,
            role: nextRole,
        },
    });
    return { ok: true, member };
}

/** Shared work to transfer and counts of unshared work to retain for 30 days. */
export type MemberHandover = OrgMemberHandover;

async function loadMemberHandover(
    db: Db,
    orgId: string,
    userIds: string[],
    actorId: string,
): Promise<{ ok: true; handover: MemberHandover } | { ok: false; detail: string }> {
    // Answered only to somebody who may remove each of these members: the
    // function checks the same rule as authorizeRemovals.
    const { data, error } = await db.rpc("org_member_departure_preview", {
        p_org_id: orgId,
        p_user_ids: userIds,
        p_actor_id: actorId,
    });
    // Fail closed until the migration is installed: an empty fallback could
    // remove a member without the shared handover or private retention preview.
    if (error) return { ok: false, detail: dbFailureDetail(error) };
    const handover: MemberHandover = {
        projects: [],
        skills: [],
        sharedChats: 0,
        sharedReviews: 0,
        sharedDocuments: 0,
        privateProjects: 0,
        privateSkills: 0,
        chats: 0,
        reviews: 0,
        documents: 0,
    };
    for (const row of (data ?? []) as {
        kind: string;
        item_id: string;
        title: string | null;
        disposition: string;
    }[]) {
        if (row.disposition === "transfer") {
            const item = { id: row.item_id, title: row.title === null ? "" : row.title?.trim() || "Untitled" };
            if (row.kind === "project") handover.projects.push(item);
            else if (row.kind === "skill") handover.skills.push(item);
            else if (row.kind === "chat") handover.sharedChats += 1;
            else if (row.kind === "tabular_review") handover.sharedReviews += 1;
            else if (row.kind === "document") handover.sharedDocuments += 1;
        } else if (row.disposition === "archive") {
            if (row.kind === "project") handover.privateProjects += 1;
            else if (row.kind === "skill") handover.privateSkills += 1;
            else if (row.kind === "chat") handover.chats += 1;
            else if (row.kind === "tabular_review") handover.reviews += 1;
            else if (row.kind === "document") handover.documents += 1;
        }
    }
    return { ok: true, handover };
}

type RemovalGate =
    | { ok: true; isSelf: boolean; targetRole: OrgRole }
    | Extract<OrgResult<never>, { ok: false }>;

/** Who may take `targetUserId` out of the organization: themselves, or an admin who outranks them. */
async function authorizeRemoval(
    db: Db,
    params: { actorId: string; orgId: string; targetUserId: string },
): Promise<RemovalGate> {
    const [gate] = await authorizeRemovals(db, { ...params, targetUserIds: [params.targetUserId] });
    return gate;
}

/**
 * authorizeRemoval for several departing members at once: the actor's role
 * is read once and every target's role in one batched org_members read
 * (same join on live organizations as getOrgRole), instead of two
 * sequential role lookups per member. Gates come back in input order.
 */
async function authorizeRemovals(
    db: Db,
    params: { actorId: string; orgId: string; targetUserIds: string[] },
): Promise<RemovalGate[]> {
    const actorRole = await getOrgRole(params.actorId, params.orgId, db);
    if (!actorRole) return params.targetUserIds.map(() => ({ ok: false, kind: "not_found" }));
    const members = await selectInBatches<{ user_id: string; role: unknown }>(
        "departing member roles",
        params.targetUserIds,
        (batch) =>
            db
                .from("org_members")
                .select("user_id, role, organizations!inner(id)")
                .is("organizations.deleted_at", null)
                .eq("org_id", params.orgId)
                .in("user_id", batch),
    );
    const roleByUser = new Map(
        members.flatMap((member) =>
            isOrgRole(member.role) ? [[member.user_id, member.role] as const] : [],
        ),
    );
    return params.targetUserIds.map((targetUserId): RemovalGate => {
        // A member may remove themselves (leave); removing others needs admin.
        const isSelf = params.actorId === targetUserId;
        if (!isSelf && !isOrgAdmin(actorRole)) return { ok: false, kind: "forbidden" };
        const targetRole = roleByUser.get(targetUserId);
        if (!targetRole) return { ok: false, kind: "not_found" };
        // Leaving is always the member's own call. Removing somebody else is
        // not: an admin may remove members, and only an owner may remove an
        // admin or another owner.
        if (!isSelf && !canManageOrgRole(actorRole, targetRole))
            return { ok: false, kind: "owner_required" };
        return { ok: true, isSelf, targetRole };
    });
}

/**
 * What removing a member (or leaving) would hand over and archive, for the
 * dialog that asks. Answered only to somebody who could go on to do it.
 */
export async function getMemberHandover(
    db: Db,
    params: { actorId: string; orgId: string; targetUserId: string; departingUserIds?: unknown },
): Promise<OrgResult<{ handover: MemberHandover }>> {
    const otherIds = params.departingUserIds;
    if (otherIds !== undefined && (
        !Array.isArray(otherIds) || otherIds.length > 100 ||
        otherIds.some((id) => typeof id !== "string" || !id)
    )) return { ok: false, kind: "validation", detail: "Choose valid organization members." };
    const userIds = [...new Set([params.targetUserId, ...((otherIds ?? []) as string[])])];
    for (const gate of await authorizeRemovals(db, { ...params, targetUserIds: userIds }))
        if (!gate.ok) return gate;
    const loaded = await loadMemberHandover(db, params.orgId, userIds, params.actorId);
    if (!loaded.ok)
        return { ok: false, kind: "db_error", detail: loaded.detail };
    return { ok: true, handover: loaded.handover };
}

/** Deadlock and serialization failures: the transaction was rolled back whole. */
const TRANSIENT_LOCK_CODES = new Set(["40P01", "40001"]);
const REMOVAL_RETRY_DELAY_MS = 150;

export async function removeMember(
    db: Db,
    params: {
        actorId: string;
        actorEmail?: string | null;
        orgId: string;
        targetUserId: string;
        /**
         * The member who takes over the shared work the departing member alone owns. Defaults to a remaining
         * organization owner when omitted.
         */
        assignTo?: unknown;
    },
): Promise<OrgResult<Record<never, never>>> {
    const gate = await authorizeRemoval(db, params);
    if (!gate.ok) return gate;
    const { isSelf, targetRole } = gate;

    // Last-owner protection: never remove the sole owner, not even by their
    // own hand — they must appoint a successor first.
    if (targetRole === "owner") {
        const owners = await countOwners(db, params.orgId);
        if (owners <= 1) return { ok: false, kind: "last_owner" };
    }

    // Public projects and skills without another explicit owner are
    // handed to a named successor before the member goes.
    // Nothing is removed until that has been settled.
    const loaded = await loadMemberHandover(
        db,
        params.orgId,
        [params.targetUserId],
        params.actorId,
    );
    if (!loaded.ok)
        return { ok: false, kind: "db_error", detail: loaded.detail };
    const { handover } = loaded;
    const assignTo = params.assignTo;
    if (assignTo !== undefined && assignTo !== null && assignTo !== "" && (
        typeof assignTo !== "string" || assignTo === params.targetUserId ||
        !(await getOrgRole(assignTo, params.orgId, db))
    )) return { ok: false, kind: "validation", detail: "Choose another member of this organization to take over the shared work." };

    // The RPC rechecks roles and ownership under an organization lock, then
    // transfers/archives and removes membership in the same transaction.
    const assignedTo = typeof assignTo === "string" && assignTo ? assignTo : null;
    const removal = () =>
        db.rpc("remove_org_member", {
            p_org_id: params.orgId,
            p_user_id: params.targetUserId,
            p_actor_id: params.actorId,
            p_successor_id: assignedTo,
        });
    let { error } = await removal();
    // The departure fence locks the departing member's documents, then (on a
    // rare late path) chats and reviews. A concurrent writer holding those in
    // the reverse order makes Postgres abort one side with a deadlock
    // (40P01) or serialization failure (40001); the whole transaction rolled
    // back, so trying once more after a short pause is safe and usually wins.
    if (error && TRANSIENT_LOCK_CODES.has(String(error.code))) {
        await new Promise((resolve) => setTimeout(resolve, REMOVAL_RETRY_DELAY_MS));
        ({ error } = await removal());
        // Still contended: say so as the retryable conflict it is, not as an
        // internal failure.
        if (error && TRANSIENT_LOCK_CODES.has(String(error.code)))
            return { ok: false, kind: "conflict", detail: INTERNAL_ERROR_MESSAGE };
    }
    if (error) {
        if (isLastOwnerViolation(error)) return { ok: false, kind: "last_owner" };
        if (dbRefusalKind(error) === "forbidden") return { ok: false, kind: "forbidden" };
        if (dbRefusalKind(error) === "not_found") return { ok: false, kind: "not_found" };
        if (dbRefusalKind(error) === "conflict") return { ok: false, kind: "validation", detail: "Choose another current organization member." };
        return { ok: false, kind: "db_error", detail: dbFailureDetail(error) };
    }
    const profiles = await attachProfiles(db, [
        { user_id: params.targetUserId },
    ]);
    await recordAudit(db, {
        userId: params.actorId,
        userEmail: params.actorEmail ?? null,
        action: isSelf ? "org.member.left" : "org.member.removed",
        title: profiles.get(params.targetUserId)?.email ?? params.targetUserId,
        detail: {
            org_id: params.orgId,
            target_user_id: params.targetUserId,
            role: targetRole,
            // What became of their work: who took over what they alone
            // owned, and how much of what was private to them was archived.
            assigned_to: assignedTo,
            assigned_projects: handover.projects.length,
            assigned_skills: handover.skills.length,
            assigned_chats: handover.sharedChats,
            assigned_reviews: handover.sharedReviews,
            assigned_documents: handover.sharedDocuments,
            archived_projects: handover.privateProjects,
            archived_skills: handover.privateSkills,
            archived_chats: handover.chats,
            archived_reviews: handover.reviews,
            archived_documents: handover.documents,
        },
    });
    return { ok: true };
}

// ---------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------

type InvitationRow = {
    id: string;
    org_id: string;
    email: string;
    role: OrgRole;
    invited_by: string | null;
    status: InvitationStatus;
    expires_at: string;
    created_at: string;
    accepted_at: string | null;
    declined_at: string | null;
    cancelled_at: string | null;
};

/**
 * The roles an invitation may carry. Ownership is never offered to an email
 * address: an owner grants it to somebody who has already joined, through
 * updateMember, where both people are known to the organization.
 */
type InvitableRole = Exclude<OrgRole, "owner">;

function isInvitableRole(value: unknown): value is InvitableRole {
    return value === "admin" || value === "member";
}

function isExpired(row: { status: string; expires_at: string }): boolean {
    return (
        row.status === "pending" && new Date(row.expires_at).getTime() <= Date.now()
    );
}

/**
 * Expiry is evaluated lazily on read rather than by a sweeper job: a pending
 * invitation past its expires_at reports as `expired` and cannot be accepted.
 * The stored status stays 'pending' until someone acts on it, so there is no
 * background writer racing the accept path.
 */
function presentInvitation(row: InvitationRow) {
    return { ...row, status: isExpired(row) ? "expired" : row.status };
}


export async function createInvitation(
    db: Db,
    params: {
        actorId: string;
        actorEmail?: string | null;
        orgId: string;
        email: unknown;
        role: unknown;
    },
): Promise<OrgResult<{ invitation: Record<string, unknown> }>> {
    const actorRole = await getOrgRole(params.actorId, params.orgId, db);
    if (!actorRole) return { ok: false, kind: "not_found" };
    if (!isOrgAdmin(actorRole)) return { ok: false, kind: "forbidden" };

    const email =
        typeof params.email === "string" ? normalizeEmail(params.email) : null;
    if (!email || !email.includes("@"))
        return {
            ok: false,
            kind: "validation",
            detail: "A valid email address is required",
        };
    const actorEmail = normalizeEmail(params.actorEmail);
    if (actorEmail && actorEmail === email)
        return {
            ok: false,
            kind: "validation",
            detail: "You are already a member of this organization",
        };

    // Omitting the role still means "member" — that is the documented
    // default. Naming one that does not exist is a different thing, and it
    // gets the same 400 that updateMember and project sharing already give.
    // Coercing 'owner' to 'member' behind a 201 would answer a request for a
    // tier this product deleted by inventing a quieter one, and the caller
    // would have no way to tell.
    if (
        params.role !== undefined &&
        params.role !== null &&
        !isInvitableRole(params.role)
    )
        return {
            ok: false,
            kind: "validation",
            detail: "Role must be admin or member",
        };
    const role: InvitableRole = isInvitableRole(params.role)
        ? params.role
        : "member";
    // Inviting somebody as an admin is appointing an admin, which is an
    // owner's decision however the person arrives.
    if (!canManageOrgRole(actorRole, role))
        return { ok: false, kind: "owner_required" };

    // The membership and pending-invitation checks and the write happen in
    // one transaction (create_org_invitation), which re-checks the actor's
    // standing. An expired pending invitation is refreshed in place rather
    // than accumulating dead rows; the unique index backstops a race.
    const { data, error } = await db.rpc("create_org_invitation", {
        p_org_id: params.orgId,
        p_actor_id: params.actorId,
        p_email: email,
        p_role: role,
    });
    if (error)
        return { ok: false, kind: "db_error", detail: dbFailureDetail(error) };
    const result = firstRow<InvitationOutcome>(data);
    const failed = invitationFailure(result?.outcome);
    if (failed) return failed;
    if (!result?.invitation)
        return { ok: false, kind: "db_error", detail: "Failed to create invitation" };
    const invitation = invitationRow(result.invitation);
    await recordAudit(db, {
        userId: params.actorId,
        userEmail: params.actorEmail ?? null,
        action: "org.invite.created",
        title: email,
        detail: { org_id: params.orgId, role, invitation_id: invitation.id },
    });
    return { ok: true, invitation: presentInvitation(invitation) };
}

/**
 * The failure an invitation function's outcome stands for, or null when it
 * succeeded. Someone already in the organization, or an address with a live
 * invitation, is a conflict; the rest mirror the role checks.
 */
function invitationFailure(
    outcome: string | undefined,
): Extract<OrgResult<never>, { ok: false }> | null {
    switch (outcome) {
        case "created":
        case "refreshed":
        case "cancelled":
        case "resent":
            return null;
        case "member_exists":
            return {
                ok: false,
                kind: "conflict",
                detail: "That person is already a member of this organization",
            };
        case "pending_exists":
            return {
                ok: false,
                kind: "conflict",
                detail: "That email already has a pending invitation",
            };
        case "answered":
            return {
                ok: false,
                kind: "conflict",
                detail: "That invitation has already been answered",
            };
        case "forbidden":
            return { ok: false, kind: "forbidden" };
        case "owner_required":
            return { ok: false, kind: "owner_required" };
        case "not_found":
            return { ok: false, kind: "not_found" };
        default:
            return {
                ok: false,
                kind: "db_error",
                detail: "Unexpected invitation outcome",
            };
    }
}

export async function listInvitations(
    db: Db,
    params: { userId: string; orgId: string },
): Promise<OrgResult<{ invitations: unknown[] }>> {
    const role = await getOrgRole(params.userId, params.orgId, db);
    if (!role) return { ok: false, kind: "not_found" };
    // The roster of who has been asked to join is administrative detail.
    if (!isOrgAdmin(role)) return { ok: false, kind: "forbidden" };

    const { data, error } = await db.rpc("list_org_invitations", {
        p_org_id: params.orgId,
        p_actor_id: params.userId,
    });
    if (dbRefusalKind(error) === "forbidden") return { ok: false, kind: "forbidden" };
    if (error) return { ok: false, kind: "db_error", detail: dbFailureDetail(error) };
    const rows = (data ?? []) as (InvitationRow & {
        invited_by_email?: string | null;
    })[];
    return {
        ok: true,
        invitations: rows.map((r) => ({
            ...presentInvitation(invitationRow(r)),
            invited_by_email: r.invited_by ? (r.invited_by_email ?? null) : null,
        })),
    };
}

/**
 * Withdraw or extend a pending invitation (change_org_invitation). An admin
 * invitation is an owner's appointment in progress, so only an owner may
 * withdraw or extend one. A cancelled invitation reads as missing: it was
 * withdrawn by an admin, not answered by the recipient, and the client's
 * "may have been cancelled" copy is written for that branch.
 */
async function changeInvitation(
    db: Db,
    params: { actorId: string; orgId: string; invitationId: string },
    action: "cancel" | "resend",
): Promise<
    | { ok: true; invitation: InvitationRow }
    | Extract<OrgResult<never>, { ok: false }>
> {
    const actorRole = await getOrgRole(params.actorId, params.orgId, db);
    if (!actorRole) return { ok: false, kind: "not_found" };
    if (!isOrgAdmin(actorRole)) return { ok: false, kind: "forbidden" };

    const { data, error } = await db.rpc("change_org_invitation", {
        p_org_id: params.orgId,
        p_actor_id: params.actorId,
        p_invitation_id: params.invitationId,
        p_action: action,
    });
    // A malformed id names nothing.
    if (dbRefusalKind(error) === "invalid_id") return { ok: false, kind: "not_found" };
    if (error) return { ok: false, kind: "db_error", detail: dbFailureDetail(error) };
    const result = firstRow<InvitationOutcome>(data);
    const failed = invitationFailure(result?.outcome);
    if (failed) return failed;
    if (!result?.invitation)
        return { ok: false, kind: "db_error", detail: "Failed to update invitation" };
    return { ok: true, invitation: invitationRow(result.invitation) };
}

export async function cancelInvitation(
    db: Db,
    params: {
        actorId: string;
        actorEmail?: string | null;
        orgId: string;
        invitationId: string;
    },
): Promise<OrgResult<Record<never, never>>> {
    const changed = await changeInvitation(db, params, "cancel");
    if (!changed.ok) return changed;
    await recordAudit(db, {
        userId: params.actorId,
        userEmail: params.actorEmail ?? null,
        action: "org.invite.cancelled",
        title: changed.invitation.email,
        detail: { org_id: params.orgId, invitation_id: changed.invitation.id },
    });
    return { ok: true };
}

export async function resendInvitation(
    db: Db,
    params: {
        actorId: string;
        actorEmail?: string | null;
        orgId: string;
        invitationId: string;
    },
): Promise<OrgResult<{ invitation: Record<string, unknown> }>> {
    // Resending an answered invitation would silently re-open a decision the
    // recipient already made. Only pending ones (expired included) refresh.
    const changed = await changeInvitation(db, params, "resend");
    if (!changed.ok) return changed;
    await recordAudit(db, {
        userId: params.actorId,
        userEmail: params.actorEmail ?? null,
        action: "org.invite.resent",
        title: changed.invitation.email,
        detail: { org_id: params.orgId, invitation_id: changed.invitation.id },
    });
    return { ok: true, invitation: presentInvitation(changed.invitation) };
}

/**
 * Invitations addressed to the caller. Matching is by the caller's confirmed,
 * normalized address, which is what makes claim-after-signup work: an
 * invitation created before the recipient had an account is waiting for them
 * the moment their account carries that address. The invitee is not a member
 * yet, so list_my_org_invitations is how they see the organization's name.
 */
export async function listMyInvitations(
    db: Db,
    params: { userEmail?: string | null },
): Promise<OrgResult<{ invitations: unknown[] }>> {
    const email = normalizeEmail(params.userEmail);
    if (!email) return { ok: true, invitations: [] };

    const { data, error } = await db.rpc("list_my_org_invitations", {
        p_user_email: email,
    });
    if (error) return { ok: false, kind: "db_error", detail: dbFailureDetail(error) };
    const rows = (data ?? []) as (InvitationRow & {
        org_name?: string | null;
        invited_by_email?: string | null;
    })[];
    return {
        ok: true,
        invitations: rows
            .filter((r) => !isExpired(r))
            .map((r) => {
                const { org_name: orgName, ...row } = r;
                return {
                    ...presentInvitation(invitationRow(row)),
                    org_name: orgName ?? null,
                    invited_by_email: r.invited_by
                        ? (r.invited_by_email ?? null)
                        : null,
                };
            }),
    };
}

type AnswerOutcome = {
    outcome: string;
    org_id: string | null;
    role: OrgRole | null;
    invited_role: OrgRole | null;
    email: string | null;
};

/**
 * Accept or decline an invitation addressed to the caller
 * (answer_org_invitation). An invitation addressed to somebody else is
 * reported as missing rather than forbidden: otherwise the 403/404 split
 * would confirm that a given invitation id exists for some other address.
 */
async function answerInvitation(
    db: Db,
    params: { userId: string; userEmail?: string | null; invitationId: string },
    accept: boolean,
): Promise<
    | { ok: true; answer: AnswerOutcome & { org_id: string; email: string } }
    | Extract<OrgResult<never>, { ok: false }>
> {
    const email = normalizeEmail(params.userEmail);
    if (!email) return { ok: false, kind: "not_found" };
    const { data, error } = await db.rpc("answer_org_invitation", {
        p_invitation_id: params.invitationId,
        p_user_id: params.userId,
        p_user_email: email,
        p_accept: accept,
    });
    if (dbRefusalKind(error) === "invalid_id") return { ok: false, kind: "not_found" };
    if (error) return { ok: false, kind: "db_error", detail: dbFailureDetail(error) };
    const answer = firstRow<AnswerOutcome>(data);
    switch (answer?.outcome) {
        case "accepted":
        case "declined":
            if (!answer.org_id || !answer.email)
                return { ok: false, kind: "db_error", detail: "Failed to answer invitation" };
            return { ok: true, answer: { ...answer, org_id: answer.org_id, email: answer.email } };
        case "answered":
            return {
                ok: false,
                kind: "conflict",
                detail: "That invitation has already been answered",
            };
        case "expired":
            return { ok: false, kind: "expired" };
        case "not_found":
            return { ok: false, kind: "not_found" };
        default:
            return { ok: false, kind: "db_error", detail: "Unexpected invitation outcome" };
    }
}

export async function acceptInvitation(
    db: Db,
    params: {
        userId: string;
        userEmail?: string | null;
        invitationId: string;
    },
): Promise<OrgResult<{ org_id: string; role: OrgRole }>> {
    // Acceptance is the only door through which org_members rows appear
    // (apart from an org's creator). Roles are FLOORS, not ceilings:
    // accepting an admin invitation while already a member raises you to
    // admin; accepting a member invitation while already an admin or owner
    // leaves you where you are. Demotion is what PATCH
    // /orgs/:orgId/members exists for.
    const answered = await answerInvitation(db, params, true);
    if (!answered.ok) return answered;
    const { answer } = answered;
    const role = isOrgRole(answer.role) ? answer.role : "member";

    await recordAudit(db, {
        userId: params.userId,
        userEmail: params.userEmail ?? null,
        action: "org.invite.accepted",
        title: answer.email,
        detail: {
            org_id: answer.org_id,
            // The role now in force, not the one that was offered: an audit
            // trail that records the offer cannot answer "what changed?".
            role,
            invited_role: answer.invited_role,
            invitation_id: params.invitationId,
        },
    });
    return { ok: true, org_id: answer.org_id, role };
}

export async function declineInvitation(
    db: Db,
    params: {
        userId: string;
        userEmail?: string | null;
        invitationId: string;
    },
): Promise<OrgResult<Record<never, never>>> {
    const answered = await answerInvitation(db, params, false);
    if (!answered.ok) return answered;
    const { answer } = answered;

    await recordAudit(db, {
        userId: params.userId,
        userEmail: params.userEmail ?? null,
        action: "org.invite.declined",
        title: answer.email,
        detail: { org_id: answer.org_id, invitation_id: params.invitationId },
    });
    return { ok: true };
}
