// The closed MCP tables, reached only through their database functions
// (migration 20261216_18_rls_connectors.sql).
//
// OAuth tokens and pending sign-ins hold a person's third-party credentials,
// so no request reads or writes those tables directly: each function here
// calls a security-definer function that serves the signed-in caller's own
// connectors only. The tool cache and the audit ledger are written the same
// way, so a person can neither rewrite a tool's classification nor edit what
// the ledger recorded. The worker's secret-key client calls the same
// functions as a trusted caller.

import type { Db, OAuthTokenRow, ToolCacheRow } from "./types";

/** Columns of user_mcp_oauth_tokens that save_user_mcp_oauth_token writes. */
export type OAuthTokenValues = Partial<
    Pick<
        OAuthTokenRow,
        | "encrypted_access_token"
        | "access_token_iv"
        | "access_token_tag"
        | "encrypted_refresh_token"
        | "refresh_token_iv"
        | "refresh_token_tag"
        | "token_type"
        | "scope"
        | "expires_at"
        | "authorization_server"
        | "token_endpoint"
        | "client_id"
        | "encrypted_client_secret"
        | "client_secret_iv"
        | "client_secret_tag"
        | "resource"
    >
>;

/** The token rows of these connectors that the caller may use. */
export async function loadOAuthTokens(
    connectorIds: string[],
    db: Db,
): Promise<OAuthTokenRow[]> {
    if (!connectorIds.length) return [];
    const { data, error } = await db.rpc("user_mcp_oauth_tokens_for", {
        p_connector_ids: connectorIds,
    });
    if (error) throw error;
    return (Array.isArray(data) ? data : []) as OAuthTokenRow[];
}

/**
 * Create or change a connector's token row: only the columns in `values`
 * change. `newGrant` starts a new grant id, which invalidates write
 * approvals reviewed against the previous one.
 */
export async function saveOAuthTokenValues(
    connectorId: string,
    values: OAuthTokenValues,
    db: Db,
    options: { newGrant?: boolean } = {},
): Promise<void> {
    const { error } = await db.rpc("save_user_mcp_oauth_token", {
        p_connector_id: connectorId,
        p_values: values,
        p_new_grant: options.newGrant === true,
    });
    if (error) throw error;
}

export async function deleteOAuthToken(connectorId: string, db: Db): Promise<void> {
    const { error } = await db.rpc("delete_user_mcp_oauth_token", {
        p_connector_id: connectorId,
    });
    if (error) throw error;
}

export type OAuthStateRow = {
    id: string;
    user_id: string;
    connector_id: string;
    encrypted_state_config: string;
    state_config_iv: string;
    state_config_tag: string;
    expires_at: string;
};

/** Record a pending sign-in for `userId`, replacing one with the same state. */
export async function createOAuthState(
    db: Db,
    row: Omit<OAuthStateRow, "id">,
    stateHashValue: string,
): Promise<void> {
    const { error } = await db.rpc("create_user_mcp_oauth_state", {
        p_user_id: row.user_id,
        p_connector_id: row.connector_id,
        p_state_hash: stateHashValue,
        p_encrypted_state_config: row.encrypted_state_config,
        p_state_config_iv: row.state_config_iv,
        p_state_config_tag: row.state_config_tag,
        p_expires_at: row.expires_at,
    });
    if (error) throw error;
}

/** `userId`'s own unexpired pending sign-in for this state, or null. */
export async function loadOAuthState(
    db: Db,
    userId: string,
    stateHashValue: string,
): Promise<OAuthStateRow | null> {
    const { data, error } = await db.rpc("user_mcp_oauth_state", {
        p_user_id: userId,
        p_state_hash: stateHashValue,
    });
    if (error) throw error;
    const rows = (Array.isArray(data) ? data : data ? [data] : []) as OAuthStateRow[];
    return rows[0] ?? null;
}

export async function deleteOAuthState(
    db: Db,
    userId: string,
    stateHashValue: string,
): Promise<void> {
    const { error } = await db.rpc("delete_user_mcp_oauth_state", {
        p_user_id: userId,
        p_state_hash: stateHashValue,
    });
    if (error) throw error;
}

export type ToolSyncRow = Pick<
    ToolCacheRow,
    | "tool_name"
    | "openai_tool_name"
    | "title"
    | "description"
    | "input_schema"
    | "output_schema"
    | "annotations"
    | "requires_confirmation"
    | "last_seen_at"
>;

/**
 * Replace a connector's cached tools with the server's list: each tool is
 * upserted by name (keeping its on/off switch) and every other is removed.
 */
export async function syncConnectorTools(
    db: Db,
    userId: string,
    connectorId: string,
    tools: ToolSyncRow[],
): Promise<void> {
    const { error } = await db.rpc("sync_user_mcp_connector_tools", {
        p_user_id: userId,
        p_connector_id: connectorId,
        p_tools: tools,
    });
    if (error) throw error;
}

export type ToolCallAuditRow = {
    user_id: string;
    connector_id: string;
    tool_id: string;
    tool_name: string;
    openai_tool_name: string;
    status: "ok" | "error";
    error_message?: string;
    duration_ms: number;
    result_size_chars: number;
};

/** Append one row to the person's tool-call ledger. */
export async function recordToolCall(
    db: Db,
    row: ToolCallAuditRow,
): Promise<{ error: unknown }> {
    const { error } = await db.rpc("record_user_mcp_tool_call", {
        p_user_id: row.user_id,
        p_connector_id: row.connector_id,
        p_tool_id: row.tool_id,
        p_tool_name: row.tool_name,
        p_openai_tool_name: row.openai_tool_name,
        p_status: row.status,
        p_error_message: row.error_message ?? null,
        p_duration_ms: row.duration_ms,
        p_result_size_chars: row.result_size_chars,
    });
    return { error };
}
