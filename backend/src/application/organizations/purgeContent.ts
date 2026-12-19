// Explicit permanent organization content purge. Recovery-period deletion stays in orgs.
import { getOrgRole, isOrgAdmin, isOrgOwner } from "../../lib/access";
import { recordAudit } from "../../lib/audit";
import type { OrgResult } from "../../lib/orgs";
import type { Db } from "../../lib/supabase";
import { requestsActAsUser } from "../../lib/requestAccessMode";
import {
    deleteOrgSkills,
    deleteOrgDocuments,
    deleteOrgChats,
    deleteOrgLibrary,
    deleteOrgMemories,
    deleteOrgPlaybooks,
    deleteOrgProjects,
    deleteOrgTabularReviews,
} from "../../modules/orgs/orgs.service";
type Done = OrgResult<Record<never, never>>;
interface OrgActor {
    userId: string;
    userEmail?: string | null;
    orgId: string;
}
export const ORG_DATA_KINDS = [
    "chats",
    "tabular-reviews",
    "projects",
    "library",
    "playbooks",
    "skills",
    "memories",
] as const;
export type OrgDataKind = (typeof ORG_DATA_KINDS)[number];
export function isOrgDataKind(value: unknown): value is OrgDataKind {
    return ORG_DATA_KINDS.includes(value as OrgDataKind);
}
const PURGE: Record<OrgDataKind, (db: Db, orgId: string) => Promise<unknown>> = {
    chats: deleteOrgChats,
    "tabular-reviews": deleteOrgTabularReviews,
    projects: deleteOrgProjects,
    library: deleteOrgLibrary,
    playbooks: deleteOrgPlaybooks,
    skills: deleteOrgSkills,
    memories: deleteOrgMemories,
};
/** Calls of one purge function before giving up on an organization. */
const MAX_PURGE_ROUNDS = 10_000;
/**
 * The owner-only database functions that purge a kind across the
 * organization for a signed-in owner, who cannot see the private work of the
 * other members. Each call removes a bounded batch and returns its size
 * (20261216_22, and 20261218_13 for library and skills); memories and
 * playbooks finish in one call.
 */
const USER_MODE_PURGE: Record<OrgDataKind, { fn: string; actor: "p_actor_id" | "p_user_id"; batched: boolean }> = {
    chats: { fn: "purge_org_chats", actor: "p_actor_id", batched: true },
    "tabular-reviews": { fn: "purge_org_tabular_reviews", actor: "p_actor_id", batched: true },
    projects: { fn: "purge_org_projects", actor: "p_actor_id", batched: true },
    library: { fn: "purge_org_library", actor: "p_actor_id", batched: true },
    skills: { fn: "purge_org_skills", actor: "p_actor_id", batched: true },
    memories: { fn: "wipe_org_memories", actor: "p_actor_id", batched: false },
    playbooks: { fn: "purge_org_playbooks", actor: "p_user_id", batched: false },
};
async function purgeAsOwner(db: Db, kind: OrgDataKind, orgId: string, userId: string): Promise<void> {
    const purge = USER_MODE_PURGE[kind];
    for (let round = 0; round < MAX_PURGE_ROUNDS; round += 1) {
        const { data, error } = await db.rpc(purge.fn, { p_org_id: orgId, [purge.actor]: userId });
        if (error) throw error;
        if (!purge.batched || !(typeof data === "number" && data > 0)) return;
    }
    throw new Error(`Failed to finish deleting organization ${kind}`);
}
/**
 * Permanently delete one kind of content across the organization. Owner
 * only: it reaches every member's work, which is the same reach as deleting
 * the organization itself.
 */
export async function deleteOrgData(
    db: Db,
    params: OrgActor & { kind: OrgDataKind },
): Promise<Done> {
    const role = await getOrgRole(params.userId, params.orgId, db);
    if (!role) return { ok: false, kind: "not_found" };
    if (!isOrgAdmin(role)) return { ok: false, kind: "forbidden" };
    if (!isOrgOwner(role)) return { ok: false, kind: "owner_required" };
    // The purge reaches every member's work, including what is private to
    // them and so invisible to the owner's own database session: as the
    // signed-in user a table delete would remove only what the owner can see
    // and report success, so it goes through the owner-only functions.
    try {
        if (requestsActAsUser()) {
            await purgeAsOwner(db, params.kind, params.orgId, params.userId);
        } else {
            await PURGE[params.kind](db, params.orgId);
        }
    } catch (error) {
        return {
            ok: false,
            kind: "db_error",
            detail:
                error instanceof Error
                    ? error.message
                    : "Failed to delete organization data",
        };
    }

    await recordAudit(db, {
        userId: params.userId,
        userEmail: params.userEmail ?? null,
        action: "org.data.deleted",
        detail: { org_id: params.orgId, kind: params.kind },
    });
    return { ok: true };
}
/**
 * Everything the organization owns. Projects go first because their cascade
 * takes most documents, chats and reviews with them; what is left is content
 * tagged to the organization outside any project.
 */
export async function deleteOrgContent(db: Db, orgId: string): Promise<void> {
    await deleteOrgProjects(db, orgId);
    await deleteOrgSkills(db, orgId);
    await deleteOrgDocuments(db, orgId);
    await deleteOrgTabularReviews(db, orgId);
    await deleteOrgChats(db, orgId);
}
