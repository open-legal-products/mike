import type { Row } from "./exportDb.fixture";

// One of everything a person can keep, in Personal and in one organization
// they are a member of. Shared by the export coverage and inventory suites.

export const userId = "u1";
export const email = "u1@example.test";
export const org = "firm";
export const ids = (rows: Row[] | undefined) => (rows ?? []).map((row) => row.id);
export const own = (id: string, fields: Row = {}): Row => ({
    id,
    user_id: userId,
    project_id: null,
    org_id: null,
    archived_at: null,
    created_at: id,
    ...fields,
});

/** One of everything, in Personal and in the organization. */
export function workspaceTables(): Record<string, Row[]> {
    return {
        organizations: [{ id: org, kind: "team" }],
        org_members: [{ id: "membership", org_id: org, user_id: userId, role: "member" }],
        projects: [own("project-personal"), own("project-firm", { org_id: org, visibility: "organization" })],
        project_subfolders: [
            { id: "folder-personal", project_id: "project-personal" },
            { id: "folder-firm", project_id: "project-firm" },
        ],
        project_access_grants: [
            { id: "grant-personal", project_id: "project-personal", email: "colleague@example.test", role: "viewer" },
        ],
        library_folders: [
            own("library-folder-personal", { library_kind: "file" }),
            own("library-folder-firm", { library_kind: "template", org_id: org }),
        ],
        documents: [
            own("library-file", { library_kind: "file", library_folder_id: "library-folder-personal" }),
            own("library-template-firm", { library_kind: "template", org_id: org }),
            own("legacy-library-file", { library_kind: null }),
            own("project-document", { project_id: "project-personal" }),
            own("skill-asset", { library_kind: "skill_asset", skill_id: "skill-personal" }),
        ],
        document_versions: [
            { id: "version-library-file", document_id: "library-file" },
            { id: "version-project-document", document_id: "project-document" },
            { id: "version-skill-asset", document_id: "skill-asset" },
        ],
        document_edits: [{ id: "edit-library-file", document_id: "library-file" }],
        skills: [own("skill-personal"), own("skill-firm", { org_id: org })],
        skill_shares: [
            { id: "skill-share", skill_id: "skill-personal", shared_by_user_id: userId, shared_with_email: "colleague@example.test" },
            { id: "skill-share-with-me", skill_id: "skill-elsewhere", shared_by_user_id: "colleague", shared_with_email: email },
        ],
        quick_actions: [{ id: "quick-action", user_id: userId, skill_id: "skill-personal", sort_order: 0 }],
        default_skill_installations: [{ id: "installation", user_id: userId, installed_at: "1" }],
        hidden_skills: [{ id: "hidden", user_id: userId }],
        chats: [own("chat-personal"), own("chat-firm", { org_id: org })],
        chat_messages: [
            { id: "message-personal", chat_id: "chat-personal" },
            { id: "message-firm", chat_id: "chat-firm" },
        ],
        chat_subagent_runs: [
            { id: "subagent-personal", chat_id: "chat-personal", message_id: "message-personal", transcript: [] },
            { id: "subagent-firm", chat_id: "chat-firm", message_id: "message-firm", transcript: [] },
        ],
        chat_access_grants: [{ id: "chat-grant", chat_id: "chat-personal", email: "colleague@example.test" }],
        word_documents: [own("word-document")],
        word_chats: [own("word-chat", { word_document_id: "word-document" })],
        word_chat_messages: [{ id: "word-message", chat_id: "word-chat" }],
        word_document_edits: [{ id: "word-edit", word_chat_message_id: "word-message" }],
        tabular_reviews: [own("review-personal"), own("review-firm", { org_id: org })],
        tabular_cells: [{ id: "cell-personal", review_id: "review-personal" }],
        tabular_review_rows: [
            { id: "row-personal", review_id: "review-personal", sort_index: 0 },
            { id: "row-firm", review_id: "review-firm", sort_index: 0 },
        ],
        tabular_review_row_sources: [
            { row_id: "row-personal", document_id: "library-file", sort_index: 0 },
            { row_id: "row-personal", document_id: "legacy-library-file", sort_index: 1 },
            { row_id: "row-firm", document_id: "library-template-firm", sort_index: 0 },
        ],
        tabular_review_access_grants: [
            { id: "review-grant", tabular_review_id: "review-personal", email: "colleague@example.test" },
        ],
        playbooks: [
            own("playbook-personal", { visibility: "private", content_json: {} }),
            own("playbook-firm", { org_id: org, visibility: "organization", content_json: {} }),
        ],
        playbook_shares: [
            { id: "playbook-share", playbook_id: "playbook-personal", shared_with_email: "colleague@example.test" },
            { id: "playbook-share-with-me", playbook_id: "playbook-elsewhere", shared_with_email: email },
        ],
        playbook_sources: [
            { id: "playbook-source", playbook_id: "playbook-personal", filename: "guide.docx", extracted_text: "The confidential guidance" },
        ],
        user_mcp_connectors: [
            own("connector-personal", {
                name: "Matters",
                server_url: "https://mcp.example.test",
                encrypted_auth_config: "SECRET-CONFIG",
                auth_config_iv: "SECRET-IV",
                auth_config_tag: "SECRET-TAG",
            }),
            own("connector-firm", { org_id: org, name: "Firm DMS" }),
        ],
        agent_run_schedules: [own("schedule", { name: "Morning", prompt: "Summarise", cron: "0 8 * * 1-5" })],
        agent_runs: [own("run", { chat_id: "chat-personal", source: "schedule", schedule_id: "schedule" })],
        a2a_remote_tasks: [
            own("a2a-task", {
                chat_id: "chat-personal",
                agent_name: "Research",
                remote_task_id: "remote-1",
                status: "waiting",
                push_secret_hash: "SECRET-PUSH-HASH",
            }),
        ],
        a2a_clients: [own("a2a-client", { name: "Planner", token_hash: "SECRET-TOKEN-HASH", token_prefix: "mike_a2a_abc" })],
        user_a2a_agents: [
            own("a2a-agent", {
                name: "Research",
                card_url: "https://agent.example.test/.well-known/agent-card.json",
                encrypted_auth_config: "SECRET-A2A-CONFIG",
                auth_config_iv: "SECRET-A2A-IV",
                auth_config_tag: "SECRET-A2A-TAG",
            }),
        ],
        user_mcp_connector_tools: [
            { id: "connector-tool", connector_id: "connector-personal", tool_name: "search", openai_tool_name: "mcp_search" },
        ],
        user_mcp_tool_audit_logs: [
            { id: "tool-call", user_id: userId, connector_id: "connector-personal", tool_name: "search", status: "error", error_message: "upstream said: SECRET-UPSTREAM" },
        ],
        user_google_workspace_tokens: [
            own("gmail", {
                provider: "gmail",
                account_email: email,
                encrypted_access_token: "SECRET-ACCESS",
                encrypted_refresh_token: "SECRET-REFRESH",
            }),
        ],
        user_google_drive_tokens: [
            own("drive", { account_email: email, encrypted_access_token: "SECRET-DRIVE-ACCESS", encrypted_refresh_token: "SECRET-DRIVE-REFRESH" }),
        ],
        user_courtlistener_connections: [
            own("courtlistener", { enabled: true, encrypted_key: "SECRET-KEY", iv: "SECRET-KEY-IV", auth_tag: "SECRET-KEY-TAG" }),
        ],
        user_profiles: [{ id: "profile", user_id: userId, display_name: "U One" }],
        user_api_keys: [own("api-key", { provider: "openai", encrypted_key: "SECRET-API-KEY" })],
        user_router_models: [own("router-model", { router: "chat", sort_order: 0 })],
        org_invitations: [{ id: "invitation", org_id: org, email }],
        audit_events: [own("audit-event", { action: "export.account" })],
        skill_open_source_submissions: [
            { id: "submission", skill_id: "skill-personal", submitted_by_user_id: userId, submitted_at: "1" },
        ],
        playbook_runs: [own("run-personal", { playbook_id: "playbook-personal", started_at: "1" })],
        playbook_imports: [own("import-personal", { status: "done", started_at: "1" })],
        tabular_review_chats: [own("review-chat", { review_id: "review-personal" })],
        tabular_review_chat_messages: [{ id: "review-chat-message", chat_id: "review-chat" }],
        memory_files: [own("memory", { scope: "user", content: "remember this" })],
        api_key_usage_daily: [
            own("usage-personal", { day: "2026-12-01", model: "m", surface: "chat", requests: 3 }),
            own("usage-firm", { org_id: org, day: "2026-12-01", model: "m", surface: "chat", requests: 5 }),
        ],
    };
}
