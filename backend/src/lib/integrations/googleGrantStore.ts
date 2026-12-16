// Google Drive, Gmail and Calendar grants and pending sign-ins, reached only
// through their database functions (migration
// 20261216_18_rls_connectors.sql).
//
// The tables hold a person's encrypted Google tokens, so no request reads or
// writes them directly: each function here calls a security-definer function
// that serves the signed-in caller's own rows in a workspace they can still
// use. The secret-key client calls the same functions as a trusted caller.

import type { Db } from "../supabase";
import type { ConnectorOwner } from "../connectorOwner";

type Row = Record<string, unknown>;

/** The Google service a grant or sign-in belongs to. */
export type GoogleGrantProvider = "google-drive" | "gmail" | "google-calendar";

/** Fields that narrow a grant change to the grant that was read. */
export type GrantMatch = {
    grant_id?: unknown;
    encrypted_access_token?: unknown;
};

function firstRow(data: unknown): Row | null {
    if (Array.isArray(data)) return (data[0] as Row | undefined) ?? null;
    return (data as Row | null) ?? null;
}

/**
 * The owner's grant for this service in their workspace, or null.
 * `recordUse` stamps last_used_at (at most hourly) for a grant about to be
 * used to call Google, which the idle cleanup reads.
 */
export async function loadGoogleGrant(
    db: Db,
    owner: ConnectorOwner,
    provider: GoogleGrantProvider,
    options: { recordUse?: boolean } = {},
): Promise<Row | null> {
    const recordUse = options.recordUse === true;
    const { data, error } =
        provider === "google-drive"
            ? await db.rpc("google_drive_grant", {
                  p_user_id: owner.userId,
                  p_org_id: owner.orgId,
                  p_record_use: recordUse,
              })
            : await db.rpc("google_workspace_grant", {
                  p_user_id: owner.userId,
                  p_org_id: owner.orgId,
                  p_provider: provider,
                  p_record_use: recordUse,
              });
    if (error) throw error;
    return firstRow(data);
}

/**
 * Change the owner's grant: only the keys in `patch` change (`updated_at`
 * present means "now"). `match` narrows it to the grant that was read.
 * Resolves true when a row changed.
 */
export async function updateGoogleGrant(
    db: Db,
    owner: ConnectorOwner,
    provider: GoogleGrantProvider,
    patch: Row,
    match: GrantMatch = {},
): Promise<boolean> {
    const definedMatch = Object.fromEntries(
        Object.entries(match).filter(([, value]) => value !== undefined),
    );
    const { data, error } =
        provider === "google-drive"
            ? await db.rpc("update_google_drive_grant", {
                  p_user_id: owner.userId,
                  p_org_id: owner.orgId,
                  p_patch: patch,
                  p_match: definedMatch,
              })
            : await db.rpc("update_google_workspace_grant", {
                  p_user_id: owner.userId,
                  p_org_id: owner.orgId,
                  p_provider: provider,
                  p_patch: patch,
                  p_match: definedMatch,
              });
    if (error) throw error;
    return data === true;
}

/** Remove a Drive grant Google reported dead: only the one that was tried. */
export async function deleteGoogleDriveGrant(
    db: Db,
    owner: ConnectorOwner,
    match: { grant_id?: unknown; encrypted_refresh_token?: unknown },
): Promise<void> {
    const definedMatch = Object.fromEntries(
        Object.entries(match).filter(([, value]) => value !== undefined),
    );
    const { error } = await db.rpc("delete_google_drive_grant", {
        p_user_id: owner.userId,
        p_org_id: owner.orgId,
        p_match: definedMatch,
    });
    if (error) throw error;
}

/** Remove a Gmail or Calendar grant Google reported dead. */
export async function deleteGoogleWorkspaceGrant(
    db: Db,
    owner: ConnectorOwner,
    provider: GoogleGrantProvider,
    grantId: unknown,
): Promise<void> {
    const { error } = await db.rpc("delete_google_workspace_grant", {
        p_user_id: owner.userId,
        p_org_id: owner.orgId,
        p_provider: provider,
        p_grant_id: grantId,
    });
    if (error) throw error;
}

export type GoogleStateSecret = {
    encrypted_state_config: string;
    state_config_iv: string;
    state_config_tag: string;
};

/**
 * Record a pending sign-in for the owner in their workspace. Clears the
 * owner's expired sign-ins in that workspace first.
 */
export async function createGoogleOAuthState(
    db: Db,
    owner: ConnectorOwner,
    provider: GoogleGrantProvider,
    stateHashValue: string,
    secret: GoogleStateSecret,
    expiresAt: string,
): Promise<void> {
    const { error } = await db.rpc("create_google_oauth_state", {
        p_user_id: owner.userId,
        p_org_id: owner.orgId,
        p_provider: provider,
        p_state_hash: stateHashValue,
        p_encrypted_state_config: secret.encrypted_state_config,
        p_state_config_iv: secret.state_config_iv,
        p_state_config_tag: secret.state_config_tag,
        p_expires_at: expiresAt,
    });
    if (error) throw error;
}

/** `userId`'s own unexpired pending sign-in for this state, or null. */
export async function loadGoogleOAuthState(
    db: Db,
    userId: string,
    provider: GoogleGrantProvider,
    stateHashValue: string,
): Promise<Row | null> {
    const { data, error } = await db.rpc("google_oauth_state", {
        p_user_id: userId,
        p_provider: provider,
        p_state_hash: stateHashValue,
    });
    if (error) throw error;
    return firstRow(data);
}

/** Cancel one of the owner's pending sign-ins; never touches a grant. */
export async function cancelGoogleOAuthState(
    db: Db,
    owner: ConnectorOwner,
    provider: GoogleGrantProvider,
    stateHashValue: string,
): Promise<void> {
    const { error } = await db.rpc("cancel_google_oauth_state", {
        p_user_id: owner.userId,
        p_org_id: owner.orgId,
        p_provider: provider,
        p_state_hash: stateHashValue,
    });
    if (error) throw error;
}

/**
 * The schema predates the integration: the table (PGRST205, 42P01) or one of
 * its functions (PGRST202, 42883) is missing. Not the same as disconnected.
 */
export function isMissingGoogleSchemaError(error: unknown): boolean {
    if (!error || typeof error !== "object") return false;
    const code = (error as { code?: unknown }).code;
    return (
        code === "PGRST205" ||
        code === "42P01" ||
        code === "PGRST202" ||
        code === "42883"
    );
}
