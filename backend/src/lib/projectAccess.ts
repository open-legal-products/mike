// Direct (non-organization) access grants on a project.
//
// The original model was `projects.shared_with`, a jsonb array of emails. It
// could express WHO but never WHAT: every collaborator got the same rights,
// so "let outside counsel read this" and "let a colleague restructure it"
// were the same operation. `project_access_grants` replaces it with one row
// per recipient carrying an explicit project role.
//
// Two properties are load-bearing:
//
//   * Grants are keyed by normalized email, not user id. A recipient must have
//     an existing profile when the grant is created; email remains the stable
//     address used when evaluating access.
//   * Direct grants and organization access are mutually exclusive scopes.
//     Organization content instead uses membership defaults plus explicit
//     per-resource overrides.
//
// The retired `projects.shared_with` array is migrated once into this table;
// all reads and writes use grants directly from then on.

import type { Db } from "./supabase";
import { normalizeEmail } from "./access";
import { isProjectRole, type ProjectRole } from "./permissions";
import { listOrgAccessPeople, type OrgAssignableRole } from "./orgAccessOverrides";
import { loadProfilesByEmails, loadProfilesByIds } from "./userLookup";
import { dbFailureDetail, dbRefusalKind, rethrowSessionOver } from "./dbRefusal";

export type ProjectGrant = {
    id: string;
    project_id: string;
    email: string;
    role: ProjectRole;
    created_by: string | null;
    created_at: string;
    updated_at: string;
};

/**
 * Builds the direct or organization roster for a project the caller has already authorized.
 * Photo queries are limited to the creator and the roster identities.
 */
export async function listProjectPeople(
    db: Db,
    project: {
        id: string;
        user_id: string | null;
        org_id?: string | null;
        visibility?: string | null;
    },
): Promise<
    | {
          ok: true;
          scope: "direct" | "organization";
          owner: {
              user_id: string;
              email: string | null;
              display_name: string | null;
              profile_photo?: string | null;
              role: "owner";
          } | null;
          members: {
              user_id?: string | null;
              email: string;
              display_name: string | null;
              profile_photo?: string | null;
              role: ProjectRole | "deny";
          }[];
      }
    | { ok: false; detail: string }
> {
    if (project.org_id) {
        const listed = await listOrgAccessPeople(db, {
            kind: "project",
            resourceId: project.id,
            orgId: project.org_id,
            creatorId: project.user_id,
            visibility: project.visibility,
        });
        if (!listed.ok) return listed;
        const creator = listed.people.find(
            (person) => person.user_id === project.user_id,
        );
        return {
            ok: true,
            scope: "organization",
            owner: creator
                ? {
                      user_id: creator.user_id,
                      email: creator.email,
                      display_name: creator.display_name,
                      profile_photo: creator.profile_photo ?? null,
                      role: "owner",
                  }
                : null,
            members: listed.people.filter(
                (person) => person.user_id !== project.user_id,
            ),
        };
    }

    const [listed, creatorProfile] = await Promise.all([
        listProjectGrants(db, project.id),
        project.user_id
            ? loadProfilesByIds(db, [project.user_id]).then(
                  (rows) => ({ data: rows[0] ?? null, error: null }),
                  (error: Error) => ({ data: null, error }),
              )
            : Promise.resolve({ data: null, error: null }),
    ]);
    if (!listed.ok) return listed;
    if (creatorProfile.error)
        return { ok: false, detail: dbFailureDetail(creatorProfile.error) };
    const emails = listed.grants.map((grant) => grant.email);
    let profiles: Awaited<ReturnType<typeof loadProfilesByEmails>>;
    try {
        profiles = await loadProfilesByEmails(db, emails);
    } catch (error) {
        rethrowSessionOver(error);
        return {
            ok: false,
            detail: error instanceof Error ? error.message : "Failed to load people",
        };
    }
    const profileByEmail = new Map(
        ((profiles ?? []) as {
            user_id: string;
            email: string;
            display_name: string | null;
            profile_photo?: string | null;
        }[]).map((profile) => [profile.email, profile]),
    );
    const creator = creatorProfile.data as {
        user_id: string;
        email: string | null;
        display_name: string | null;
        profile_photo?: string | null;
    } | null;
    return {
        ok: true,
        scope: "direct",
        owner: creator
            ? {
                  user_id: creator.user_id,
                  email: creator.email,
                  display_name: creator.display_name,
                  profile_photo: creator.profile_photo ?? null,
                  role: "owner",
              }
            : null,
        members: listed.grants.map((grant) => ({
            user_id: profileByEmail.get(grant.email)?.user_id ?? null,
            email: grant.email,
            display_name:
                profileByEmail.get(grant.email)?.display_name ?? null,
                profile_photo: profileByEmail.get(grant.email)?.profile_photo ?? null,
            role: grant.role,
        })),
    };
}

/** A grant as the roster shows it: who, at which role. */
export type ProjectGrantSummary = Pick<
    ProjectGrant,
    "id" | "project_id" | "email" | "role" | "created_at"
>;

export type GrantListResult =
    | { ok: true; grants: ProjectGrantSummary[] }
    | { ok: false; detail: string };

/**
 * The roster of a personal project's grants, for anyone who can open it.
 * Who granted each one, and when it last changed, is the management view
 * (listProjectGrantsForManager), so it is not read here.
 *
 * Result-shaped on purpose: a failed read and an empty grant table are
 * different answers. Callers use this result for access-management UI and
 * administrator contacts, so every caller must distinguish "none" from
 * "could not load".
 */
export async function listProjectGrants(
    db: Db,
    projectId: string,
): Promise<GrantListResult> {
    const { data, error } = await db
        .from("project_access_grants")
        .select("id, project_id, email, role, created_at")
        .eq("project_id", projectId)
        .order("created_at", { ascending: true });
    if (error)
        return {
            ok: false,
            detail: dbFailureDetail(error, "Failed to load access grants"),
        };
    return { ok: true, grants: (data ?? []) as ProjectGrantSummary[] };
}

/**
 * Full grant rows for the project's owners (GET /projects/:id/access). The
 * database refuses anyone else (list_project_access_grants).
 */
export async function listProjectGrantsForManager(
    db: Db,
    params: { projectId: string; actorId: string },
): Promise<
    | { ok: true; grants: ProjectGrant[] }
    | { ok: false; kind: "forbidden" | "db_error"; detail: string }
> {
    const { data, error } = await db.rpc("list_project_access_grants", {
        p_project_id: params.projectId,
        p_actor_id: params.actorId,
    });
    if (error)
        return {
            ok: false,
            kind: dbRefusalKind(error) === "forbidden" ? "forbidden" : "db_error",
            detail: dbFailureDetail(error, "Failed to load access grants"),
        };
    return { ok: true, grants: (data ?? []) as ProjectGrant[] };
}

export type GrantWriteResult =
    | { ok: true; grant: ProjectGrant }
    | { ok: false; kind: "validation"; detail: string }
    | { ok: false; kind: "forbidden"; detail: string }
    | { ok: false; kind: "db_error"; detail: string };

/** How the sharing functions refuse: 22023 is a validation message for the
 * client, 42501 a caller who may not manage access. */
function sharingFailure(error: { code?: string; message?: string }) {
    if (dbRefusalKind(error) === "validation")
        return { ok: false as const, kind: "validation" as const, detail: dbFailureDetail(error, "Invalid access grant") };
    if (dbRefusalKind(error) === "forbidden")
        return { ok: false as const, kind: "forbidden" as const, detail: dbFailureDetail(error, "Forbidden") };
    return { ok: false as const, kind: "db_error" as const, detail: dbFailureDetail(error, "Failed to save access grant") };
}

/**
 * Create or re-role one recipient. Upsert rather than insert-or-409: sharing
 * again with a different role is the natural way a user changes someone's
 * access, and making that a conflict would force the UI to guess which verb
 * to send.
 *
 * The write goes through upsert_project_access_grant, which checks that the
 * actor may manage the project's access and repeats this validation; grants
 * are permission rows, so nothing writes the table directly. The recipient
 * must already be a Mike user: the function checks that, since a caller
 * cannot look up other people's profiles itself.
 */
export async function upsertProjectGrant(
    db: Db,
    params: {
        projectId: string;
        email: unknown;
        role: unknown;
        createdBy: string;
        /** Emails belonging to the project's creator can't be granted away. */
        creatorEmail?: string | null;
    },
): Promise<GrantWriteResult> {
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
    if (creatorEmail && creatorEmail === email)
        return {
            ok: false,
            kind: "validation",
            detail: "The project creator already has owner access",
        };

    const { data, error } = await db.rpc("upsert_project_access_grant", {
        p_project_id: params.projectId,
        p_email: email,
        p_role: params.role,
        p_actor_id: params.createdBy,
    });
    if (error) return sharingFailure(error);
    const grant = (Array.isArray(data) ? data[0] : data) as ProjectGrant | null;
    if (!grant)
        return {
            ok: false,
            kind: "db_error",
            detail: "Failed to save access grant",
        };
    return { ok: true, grant };
}

/** Revoke one recipient, as an actor who may manage the project's access. */
export async function deleteProjectGrant(
    db: Db,
    params: { projectId: string; email: string; actorId: string },
): Promise<
    | { ok: true; removed: boolean }
    | { ok: false; kind: "forbidden" | "db_error"; detail: string }
> {
    const email = normalizeEmail(params.email);
    if (!email) return { ok: true, removed: false };
    const { data, error } = await db.rpc("delete_project_access_grant", {
        p_project_id: params.projectId,
        p_email: email,
        p_actor_id: params.actorId,
    });
    if (error) {
        const failure = sharingFailure(error);
        return {
            ok: false,
            kind: failure.kind === "forbidden" ? "forbidden" : "db_error",
            detail: failure.detail,
        };
    }
    return { ok: true, removed: data === true };
}

/**
 * Give organization members a role on an organization's project, or deny
 * them, in one statement (set_project_org_access_overrides checks the actor
 * and repeats findAssignableOrgMembers' rules).
 */
export async function setProjectOrgOverrides(
    db: Db,
    params: {
        projectId: string;
        userIds: string[];
        role: OrgAssignableRole;
        actorId: string;
    },
): Promise<{ ok: true } | { ok: false; kind: "validation" | "forbidden" | "db_error"; detail: string }> {
    const { error } = await db.rpc("set_project_org_access_overrides", {
        p_project_id: params.projectId,
        p_user_ids: params.userIds,
        p_role: params.role,
        p_actor_id: params.actorId,
    });
    if (error) return sharingFailure(error);
    return { ok: true };
}

/** Remove one member's override on an organization's project. */
export async function deleteProjectOrgOverride(
    db: Db,
    params: { projectId: string; userId: string; actorId: string },
): Promise<
    | { ok: true; removed: boolean }
    | { ok: false; kind: "validation" | "forbidden" | "db_error"; detail: string }
> {
    const { data, error } = await db.rpc("delete_project_org_access_override", {
        p_project_id: params.projectId,
        p_user_id: params.userId,
        p_actor_id: params.actorId,
    });
    if (error) return sharingFailure(error);
    return { ok: true, removed: data === true };
}

export type ProjectContact = {
    user_id: string | null;
    email: string | null;
    display_name: string | null;
    /** How this person got Owner access: creator, grant or organization. */
    source: "creator" | "grant" | "organization";
};

/**
 * Everyone who can administer this project, with an address to contact them.
 *
 * The UI needs this to answer "you can't do that — ask who?" A permission
 * popup that has no name to offer is a dead end, and the previous shape made
 * that unavoidable: GET /projects/:id returned no contact at all, and the
 * overview RPC's owner_email column is a literal NULL, so the popup's email
 * line could never render.
 *
 * The creator is listed first (they are the most likely point of contact),
 * followed by direct Owner grants or the org's Admins.
 */
export async function listProjectAdminContacts(
    db: Db,
    project: {
        id: string;
        user_id: string | null;
        org_id?: string | null;
        visibility?: string | null;
    },
): Promise<ProjectContact[]> {
    const contacts: ProjectContact[] = [];
    const seenEmails = new Set<string>();
    const push = (contact: ProjectContact) => {
        const key = contact.email ?? `id:${contact.user_id}`;
        if (!key || seenEmails.has(key)) return;
        seenEmails.add(key);
        contacts.push(contact);
    };

    if (project.org_id) {
        const listed = await listOrgAccessPeople(db, {
            kind: "project",
            resourceId: project.id,
            orgId: project.org_id,
            creatorId: project.user_id,
            visibility: project.visibility,
        });
        if (!listed.ok) {
            console.error("[project-access] organization roster unreadable", {
                projectId: project.id,
                message: listed.detail,
            });
            return [];
        }
        for (const person of listed.people) {
            if (person.role !== "owner") continue;
            push({
                user_id: person.user_id,
                email: person.email,
                display_name: person.display_name,
                source:
                    person.user_id === project.user_id
                        ? "creator"
                        : "organization",
            });
        }
        return contacts;
    }

    const profileIds: string[] = [];
    let creatorIsActive = !!project.user_id;

    // Contacts are enrichment for refusal popups, not an authorization
    // input, so a failed grants read degrades this one source rather than
    // failing the project load — the creator and org-admin contacts below
    // are still built. Logged because a popup with no name is a dead end.
    const listed = project.org_id
        ? ({ ok: true, grants: [] } as const)
        : await listProjectGrants(db, project.id);
    if (!listed.ok) {
        console.error("[project-access] grants unreadable for contacts", {
            projectId: project.id,
            message: listed.detail,
        });
    }
    const adminGrantEmails = (listed.ok ? listed.grants : [])
        .filter((g) => g.role === "owner")
        .map((g) => g.email);

    let orgOwnerIds: string[] = [];
    if (project.org_id) {
        const [{ data: membership }, { data: overrides }] = await Promise.all([
            project.user_id
                ? db
                      .from("org_members")
                      .select("user_id")
                      .eq("org_id", project.org_id)
                      .eq("user_id", project.user_id)
                      .maybeSingle()
                : Promise.resolve({ data: null }),
            db
            .from("project_org_access_overrides")
            .select("user_id")
            .eq("project_id", project.id)
            .eq("role", "owner"),
        ]);
        creatorIsActive = !!membership;
        orgOwnerIds = ((overrides ?? []) as { user_id?: string | null }[])
            .map((r) => r.user_id)
            .filter((id): id is string => !!id);
        profileIds.push(...orgOwnerIds);
    }
    if (creatorIsActive && project.user_id) profileIds.push(project.user_id);

    const byUserId = new Map<
        string,
        { email: string | null; display_name: string | null }
    >();
    const byEmail = new Map<
        string,
        { user_id: string; display_name: string | null }
    >();
    if (profileIds.length > 0) {
        const data = await loadProfilesByIds(db, profileIds).catch(() => []);
        for (const p of data as {
            user_id: string;
            email: string | null;
            display_name: string | null;
        }[]) {
            byUserId.set(p.user_id, {
                email: p.email ?? null,
                display_name: p.display_name ?? null,
            });
        }
    }
    if (adminGrantEmails.length > 0) {
        const data = await loadProfilesByEmails(db, adminGrantEmails).catch(() => []);
        for (const p of data as {
            user_id: string;
            email: string | null;
            display_name: string | null;
        }[]) {
            if (p.email) byEmail.set(p.email, {
                user_id: p.user_id,
                display_name: p.display_name ?? null,
            });
        }
    }

    if (creatorIsActive && project.user_id) {
        const profile = byUserId.get(project.user_id);
        push({
            user_id: project.user_id,
            email: profile?.email ?? null,
            display_name: profile?.display_name ?? null,
            source: "creator",
        });
    }
    for (const email of adminGrantEmails) {
        const profile = byEmail.get(email);
        push({
            user_id: profile?.user_id ?? null,
            email,
            display_name: profile?.display_name ?? null,
            source: "grant",
        });
    }
    for (const ownerId of orgOwnerIds) {
        const profile = byUserId.get(ownerId);
        push({
            user_id: ownerId,
            email: profile?.email ?? null,
            display_name: profile?.display_name ?? null,
            source: "organization",
        });
    }
    return contacts;
}

/**
 * Drop every grant addressed to one person (account deletion).
 *
 * Throws on failure: the caller is the account-deletion sequence, which
 * already propagates errors into an honest 500 so the deletion can be
 * retried. Swallowing this delete meant an account could be erased while
 * its grants stayed live — access held by an address whose person is gone.
 */
export async function removeGrantsForEmail(
    db: Db,
    email: string | null | undefined,
): Promise<void> {
    const normalized = normalizeEmail(email);
    if (!normalized) return;
    const { error } = await db
        .from("project_access_grants")
        .delete()
        .eq("email", normalized);
    if (error)
        throw new Error(
            `Failed to revoke access grants: ${error.message ?? "unknown error"}`,
        );
}
