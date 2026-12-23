import type { Db } from "./supabase";
import { selectInBatches } from "./batchedQuery";
import { loadProfilesByEmails, loadProfilesByIds } from "./userLookup";
import type { ProjectRole } from "./permissions";

// Declared here rather than imported from ./access, which imports this file.
type OrgRole = "owner" | "admin" | "member";

function isOrgRole(value: unknown): value is OrgRole {
    return value === "owner" || value === "admin" || value === "member";
}

/**
 * An organization's owners hold Owner implicitly on what is public, and on a
 * private item only once it has no Owner left among the organization's
 * members — so that no matter is ever orphaned. On a member's private item
 * they have no standing they were not given, like everybody else.
 * (resolveOrgContentRole in ./access is the same rule for one caller.)
 */
function hasImplicitOwnerAccess(
    role: OrgRole,
    item: { visibility: unknown; ownerless: boolean },
): boolean {
    return (
        role === "owner" &&
        (item.visibility === "organization" || item.ownerless)
    );
}

export type OrgResourceKind =
    | "project"
    | "skill"
    | "playbook";

export type OrgAccessOverrideRole = ProjectRole | "deny";
export type OrgAssignableRole = ProjectRole | "deny";

const CONFIG = {
    project: {
        table: "project_org_access_overrides",
        resourceColumn: "project_id",
    },
    skill: {
        table: "skill_org_access_overrides",
        resourceColumn: "skill_id",
    },
    playbook: {
        table: "playbook_org_access_overrides",
        resourceColumn: "playbook_id",
    },
} as const;

export function isOrgAssignableRole(value: unknown): value is OrgAssignableRole {
    return (
        value === "owner" ||
        value === "editor" ||
        value === "viewer" ||
        value === "deny"
    );
}

export function isOrgAccessOverrideRole(
    value: unknown,
): value is OrgAccessOverrideRole {
    return (
        value === "owner" ||
        value === "editor" ||
        value === "viewer" ||
        value === "deny"
    );
}

export type OrgAccessOverride = {
    id: string;
    user_id: string;
    role: OrgAccessOverrideRole;
    /** Only on a row just written; rosters do not read who assigned it. */
    assigned_by?: string | null;
    created_at: string;
    updated_at?: string;
};

export type OrgAccessPerson = {
    user_id: string;
    email: string;
    display_name: string | null;
    profile_photo?: string | null;
    role: OrgAssignableRole;
    has_override: boolean;
};

type OrgMemberLookup =
    | { ok: true; member: { userId: string; email: string; orgRole: OrgRole } }
    | { ok: false; kind: "not_found" | "db_error"; detail: string };

const NOT_A_MEMBER = "Only current organization members can be assigned a role";

export async function findOrgMemberByEmail(
    db: Db,
    orgId: string,
    emailValue: string,
): Promise<OrgMemberLookup> {
    const [result] = await findOrgMembersByEmail(db, orgId, [emailValue]);
    return result;
}

/**
 * findOrgMemberByEmail for many addresses at once (share dialogs submit up
 * to 50): one batched user_profiles read by lower-cased email and one
 * batched org_members read, instead of two sequential lookups per address.
 * Results come back in input order, one per address.
 */
export async function findOrgMembersByEmail(
    db: Db,
    orgId: string,
    emailValues: string[],
): Promise<OrgMemberLookup[]> {
    const emails = emailValues.map((value) => value.trim().toLowerCase());
    const dbError = (detail: string) =>
        emails.map((): OrgMemberLookup => ({ ok: false, kind: "db_error", detail }));
    let profiles: { user_id: string; email: string }[];
    let memberships: { user_id: string; role: unknown }[];
    try {
        profiles = (await loadProfilesByEmails(db, emails, "member profiles by email")).map((profile) => ({
            user_id: profile.user_id,
            email: profile.email ?? "",
        }));
        memberships = await selectInBatches(
            "organization memberships",
            profiles.map((profile) => profile.user_id),
            (batch) =>
                db
                    .from("org_members")
                    .select("user_id, role")
                    .eq("org_id", orgId)
                    .in("user_id", batch),
        );
    } catch (error) {
        return dbError(error instanceof Error ? error.message : "Organization member lookup failed");
    }
    const userIdByEmail = new Map(
        profiles.map((profile) => [String(profile.email).toLowerCase(), profile.user_id]),
    );
    const roleByUser = new Map(memberships.map((member) => [member.user_id, member.role]));
    return emails.map((email): OrgMemberLookup => {
        const userId = userIdByEmail.get(email);
        if (!userId || !roleByUser.has(userId))
            return { ok: false, kind: "not_found", detail: NOT_A_MEMBER };
        const orgRole = roleByUser.get(userId);
        if (!isOrgRole(orgRole))
            return {
                ok: false,
                kind: "db_error",
                detail: "Organization membership has an invalid role",
            };
        return { ok: true, member: { userId, email, orgRole } };
    });
}

/** The creator is always an Owner, and an organization owner always owns a
 * public item, so neither can be given a role or denied there. Everyone else
 * in the organization can — and so can an organization owner on a PRIVATE
 * item, which is not theirs unless it is shared with them. Keep the target
 * lookup and this rule identical for project and skill assignments (the
 * database's validate_org_access_override enforces the same).
 * Callers still authorize the actor's access.manage permission first.
 */
export async function findAssignableOrgMember(
    db: Db,
    orgId: string,
    email: string,
    creatorId: string | null,
    /** The item's visibility; anything but "organization" is private. */
    visibility: unknown,
): Promise<AssignableMember> {
    const result = await findAssignableOrgMembers(db, orgId, [email], creatorId, visibility);
    return result.ok ? { ok: true, member: result.members[0] } : result;
}

type AssignableMember =
    | { ok: true; member: { userId: string; email: string; orgRole: OrgRole } }
    | { ok: false; kind: "validation"; detail: string }
    | { ok: false; kind: "db_error"; error: unknown };

/**
 * findAssignableOrgMember for a whole share request: every address is
 * resolved with the batched lookup above, then the same rules apply to each
 * in order and the first refusal is the answer — exactly what the callers'
 * old one-address-at-a-time loops returned, before any override is written.
 */
export async function findAssignableOrgMembers(
    db: Db,
    orgId: string,
    emails: string[],
    creatorId: string | null,
    visibility: unknown,
): Promise<
    | { ok: true; members: { userId: string; email: string; orgRole: OrgRole }[] }
    | Extract<AssignableMember, { ok: false }>
> {
    const members: { userId: string; email: string; orgRole: OrgRole }[] = [];
    for (const target of await findOrgMembersByEmail(db, orgId, emails)) {
        if (!target.ok) {
            if (target.kind === "not_found")
                return { ok: false, kind: "validation", detail: target.detail };
            return { ok: false, kind: "db_error", error: target.detail };
        }
        if (target.member.userId === creatorId)
            return {
                ok: false,
                kind: "validation",
                detail: "The creator is always an owner",
            };
        if (target.member.orgRole === "owner" && visibility === "organization")
            return {
                ok: false,
                kind: "validation",
                detail: "Organization owners always own a public item",
            };
        members.push(target.member);
    }
    return { ok: true, members };
}

/**
 * The people an organization's project or skill concerns: everyone who can
 * open it, with the role they hold, plus anyone walled off from it (`deny`).
 *
 * A member the item has not been shared with is NOT listed. In a private item
 * that is most of the organization, and listing them at a role they do not
 * hold is how a roster starts lying about who can read a matter.
 */
export async function listOrgAccessPeople(
    db: Db,
    params: {
        kind: OrgResourceKind;
        resourceId: string;
        orgId: string;
        creatorId: string | null;
        /** The item's visibility; anything but "organization" is private. */
        visibility: unknown;
        /**
         * What every member holds on a public item without an override.
         * Projects and skills give Editor; playbooks give Viewer.
         */
        publicRole?: "editor" | "viewer";
        /**
         * Whether the organization's owners take over a private item with no
         * Owner left. Projects and skills do; playbooks do not.
         */
        ownerlessTakeover?: boolean;
    },
): Promise<
    | { ok: true; people: OrgAccessPerson[] }
    | { ok: false; detail: string }
> {
    const [{ data: memberships, error: membersError }, listed] =
        await Promise.all([
            db
                .from("org_members")
                .select("user_id, role")
                .eq("org_id", params.orgId),
            listOrgAccessOverrides(db, params.kind, params.resourceId),
        ]);
    if (membersError)
        return { ok: false, detail: membersError.message };
    if (!listed.ok) return listed;

    const memberRows = (memberships ?? []) as {
        user_id: string;
        role: OrgRole;
    }[];
    const userIds = memberRows.map(
        (membership) => membership.user_id,
    );
    let profiles: Awaited<ReturnType<typeof loadProfilesByIds>>;
    try {
        profiles = await loadProfilesByIds(db, userIds);
    } catch (error) {
        return {
            ok: false,
            detail: error instanceof Error ? error.message : "Failed to load people",
        };
    }

    const overrideByUserId = new Map(
        listed.overrides.map((override) => [override.user_id, override.role]),
    );
    const profileByUserId = new Map(
        ((profiles ?? []) as {
            user_id: string;
            email: string | null;
            display_name: string | null;
            profile_photo?: string | null;
        }[]).map((profile) => [profile.user_id, profile]),
    );
    // No Owner left among the members: the creator is not one of them and
    // nobody else was made an Owner. Both lists are complete here, so this is
    // the same answer the database's *_is_ownerless functions give.
    const ownerless =
        (params.ownerlessTakeover ?? true) &&
        !memberRows.some(
            (membership) => membership.user_id === params.creatorId,
        ) && !listed.overrides.some((override) => override.role === "owner");
    const people: OrgAccessPerson[] = [];
    for (const membership of memberRows) {
        const userId = membership.user_id;
        const profile = profileByUserId.get(userId);
        if (!profile?.email) continue;
        const implicitOwner =
            userId === params.creatorId ||
            hasImplicitOwnerAccess(membership.role, {
                visibility: params.visibility,
                ownerless,
            });
        const override = implicitOwner
            ? undefined
            : overrideByUserId.get(userId);
        const role: OrgAssignableRole | null = implicitOwner
            ? "owner"
            : (override ??
              (params.visibility === "organization"
                  ? (params.publicRole ?? "editor")
                  : null));
        if (!role) continue;
        people.push({
            user_id: userId,
            email: profile.email,
            display_name: profile.display_name ?? null,
            profile_photo: profile.profile_photo ?? null,
            role,
            has_override: override !== undefined,
        });
    }
    return { ok: true, people };
}

export async function getOrgAccessOverrideRole(
    db: Db,
    kind: OrgResourceKind,
    resourceId: string,
    orgId: string,
    userId: string,
): Promise<
    | { ok: true; role: OrgAccessOverrideRole | null }
    | { ok: false; detail: string }
> {
    const config = CONFIG[kind];
    const { data, error } = await db
        .from(config.table)
        .select("role")
        .eq(config.resourceColumn, resourceId)
        .eq("org_id", orgId)
        .eq("user_id", userId)
        .maybeSingle();
    if (error)
        return {
            ok: false,
            detail: error.message ?? "Failed to resolve organization access override",
        };
    const role = (data as { role?: unknown } | null)?.role;
    return {
        ok: true,
        role: isOrgAccessOverrideRole(role) ? role : null,
    };
}

export async function listOrgAccessOverrides(
    db: Db,
    kind: OrgResourceKind,
    resourceId: string,
): Promise<
    | { ok: true; overrides: OrgAccessOverride[] }
    | { ok: false; detail: string }
> {
    const config = CONFIG[kind];
    const { data, error } = await db
        .from(config.table)
        .select("id, user_id, role, created_at")
        .eq(config.resourceColumn, resourceId)
        .order("created_at", { ascending: true });
    if (error) {
        return {
            ok: false,
            detail: error.message ?? "Failed to load organization access overrides",
        };
    }
    return { ok: true, overrides: (data ?? []) as OrgAccessOverride[] };
}

/** Persist an explicit exception to the member's organization-role default. */
export async function setOrgAccessOverride(
    db: Db,
    params: {
        kind: OrgResourceKind;
        resourceId: string;
        orgId: string;
        userId: string;
        role: OrgAssignableRole;
        assignedBy: string;
    },
): Promise<
    | { ok: true; override: OrgAccessOverride | null }
    | { ok: false; detail: string }
> {
    const config = CONFIG[params.kind];
    const { data, error } = await db
        .from(config.table)
        .upsert(
            {
                [config.resourceColumn]: params.resourceId,
                org_id: params.orgId,
                user_id: params.userId,
                role: params.role,
                assigned_by: params.assignedBy,
                updated_at: new Date().toISOString(),
            },
            { onConflict: `${config.resourceColumn},user_id` },
        )
        .select("id, user_id, role, assigned_by, created_at, updated_at")
        .single();
    if (error || !data) {
        return {
            ok: false,
            detail: error?.message ?? "Failed to save organization access override",
        };
    }
    return { ok: true, override: data as OrgAccessOverride };
}

/**
 * Persist a WHOLE BATCH of overrides in one statement.
 *
 * A loop of single upserts is not atomic: the org-membership triggers on
 * these tables can refuse the fourth row after the first three have already
 * committed, and the caller then answers 500 with access silently changed for
 * three people. One upsert is one statement, so a trigger refusal on any
 * target rolls the whole batch back and nothing is written.
 */
export async function setOrgAccessOverrides(
    db: Db,
    params: {
        kind: OrgResourceKind;
        resourceId: string;
        orgId: string;
        userIds: string[];
        role: OrgAssignableRole;
        assignedBy: string;
    },
): Promise<{ ok: true } | { ok: false; detail: string }> {
    if (params.userIds.length === 0) return { ok: true };
    const config = CONFIG[params.kind];
    const updatedAt = new Date().toISOString();
    const { error } = await db.from(config.table).upsert(
        params.userIds.map((userId) => ({
            [config.resourceColumn]: params.resourceId,
            org_id: params.orgId,
            user_id: userId,
            role: params.role,
            assigned_by: params.assignedBy,
            updated_at: updatedAt,
        })),
        { onConflict: `${config.resourceColumn},user_id` },
    );
    if (error)
        return {
            ok: false,
            detail:
                error.message ??
                "Failed to save organization access overrides",
        };
    return { ok: true };
}

export async function deleteOrgAccessOverride(
    db: Db,
    params: {
        kind: OrgResourceKind;
        resourceId: string;
        userId: string;
    },
): Promise<{ ok: true; removed: boolean } | { ok: false; detail: string }> {
    const config = CONFIG[params.kind];
    const { data, error } = await db
        .from(config.table)
        .delete()
        .eq(config.resourceColumn, params.resourceId)
        .eq("user_id", params.userId)
        .select("id");
    if (error) return { ok: false, detail: error.message };
    return { ok: true, removed: ((data ?? []) as unknown[]).length > 0 };
}
