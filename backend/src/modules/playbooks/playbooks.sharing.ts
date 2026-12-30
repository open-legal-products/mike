// Who a playbook is shared with, for the people dialog. Mirrors
// skills.sharing.ts: personal playbooks are shared by email, and an
// organization's with its members, who can also be denied a public one.
// Reading the roster needs view access; changing it needs Owner.

import { createServerSupabase, type Db } from "../../lib/supabase";
import type { OrgAccessPerson } from "../../lib/orgAccessOverrides";
import { loadProfileUsersByEmail } from "../../lib/userLookup";
import { editablePlaybook, getPlaybook, PlaybookRequestError } from "./playbooks.operations";
import { type Playbook } from "./playbooks.types";
import type { PlaybookRole } from "./playbooks.access";
import { dbFailureDetail, dbRefusalKind } from "../../lib/dbRefusal";

/** A refusal from one of the sharing functions, whose sentences are the user's. */
function sharingRefusal(error: { code?: string; message?: string }): Error {
  if (dbRefusalKind(error) === "validation")
    return new PlaybookRequestError(error.message ?? "The request was refused.");
  if (dbRefusalKind(error) === "forbidden")
    return new PlaybookRequestError(
      error.message ?? "Only an owner of this playbook can do that.",
      403,
    );
  return error as Error;
}

type RosterRow = {
  user_id: string;
  email: string;
  display_name: string | null;
  profile_photo: string | null;
  role: OrgAccessPerson["role"];
  has_override: boolean;
};

/** Playbook-specific roster rules; see playbooks.access.ts. */
async function orgRoster(
  db: Db,
  playbook: Playbook,
  caller: { userId: string; email: string | undefined },
): Promise<{ ok: true; people: OrgAccessPerson[] } | { ok: false; detail: string }> {
  const { data, error } = await db.rpc("playbook_member_roster", {
    p_playbook_id: playbook.id,
    p_user_id: caller.userId,
    p_user_email: caller.email ?? "",
  });
  if (error) return { ok: false, detail: dbFailureDetail(error) };
  return { ok: true, people: (data ?? []) as RosterRow[] };
}

/** The access roster, in the shape the shared people dialog reads. */
export async function listPlaybookPeople(
  userId: string,
  userEmail: string | undefined,
  playbookId: string,
  db: Db = createServerSupabase(),
) {
  const playbook = await getPlaybook(userId, playbookId, db, userEmail);
  if (playbook.orgId) {
    const listed = await orgRoster(db, playbook, { userId, email: userEmail });
    if (!listed.ok) throw new Error(listed.detail);
    // Who is walled off is for the playbook's owners to see.
    const people = playbook.canManageAccess
      ? listed.people
      : listed.people.filter((person) => person.role !== "deny");
    const creator = people.find((person) => person.user_id === playbook.userId);
    return {
      scope: "organization" as const,
      owner: creator
        ? {
            user_id: creator.user_id,
            email: creator.email,
            display_name: creator.display_name,
            profile_photo: creator.profile_photo ?? null,
            role: "owner" as const,
          }
        : null,
      members: people.filter((person) => person.user_id !== playbook.userId),
    };
  }

  const { data: shares, error } = await db
    .from("playbook_shares")
    .select("shared_with_email, role")
    .eq("playbook_id", playbookId)
    .order("created_at", { ascending: true });
  if (error) throw error;
  const rows = (shares ?? []) as { shared_with_email: string; role: PlaybookRole }[];
  const { userByEmail, userById } = await loadProfileUsersByEmail(db, {
    userIds: [playbook.userId],
    emails: rows.map((share) => share.shared_with_email),
  });
  const creator = userById.get(playbook.userId);
  return {
    scope: "direct" as const,
    owner: {
      user_id: playbook.userId,
      email: creator?.email ?? null,
      display_name: creator?.display_name ?? null,
      profile_photo: creator?.profile_photo ?? null,
      role: "owner" as const,
    },
    members: rows.map((share) => {
      const person = userByEmail.get(share.shared_with_email);
      return {
        email: share.shared_with_email,
        user_id: person?.id ?? null,
        display_name: person?.display_name ?? null,
        profile_photo: person?.profile_photo ?? null,
        role: share.role,
      };
    }),
  };
}

export type PlaybookShare = {
  /** The grant's id; for an organization's playbook, the member's user id. */
  id: string;
  user_id?: string;
  shared_with_email: string;
  display_name?: string | null;
  role: PlaybookRole | "deny";
};

/** The grants themselves, for the playbook's owners. */
export async function listPlaybookShares(
  userId: string,
  userEmail: string | undefined,
  playbookId: string,
  db: Db = createServerSupabase(),
): Promise<PlaybookShare[]> {
  const playbook = await editablePlaybook(userId, playbookId, db, userEmail, "owner");
  if (playbook.orgId) {
    const listed = await orgRoster(db, playbook, { userId, email: userEmail });
    if (!listed.ok) throw new Error(listed.detail);
    return listed.people
      .filter(
        (person) => person.user_id !== playbook.userId && person.has_override,
      )
      .map((person) => ({
        id: person.user_id,
        user_id: person.user_id,
        shared_with_email: person.email,
        display_name: person.display_name,
        role: person.role,
      }));
  }
  const { data, error } = await db
    .from("playbook_shares")
    .select("id, shared_with_email, role")
    .eq("playbook_id", playbookId)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return (data ?? []) as PlaybookShare[];
}

/**
 * Give people a role. Re-sharing with someone changes their role. Every
 * target is checked before anything is written, so a refused address never
 * leaves the others half-shared.
 */
export async function sharePlaybook(
  userId: string,
  userEmail: string | undefined,
  playbookId: string,
  input: { emails: unknown; role: unknown },
  db: Db = createServerSupabase(),
): Promise<void> {
  const emails = Array.isArray(input.emails)
    ? [
        ...new Set(
          input.emails
            .filter((value): value is string => typeof value === "string")
            .map((value) => value.trim().toLowerCase())
            .filter(Boolean),
        ),
      ]
    : [];
  if (!emails.length || emails.length > 50)
    throw new PlaybookRequestError("Add between 1 and 50 email addresses.");
  if (emails.some((email) => email.length > 320 || !email.includes("@")))
    throw new PlaybookRequestError("Use valid email addresses.");
  const self = userEmail?.trim().toLowerCase();
  if (self && emails.includes(self))
    throw new PlaybookRequestError("You cannot share a playbook with yourself.");

  const playbook = await editablePlaybook(userId, playbookId, db, userEmail, "owner");
  const role = input.role;

  // share_playbook checks the caller owns the playbook and every target
  // before it writes any of them.
  const { error } = await db.rpc("share_playbook", {
    p_playbook_id: playbook.id,
    p_user_id: userId,
    p_user_email: userEmail ?? "",
    p_emails: emails,
    p_role: role,
  });
  if (error) throw sharingRefusal(error);
}

/** Remove one grant: a share id, or a member's user id in an organization. */
export async function revokePlaybookShare(
  userId: string,
  userEmail: string | undefined,
  playbookId: string,
  shareId: string,
  db: Db = createServerSupabase(),
): Promise<void> {
  const playbook = await editablePlaybook(userId, playbookId, db, userEmail, "owner");
  const { data, error } = await db.rpc("revoke_playbook_access", {
    p_playbook_id: playbook.id,
    p_user_id: userId,
    p_user_email: userEmail ?? "",
    p_grant_id: shareId,
  });
  if (error) throw sharingRefusal(error);
  if (data !== true)
    throw new PlaybookRequestError("That person's access was not found.", 404);
}
