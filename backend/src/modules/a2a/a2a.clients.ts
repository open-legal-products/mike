// Incoming A2A clients: other agents a person lets start runs in Mike.
//
// Each client is one bearer token, made in Settings > Automation for one
// workspace (and optionally one project). The token is shown once; only its
// sha256 is stored. Whatever a client starts runs as that person, and every
// question and approval the run reaches waits for that person in Mike: a
// client can start work, never approve it.
import { createHash, randomBytes } from "node:crypto";
import { workspaceFilter } from "../../lib/connectorOwner";
import { failure, ok, type ServiceResult } from "../../lib/serviceResult";
import type { Db } from "../../lib/supabase";
import { accountDeletionPending, checkRunProject, type RunOwner } from "../runs/runs.service";

const TOKEN_PREFIX = "mike_a2a_";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** At most this many clients per person and workspace. */
export const MAX_A2A_CLIENTS_PER_WORKSPACE = 20;

export type A2aClientRow = {
    id: string;
    user_id: string;
    org_id: string | null;
    project_id: string | null;
    name: string;
    token_prefix: string;
    last_used_at: string | null;
    created_at: string;
};

const CLIENT_COLUMNS = "id, user_id, org_id, project_id, name, token_prefix, last_used_at, created_at";

export function hashA2aToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

export async function listA2aClients(db: Db, owner: RunOwner): Promise<ServiceResult<A2aClientRow[]>> {
    const { data, error } = await db
        .from("a2a_clients")
        .select(CLIENT_COLUMNS)
        .eq("user_id", owner.userId)
        .filter(...workspaceFilter(owner))
        .order("created_at", { ascending: true });
    if (error) return { ok: false, kind: "error", error };
    return ok((data ?? []) as A2aClientRow[]);
}

/** Make a client and its token. The token is in this answer only. */
export async function createA2aClient(
    db: Db,
    owner: RunOwner & { userEmail: string | undefined },
    input: { name?: unknown; project_id?: unknown },
): Promise<ServiceResult<A2aClientRow & { token: string }>> {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) return failure("validation", "Name is required.");
    if (name.length > 100) return failure("validation", "Name is too long.");
    let projectId: string | null = null;
    if (input.project_id !== undefined && input.project_id !== null) {
        if (typeof input.project_id !== "string" || !UUID_PATTERN.test(input.project_id))
            return failure("validation", "Project is not valid.");
        projectId = input.project_id;
    }
    const project = await checkRunProject(db, owner, projectId);
    if (!project.ok) return project;
    const existing = await listA2aClients(db, owner);
    if (!existing.ok) return existing;
    if (existing.data.length >= MAX_A2A_CLIENTS_PER_WORKSPACE)
        return failure(
            "conflict",
            `A workspace can have at most ${MAX_A2A_CLIENTS_PER_WORKSPACE} incoming agents.`,
            "a2a_client_limit_reached",
        );
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const { data, error } = await db
        .from("a2a_clients")
        .insert({
            user_id: owner.userId,
            org_id: owner.orgId,
            project_id: projectId,
            name,
            token_hash: hashA2aToken(token),
            token_prefix: token.slice(0, TOKEN_PREFIX.length + 6),
        })
        .select(CLIENT_COLUMNS)
        .single();
    if (error) return { ok: false, kind: "error", error };
    return ok({ ...(data as A2aClientRow), token });
}

export async function deleteA2aClient(db: Db, owner: RunOwner, id: string): Promise<ServiceResult<null>> {
    if (!UUID_PATTERN.test(id)) return failure("not_found", "Agent not found");
    const { data, error } = await db
        .from("a2a_clients")
        .delete()
        .eq("id", id)
        .eq("user_id", owner.userId)
        .filter(...workspaceFilter(owner))
        .select("id");
    if (error) return { ok: false, kind: "error", error };
    if (!data?.length) return failure("not_found", "Agent not found");
    return ok(null);
}

/**
 * The client a bearer token belongs to, or null. A token that is not one of
 * ours is not looked up at all.
 */
export async function authenticateA2aClient(db: Db, authorization: unknown): Promise<A2aClientRow | null> {
    if (typeof authorization !== "string") return null;
    const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
    const token = match?.[1];
    if (!token || !token.startsWith(TOKEN_PREFIX) || token.length > 200) return null;
    const { data, error } = await db
        .from("a2a_clients")
        .select(CLIENT_COLUMNS)
        .eq("token_hash", hashA2aToken(token))
        .maybeSingle();
    if (error) throw error;
    if (!data) return null;
    // An account being deleted is refused, as signing in to it is.
    if (await accountDeletionPending(db, data.user_id as string)) return null;
    // Bookkeeping for the settings list; a failure here refuses nothing.
    await db.from("a2a_clients").update({ last_used_at: new Date().toISOString() }).eq("id", data.id);
    return data as A2aClientRow;
}
