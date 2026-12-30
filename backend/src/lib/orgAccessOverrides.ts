import type { Db } from "./supabase";
import { queryFailureCause, selectInBatches } from "./batchedQuery";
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
        /** Overrides that give less than every member has on a public item. */
        belowPublic: ["deny", "viewer"],
    },
    skill: {
        table: "skill_org_access_overrides",
        resourceColumn: "skill_id",
        belowPublic: ["deny", "viewer"],
    },
    playbook: {
        table: "playbook_org_access_overrides",
        resourceColumn: "playbook_id",
        belowPublic: ["deny"],
    },
} as const satisfies Record<
    OrgResourceKind,
    { table: string; resourceColumn: string; belowPublic: readonly OrgAccessOverrideRole[] }
>;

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

type OrgMember = { userId: string; email: string; orgRole: OrgRole };
type OrgMemberLookup =
    | { ok: true; member: OrgMember; confirmed: boolean }
    | { ok: false; kind: "not_found"; detail: string }
    | { ok: false; kind: "db_error"; error: unknown };
type OrgMemberRow = { user_id: string; email: string; role: unknown; confirmed: boolean };

const NOT_A_MEMBER = "Only current organization members can be assigned a role";
const NOT_CONFIRMED =
    "This member hasn't confirmed their email address yet, so they can't be given access";

/** The member an address is shown for, for taking their access away. */
export async function findOrgMemberByEmail(
    db: Db,
    orgId: string,
    emailValue: string,
): Promise<OrgMemberLookup> {
    const [result] = await findOrgMembersByEmail(db, orgId, [emailValue]);
    return result;
}

/**
 * The members that addresses are shown for (share dialogs submit up to 50):
 * one batched user_profiles read by lower-cased email and one batched
 * org_members read. Results come back in input order, one per address.
 *
 * The address is the profile's, which has it from the moment it was entered,
 * so this is only for taking access away: `confirmed` is never true here.
 * It reads nothing newer than those two tables on purpose. Access must still
 * be taken away on a deployment whose migrations are behind this build.
 */
async function findOrgMembersByEmail(
    db: Db,
    orgId: string,
    emailValues: string[],
): Promise<OrgMemberLookup[]> {
    const emails = emailValues.map((value) => value.trim().toLowerCase());
    try {
        const profiles = (await loadProfilesByEmails(db, emails, "member profiles by email")).map((profile) => ({
            user_id: profile.user_id,
            email: profile.email ?? "",
        }));
        const memberships = await selectInBatches<{ user_id: string; role: unknown }>(
            "organization memberships",
            profiles.map((profile) => profile.user_id),
            (batch) =>
                db
                    .from("org_members")
                    .select("user_id, role")
                    .eq("org_id", orgId)
                    .in("user_id", batch),
        );
        const roleByUser = new Map(memberships.map((member) => [member.user_id, member.role]));
        return lookupResults(
            emails,
            profiles
                .filter((profile) => roleByUser.has(profile.user_id))
                .map((profile) => ({ ...profile, role: roleByUser.get(profile.user_id), confirmed: false })),
        );
    } catch (error) {
        const cause = queryFailureCause(error);
        return emails.map((): OrgMemberLookup => ({ ok: false, kind: "db_error", error: cause }));
    }
}

/**
 * The same members for giving them access, and whether the address is really
 * theirs: nothing may be given to one who has not confirmed it.
 */
async function findOrgMembersToShareWith(
    db: Db,
    orgId: string,
    emailValues: string[],
): Promise<OrgMemberLookup[]> {
    const emails = emailValues.map((value) => value.trim().toLowerCase());
    try {
        return lookupResults(
            emails,
            await selectInBatches<OrgMemberRow>("organization members by email", emails, (batch) =>
                db.rpc("org_members_by_email", { p_org_id: orgId, p_emails: batch }),
            ),
        );
    } catch (error) {
        // The database's own error: its code is how a missing migration is told apart.
        const cause = queryFailureCause(error);
        return emails.map((): OrgMemberLookup => ({ ok: false, kind: "db_error", error: cause }));
    }
}

function lookupResults(emails: string[], rows: OrgMemberRow[]): OrgMemberLookup[] {
    const memberByEmail = new Map(rows.map((member) => [String(member.email).toLowerCase(), member]));
    return emails.map((email): OrgMemberLookup => {
        const member = memberByEmail.get(email);
        if (!member)
            return { ok: false, kind: "not_found", detail: NOT_A_MEMBER };
        if (!isOrgRole(member.role))
            return {
                ok: false,
                kind: "db_error",
                error: "Organization membership has an invalid role",
            };
        return {
            ok: true,
            member: { userId: member.user_id, email, orgRole: member.role },
            confirmed: member.confirmed === true,
        };
    });
}

/** The creator is always an Owner, and an organization owner always owns a
 * public item, so neither can be given a role or denied there. Everyone else
 * in the organization can — and so can an organization owner on a PRIVATE
 * item, which is not theirs unless it is shared with them. A role is recorded
 * against the account and stays with it, so it is only given to a member who
 * has confirmed the address, as everywhere an address stands for a person
 * (./auth/confirmedEmail.ts); anybody can be walled off. Keep the target
 * lookup and this rule identical for project and skill assignments (the
 * database's validate_org_access_override enforces the same).
 * Callers still authorize the actor's access.manage permission first.
 */
export async function findAssignableOrgMember(
    db: Db,
    orgId: string,
    email: string,
    role: OrgAssignableRole,
    creatorId: string | null,
    /** The item's visibility; anything but "organization" is private. */
    visibility: unknown,
): Promise<AssignableMember> {
    const result = await findAssignableOrgMembers(db, orgId, [email], role, creatorId, visibility);
    return result.ok ? { ok: true, member: result.members[0] } : result;
}

type AssignableMember =
    | { ok: true; member: OrgMember }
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
    role: OrgAssignableRole,
    creatorId: string | null,
    visibility: unknown,
): Promise<
    | { ok: true; members: OrgMember[] }
    | Extract<AssignableMember, { ok: false }>
> {
    const members: OrgMember[] = [];
    const targets =
        role === "deny"
            ? await findOrgMembersByEmail(db, orgId, emails)
            : await findOrgMembersToShareWith(db, orgId, emails);
    for (const target of targets) {
        if (!target.ok) {
            if (target.kind === "not_found")
                return { ok: false, kind: "validation", detail: target.detail };
            return target;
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
        if (!target.confirmed && role !== "deny")
            return { ok: false, kind: "validation", detail: NOT_CONFIRMED };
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

/**
 * Take back the role a member was given, which leaves them what every member
 * has: nothing on a private item, and on a public one more than somebody who
 * was walled off had. That is giving them access, so it takes a confirmed
 * address like every other way of giving it. Taking access away does not.
 */
export async function deleteOrgAccessOverride(
    db: Db,
    params: OrgAccessOverrideRemoval,
): Promise<
    | { ok: true; removed: boolean }
    | { ok: false; kind: "validation"; detail: string }
    | { ok: false; kind: "db_error"; error: unknown }
> {
    const { kind, resourceId, userId } = params;
    const config = CONFIG[kind];
    const judged = await orgAccessOverrideToRemove(db, params);
    if (!judged.ok) return judged;
    const { role } = judged;
    if (!role) return { ok: true, removed: false };

    // Only the role that was judged, in case somebody has just changed it.
    const { data, error } = await db
        .from(config.table)
        .delete()
        .eq(config.resourceColumn, resourceId)
        .eq("user_id", userId)
        .eq("role", role)
        .select("id");
    if (error) return { ok: false, kind: "db_error", error };
    return { ok: true, removed: ((data ?? []) as unknown[]).length > 0 };
}

type OrgAccessOverrideRemoval = {
    kind: OrgResourceKind;
    resourceId: string;
    orgId: string;
    userId: string;
    /** The item's visibility; anything but "organization" is private. */
    visibility: unknown;
};

/**
 * The role deleteOrgAccessOverride would take back (null when the member has
 * none), or why it may not be. Apart from it for the caller that removes the
 * role through a database function of its own (lib/projectAccess.ts).
 */
export async function orgAccessOverrideToRemove(
    db: Db,
    params: OrgAccessOverrideRemoval,
): Promise<
    | { ok: true; role: OrgAccessOverrideRole | null }
    | { ok: false; kind: "validation"; detail: string }
    | { ok: false; kind: "db_error"; error: unknown }
> {
    const { kind, resourceId, orgId, userId, visibility } = params;
    const config = CONFIG[kind];
    const current = await getOrgAccessOverrideRole(db, kind, resourceId, orgId, userId);
    if (!current.ok) return { ok: false, kind: "db_error", error: new Error(current.detail) };
    const { role } = current;
    if (!role) return { ok: true, role: null };

    if (visibility === "organization" && (config.belowPublic as readonly string[]).includes(role)) {
        let email: string;
        try {
            // Somebody else's profile: a request that acts as its user reads
            // it through the lookup functions (lib/userLookup.ts).
            const [profile] = await loadProfilesByIds(db, [userId], "member profile");
            email = profile?.email ?? "";
        } catch (error) {
            return { ok: false, kind: "db_error", error: queryFailureCause(error) };
        }
        const [target] = await findOrgMembersToShareWith(db, orgId, [email]);
        if (!target.ok && target.kind === "db_error") return target;
        if (!target.ok || !target.confirmed || target.member.userId !== userId)
            return { ok: false, kind: "validation", detail: NOT_CONFIRMED };
    }
    return { ok: true, role };
}
