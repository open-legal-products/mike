import { randomUUID } from "node:crypto";

type Row = Record<string, unknown>;

/**
 * In-memory twins of the connector database functions
 * (migration 20261216_18_rls_connectors.sql), as the trusted caller sees
 * them, for the query fakes the unit tests drive. The access rules
 * themselves are proved against a real stack in rlsConnectors.supabase.test.ts.
 *
 * `table(name)` returns the fake's live array for a table. `failure(key)`
 * lets a fake keep injecting failures by the keys its tests already use
 * (`<table>:<action>` or the function's name). `onWrite` reports each row
 * written or removed.
 */
export function connectorRpc(options: {
    table: (name: string) => Row[];
    failure?: (key: string) => unknown;
    onWrite?: (table: string, action: "insert" | "update" | "delete", row: Row) => void;
}) {
    const { table } = options;
    const now = () => new Date().toISOString();
    const sameOrg = (row: Row, orgId: unknown) => (row.org_id ?? null) === (orgId ?? null);
    const remove = (name: string, keep: (row: Row) => boolean) => {
        const rows = table(name);
        for (let i = rows.length - 1; i >= 0; i--) {
            if (!keep(rows[i])) {
                const [row] = rows.splice(i, 1);
                options.onWrite?.(name, "delete", row);
            }
        }
    };
    const applyPatch = (row: Row, patch: Row) => {
        for (const [key, value] of Object.entries(patch))
            row[key] = key === "updated_at" ? now() : value;
    };
    const matches = (row: Row, match: Row) =>
        Object.entries(match).every(([key, value]) => row[key] === value);

    const handlers: Record<string, [string[], (args: Row) => unknown]> = {
        user_mcp_oauth_tokens_for: [["user_mcp_oauth_tokens:select"], (args) =>
            table("user_mcp_oauth_tokens").filter((row) =>
                (args.p_connector_ids as unknown[]).includes(row.connector_id),
            )],
        save_user_mcp_oauth_token: [["user_mcp_oauth_tokens:upsert", "user_mcp_oauth_tokens:update"], (args) => {
            const rows = table("user_mcp_oauth_tokens");
            let row = rows.find((r) => r.connector_id === args.p_connector_id);
            if (!row) {
                row = {
                    id: randomUUID(),
                    grant_id: randomUUID(),
                    connector_id: args.p_connector_id,
                    created_at: now(),
                };
                rows.push(row);
                options.onWrite?.("user_mcp_oauth_tokens", "insert", row);
            }
            Object.assign(row, args.p_values as Row, { updated_at: now() });
            if (args.p_new_grant === true) row.grant_id = randomUUID();
            options.onWrite?.("user_mcp_oauth_tokens", "update", row);
            return null;
        }],
        delete_user_mcp_oauth_token: [["user_mcp_oauth_tokens:delete"], (args) => {
            remove("user_mcp_oauth_tokens", (row) => row.connector_id !== args.p_connector_id);
            return null;
        }],
        create_user_mcp_oauth_state: [["user_mcp_oauth_states:insert"], (args) => {
            remove(
                "user_mcp_oauth_states",
                (row) => !(row.state_hash === args.p_state_hash && row.user_id === args.p_user_id),
            );
            const row = {
                id: randomUUID(),
                user_id: args.p_user_id,
                connector_id: args.p_connector_id,
                state_hash: args.p_state_hash,
                encrypted_state_config: args.p_encrypted_state_config,
                state_config_iv: args.p_state_config_iv,
                state_config_tag: args.p_state_config_tag,
                expires_at: args.p_expires_at,
                created_at: now(),
            };
            table("user_mcp_oauth_states").push(row);
            options.onWrite?.("user_mcp_oauth_states", "insert", row);
            return null;
        }],
        user_mcp_oauth_state: [["user_mcp_oauth_states:select"], (args) =>
            table("user_mcp_oauth_states").filter(
                (row) =>
                    row.state_hash === args.p_state_hash &&
                    row.user_id === args.p_user_id &&
                    String(row.expires_at) > now(),
            )],
        delete_user_mcp_oauth_state: [["user_mcp_oauth_states:delete"], (args) => {
            remove(
                "user_mcp_oauth_states",
                (row) => !(row.state_hash === args.p_state_hash && row.user_id === args.p_user_id),
            );
            return null;
        }],
        sync_user_mcp_connector_tools: [["user_mcp_connector_tools:upsert"], (args) => {
            const rows = table("user_mcp_connector_tools");
            const tools = args.p_tools as Row[];
            for (const tool of tools) {
                const existing = rows.find(
                    (row) => row.connector_id === args.p_connector_id && row.tool_name === tool.tool_name,
                );
                if (existing) Object.assign(existing, tool);
                else
                    rows.push({
                        id: randomUUID(),
                        enabled: true,
                        ...tool,
                        connector_id: args.p_connector_id,
                    });
            }
            const names = new Set(tools.map((tool) => tool.tool_name));
            remove(
                "user_mcp_connector_tools",
                (row) => row.connector_id !== args.p_connector_id || names.has(row.tool_name),
            );
            return null;
        }],
        record_user_mcp_tool_call: [["user_mcp_tool_audit_logs:insert"], (args) => {
            const row: Row = {
                user_id: args.p_user_id,
                connector_id: args.p_connector_id,
                tool_id: args.p_tool_id,
                tool_name: args.p_tool_name,
                openai_tool_name: args.p_openai_tool_name,
                status: args.p_status,
                duration_ms: args.p_duration_ms,
                result_size_chars: args.p_result_size_chars,
            };
            if (args.p_error_message != null) row.error_message = args.p_error_message;
            table("user_mcp_tool_audit_logs").push(row);
            options.onWrite?.("user_mcp_tool_audit_logs", "insert", row);
            return null;
        }],
        google_drive_grant: [["user_google_drive_tokens:select"], (args) => {
            const rows = table("user_google_drive_tokens").filter(
                (row) => row.user_id === args.p_user_id && sameOrg(row, args.p_org_id),
            );
            if (args.p_record_use === true) for (const row of rows) row.last_used_at = now();
            return rows;
        }],
        update_google_drive_grant: [["user_google_drive_tokens:update"], (args) => {
            const rows = table("user_google_drive_tokens").filter(
                (row) =>
                    row.user_id === args.p_user_id &&
                    sameOrg(row, args.p_org_id) &&
                    matches(row, args.p_match as Row),
            );
            for (const row of rows) {
                applyPatch(row, args.p_patch as Row);
                options.onWrite?.("user_google_drive_tokens", "update", args.p_patch as Row);
            }
            return rows.length > 0;
        }],
        delete_google_drive_grant: [["user_google_drive_tokens:delete"], (args) => {
            const before = table("user_google_drive_tokens").length;
            remove(
                "user_google_drive_tokens",
                (row) =>
                    !(
                        row.user_id === args.p_user_id &&
                        sameOrg(row, args.p_org_id) &&
                        matches(row, args.p_match as Row)
                    ),
            );
            return table("user_google_drive_tokens").length < before;
        }],
        google_workspace_grant: [["user_google_workspace_tokens:select"], (args) => {
            const rows = table("user_google_workspace_tokens").filter(
                (row) =>
                    row.user_id === args.p_user_id &&
                    sameOrg(row, args.p_org_id) &&
                    row.provider === args.p_provider,
            );
            if (args.p_record_use === true) for (const row of rows) row.last_used_at = now();
            return rows;
        }],
        update_google_workspace_grant: [["user_google_workspace_tokens:update"], (args) => {
            const rows = table("user_google_workspace_tokens").filter(
                (row) =>
                    row.user_id === args.p_user_id &&
                    sameOrg(row, args.p_org_id) &&
                    row.provider === args.p_provider &&
                    matches(row, args.p_match as Row),
            );
            for (const row of rows) {
                applyPatch(row, args.p_patch as Row);
                options.onWrite?.("user_google_workspace_tokens", "update", args.p_patch as Row);
            }
            return rows.length > 0;
        }],
        delete_google_workspace_grant: [["user_google_workspace_tokens:delete"], (args) => {
            const before = table("user_google_workspace_tokens").length;
            remove(
                "user_google_workspace_tokens",
                (row) =>
                    !(
                        row.user_id === args.p_user_id &&
                        sameOrg(row, args.p_org_id) &&
                        row.provider === args.p_provider &&
                        row.grant_id === args.p_grant_id
                    ),
            );
            return table("user_google_workspace_tokens").length < before;
        }],
        create_google_oauth_state: [["google_workspace_oauth_states:delete", "google_workspace_oauth_states:insert"], (args) => {
            remove(
                "google_workspace_oauth_states",
                (row) =>
                    !(
                        row.user_id === args.p_user_id &&
                        sameOrg(row, args.p_org_id) &&
                        String(row.expires_at) < now()
                    ),
            );
            const row = {
                id: randomUUID(),
                user_id: args.p_user_id,
                org_id: args.p_org_id ?? null,
                provider: args.p_provider,
                state_hash: args.p_state_hash,
                encrypted_state_config: args.p_encrypted_state_config,
                state_config_iv: args.p_state_config_iv,
                state_config_tag: args.p_state_config_tag,
                expires_at: args.p_expires_at,
            };
            table("google_workspace_oauth_states").push(row);
            options.onWrite?.("google_workspace_oauth_states", "insert", row);
            return null;
        }],
        google_oauth_state: [["google_workspace_oauth_states:select"], (args) =>
            table("google_workspace_oauth_states").filter(
                (row) =>
                    row.state_hash === args.p_state_hash &&
                    row.user_id === args.p_user_id &&
                    row.provider === args.p_provider &&
                    String(row.expires_at) > now(),
            )],
        cancel_google_oauth_state: [["google_workspace_oauth_states:delete"], (args) => {
            remove(
                "google_workspace_oauth_states",
                (row) =>
                    !(
                        row.user_id === args.p_user_id &&
                        sameOrg(row, args.p_org_id) &&
                        row.provider === args.p_provider &&
                        row.state_hash === args.p_state_hash
                    ),
            );
            return null;
        }],
    };

    return {
        handles: (name: string) => name in handlers,
        async call(name: string, args: Row): Promise<{ data: unknown; error: unknown }> {
            const [keys, run] = handlers[name];
            for (const key of [name, ...keys]) {
                const error = options.failure?.(key);
                if (error) return { data: null, error };
            }
            return { data: run(args), error: null };
        },
    };
}
