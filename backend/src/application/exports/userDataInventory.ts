// Everything a person keeps in Mike, table by table: which export carries
// it, what deletes it, and why anything is left out.
//
// Settings > Privacy & Data promises that whatever a person owns can be
// exported and deleted. This is the list that promise is checked against:
// userDataInventory.test.ts reads backend/schema.sql and fails when a table
// that holds a person's data (a user column, or a foreign key to a table
// that does) is not classified here, so a new table cannot slip past the
// exports and deletes unnoticed.
import type { InventoryEntry } from "./userDataInventory.types";

export type { InventoryDelete, InventoryEntry, InventoryExport } from "./userDataInventory.types";

const ACCOUNT_SETTING =
    "an account setting: Delete all data keeps the account and its settings, and deleting the account erases it";
const ORGANIZATION_SETTING =
    "the organization's setting, made by its owners; it is not the member's data";
const TRANSIENT =
    "short-lived state that expires on its own (and is erased with the account)";
const CREDENTIAL = "a credential: exporting it would hand out access";

export const USER_DATA_INVENTORY: InventoryEntry[] = [
    // Account
    {
        table: "public.user_profiles",
        exported: { in: ["account"] },
        deleted: { kept: ACCOUNT_SETTING },
    },
    {
        table: "public.auth_handoff_tickets",
        exported: { excluded: `sign-in hand-off tickets: ${CREDENTIAL}` },
        deleted: { kept: TRANSIENT },
    },
    {
        table: "public.organizations",
        exported: { in: ["account"] },
        deleted: { kept: "an organization outlives its creator; its owners delete it" },
    },
    {
        table: "public.org_members",
        exported: { in: ["account"] },
        deleted: { kept: "memberships stay: Delete all data keeps the account; leaving the organization removes it" },
    },
    {
        table: "public.org_invitations",
        exported: { in: ["account"] },
        deleted: { kept: "the organization's record of whom it invited" },
    },
    {
        table: "public.org_api_keys",
        exported: { excluded: ORGANIZATION_SETTING },
        deleted: { kept: ORGANIZATION_SETTING },
    },
    {
        table: "public.org_logos",
        exported: { excluded: ORGANIZATION_SETTING },
        deleted: { kept: ORGANIZATION_SETTING },
    },
    {
        table: "public.org_router_models",
        exported: { excluded: ORGANIZATION_SETTING },
        deleted: { kept: ORGANIZATION_SETTING },
    },
    {
        table: "public.org_departure_archives",
        exported: { excluded: "the organization's record of items a departed member left behind" },
        deleted: { kept: "the organization's record; it expires after 30 days" },
    },
    {
        table: "public.org_departure_events",
        exported: { excluded: "the organization's record of members leaving" },
        deleted: { kept: "the organization's record" },
    },
    {
        table: "public.org_private_content_access",
        exported: { excluded: "the organization's record of an owner opening a member's private item" },
        deleted: { kept: "the organization's access record; removed with the membership" },
    },
    {
        table: "public.audit_events",
        exported: { in: ["account"] },
        deleted: { kept: "the audit trail: organizations and security reviews rely on it; deleting the account erases personal history and keeps an organization's events with their actor" },
    },
    // Model and connector settings
    {
        table: "public.user_api_keys",
        exported: { in: ["account"], secretColumns: ["encrypted_key", "iv", "auth_tag"] },
        deleted: { kept: ACCOUNT_SETTING },
    },
    {
        table: "public.user_router_models",
        exported: { in: ["account"] },
        deleted: { kept: ACCOUNT_SETTING },
    },
    {
        table: "public.api_key_usage_daily",
        exported: { in: ["account"] },
        deleted: { kept: "usage metering, kept for usage limits; erased with the account" },
    },
    {
        table: "public.api_key_usage_batches",
        exported: { excluded: "metering bookkeeping (which usage batches were counted); no content" },
        deleted: { kept: "metering bookkeeping, kept for usage limits; no content" },
    },
    {
        table: "public.user_mcp_connectors",
        exported: {
            in: ["account"],
            secretColumns: ["encrypted_auth_config", "auth_config_iv", "auth_config_tag"],
        },
        deleted: { kept: ACCOUNT_SETTING },
    },
    // Automation
    {
        table: "public.agent_run_schedules",
        exported: { in: ["account"] },
        deleted: { kept: ACCOUNT_SETTING },
    },
    {
        table: "public.agent_runs",
        exported: { in: ["account"] },
        deleted: { cascadeFrom: "public.chats" },
    },
    {
        table: "public.a2a_remote_tasks",
        exported: { in: ["account"], secretColumns: ["push_secret_hash"] },
        deleted: { cascadeFrom: "public.chats" },
    },
    {
        table: "public.a2a_clients",
        exported: { in: ["account"], secretColumns: ["token_hash"] },
        deleted: { kept: ACCOUNT_SETTING },
    },
    {
        table: "public.user_a2a_agents",
        exported: {
            in: ["account"],
            secretColumns: ["encrypted_auth_config", "auth_config_iv", "auth_config_tag"],
        },
        deleted: { kept: ACCOUNT_SETTING },
    },
    {
        table: "public.user_a2a_agent_oauth",
        exported: { excluded: `remote agent sign-ins: ${CREDENTIAL}` },
        deleted: { cascadeFrom: "public.user_a2a_agents" },
    },
    {
        table: "public.a2a_oauth_states",
        exported: { excluded: `remote agent sign-in state: ${CREDENTIAL}` },
        deleted: { kept: TRANSIENT },
    },
    {
        table: "public.user_mcp_oauth_tokens",
        exported: { excluded: `connector OAuth tokens: ${CREDENTIAL}` },
        deleted: { cascadeFrom: "public.user_mcp_connectors" },
    },
    {
        table: "public.user_mcp_oauth_states",
        exported: { excluded: `connector sign-in state: ${CREDENTIAL}` },
        deleted: { kept: TRANSIENT },
    },
    {
        table: "public.user_mcp_connector_tools",
        exported: { in: ["account"] },
        deleted: { cascadeFrom: "public.user_mcp_connectors" },
    },
    {
        table: "public.user_mcp_tool_audit_logs",
        exported: { in: ["account"], secretColumns: ["error_message"] },
        deleted: { kept: "the log of calls made through the account's connectors; erased with the account" },
    },
    {
        table: "public.user_google_workspace_tokens",
        exported: {
            in: ["account"],
            secretColumns: ["encrypted_access_token", "encrypted_refresh_token"],
        },
        deleted: { kept: ACCOUNT_SETTING },
    },
    {
        table: "public.user_google_drive_tokens",
        exported: {
            in: ["account"],
            secretColumns: [
                "encrypted_access_token",
                "access_token_iv",
                "access_token_tag",
                "encrypted_refresh_token",
                "refresh_token_iv",
                "refresh_token_tag",
            ],
        },
        deleted: { kept: ACCOUNT_SETTING },
    },
    {
        table: "public.google_workspace_oauth_states",
        exported: { excluded: `Google sign-in state: ${CREDENTIAL}` },
        deleted: { kept: TRANSIENT },
    },
    {
        table: "public.user_courtlistener_connections",
        exported: { in: ["account"], secretColumns: ["encrypted_key", "iv", "auth_tag"] },
        deleted: { kept: ACCOUNT_SETTING },
    },
    // Projects and documents
    {
        table: "public.projects",
        exported: { in: ["projects", "account"] },
        deleted: { by: ["projects", "data"] },
    },
    {
        table: "public.project_subfolders",
        exported: { in: ["projects", "account"] },
        deleted: { cascadeFrom: "public.projects" },
    },
    {
        table: "public.project_access_grants",
        exported: { in: ["projects", "account"] },
        deleted: { cascadeFrom: "public.projects" },
    },
    {
        table: "public.project_org_access_overrides",
        exported: { excluded: ORGANIZATION_SETTING },
        deleted: { cascadeFrom: "public.projects" },
    },
    {
        table: "public.library_folders",
        exported: { in: ["library", "account"] },
        deleted: { by: ["library", "data"] },
    },
    {
        table: "public.documents",
        exported: { in: ["projects", "library", "skills", "account"] },
        deleted: { by: ["projects", "library", "skills", "data"] },
    },
    {
        table: "public.document_versions",
        exported: { in: ["projects", "library", "skills", "account"] },
        deleted: { cascadeFrom: "public.documents" },
        files: {
            storage_path: true,
            pdf_storage_path: "a PDF rendition Mike made of the file, which is exported itself",
        },
    },
    {
        table: "public.document_edits",
        exported: { in: ["projects", "library", "skills", "account"] },
        deleted: { cascadeFrom: "public.documents" },
    },
    {
        table: "public.document_version_texts",
        exported: { excluded: "text Mike extracted from a version, which is exported itself" },
        deleted: { cascadeFrom: "public.document_versions" },
    },
    {
        table: "public.upload_sessions",
        exported: { excluded: "an upload in progress; what it uploads is exported as a document" },
        deleted: { kept: `${TRANSIENT}; the upload cleanup removes its staged files` },
    },
    {
        table: "public.upload_session_files",
        exported: { excluded: "an upload in progress; what it uploads is exported as a document" },
        deleted: { cascadeFrom: "public.upload_sessions" },
    },
    {
        table: "public.upload_processing_jobs",
        exported: { excluded: "an upload in progress; what it uploads is exported as a document" },
        deleted: { kept: TRANSIENT },
    },
    // Skills
    {
        table: "public.skills",
        exported: { in: ["skills", "account"] },
        deleted: { by: ["skills", "data"] },
    },
    {
        table: "public.skill_shares",
        exported: { in: ["skills", "account"] },
        deleted: { cascadeFrom: "public.skills" },
    },
    {
        table: "public.skill_org_access_overrides",
        exported: { excluded: ORGANIZATION_SETTING },
        deleted: { cascadeFrom: "public.skills" },
    },
    {
        table: "public.quick_actions",
        exported: { in: ["skills", "account"] },
        deleted: { cascadeFrom: "public.skills" },
    },
    {
        table: "public.default_skill_installations",
        exported: { in: ["skills", "account"] },
        deleted: { kept: ACCOUNT_SETTING },
    },
    {
        table: "public.hidden_skills",
        exported: { in: ["skills", "account"] },
        deleted: { kept: ACCOUNT_SETTING },
    },
    {
        table: "public.skill_open_source_submissions",
        exported: { in: ["skills", "account"] },
        deleted: { kept: "a submission to the public skill catalogue that its maintainers review; erased with the account" },
    },
    // Chats
    {
        table: "public.chats",
        exported: { in: ["chats", "account"] },
        deleted: { by: ["chats", "projects", "data"] },
    },
    {
        table: "public.chat_messages",
        exported: { in: ["chats", "account"] },
        deleted: { cascadeFrom: "public.chats" },
    },
    {
        table: "public.chat_subagent_runs",
        exported: { in: ["chats", "account"] },
        deleted: { cascadeFrom: "public.chats" },
    },
    {
        table: "public.chat_access_grants",
        exported: { in: ["chats", "account"] },
        deleted: { cascadeFrom: "public.chats" },
    },
    {
        table: "public.word_documents",
        exported: { in: ["chats", "account"] },
        // Removing one in a bulk delete would race the add-in starting a chat
        // on it, and its cascade would take that chat; it goes with the account.
        deleted: { kept: "only links a document open in Word to its chats, and holds none of its content" },
    },
    {
        table: "public.word_chats",
        exported: { in: ["chats", "account"] },
        deleted: { by: ["chats", "data"] },
    },
    {
        table: "public.word_chat_messages",
        exported: { in: ["chats", "account"] },
        deleted: { cascadeFrom: "public.word_chats" },
    },
    {
        table: "public.word_document_edits",
        exported: { in: ["chats", "account"] },
        deleted: { cascadeFrom: "public.word_chat_messages" },
    },
    // Tabular reviews
    {
        table: "public.tabular_reviews",
        exported: { in: ["tabular-reviews", "account"] },
        deleted: { by: ["tabular-reviews", "projects", "data"] },
    },
    {
        table: "public.tabular_review_rows",
        exported: { in: ["tabular-reviews", "account"] },
        deleted: { cascadeFrom: "public.tabular_reviews" },
    },
    {
        table: "public.tabular_review_row_sources",
        exported: { in: ["tabular-reviews", "account"] },
        deleted: { cascadeFrom: "public.tabular_review_rows" },
    },
    {
        table: "public.tabular_cells",
        exported: { in: ["tabular-reviews", "account"] },
        deleted: { cascadeFrom: "public.tabular_reviews" },
    },
    {
        table: "public.tabular_review_access_grants",
        exported: { in: ["tabular-reviews", "account"] },
        deleted: { cascadeFrom: "public.tabular_reviews" },
    },
    {
        table: "public.tabular_review_chats",
        exported: { in: ["chats", "tabular-reviews", "account"] },
        deleted: { by: ["chats", "tabular-reviews", "projects", "data"] },
    },
    {
        table: "public.tabular_review_chat_messages",
        exported: { in: ["chats", "tabular-reviews", "account"] },
        deleted: { cascadeFrom: "public.tabular_review_chats" },
    },
    {
        table: "public.tabular_review_legacy_shares",
        exported: {
            excluded:
                "the operator's record of the shares an upgrade archived (20260917_01); no feature reads it",
        },
        deleted: {
            kept: "it deliberately has no foreign key, so the record outlives the review it describes",
        },
    },
    // Playbooks
    {
        table: "public.playbooks",
        exported: { in: ["playbooks", "account"] },
        deleted: { by: ["playbooks", "data"] },
        files: { source_storage_key: true },
    },
    {
        table: "public.playbook_runs",
        exported: { in: ["playbooks", "account"] },
        deleted: { by: ["playbooks", "data"] },
    },
    {
        table: "public.playbook_imports",
        exported: { in: ["playbooks", "account"] },
        deleted: { by: ["playbooks", "data"] },
    },
    {
        table: "public.playbook_sources",
        exported: { in: ["playbooks", "account"], secretColumns: ["extracted_text"] },
        deleted: { cascadeFrom: "public.playbooks" },
        files: { storage_key: true },
    },
    {
        table: "public.playbook_shares",
        exported: { in: ["playbooks", "account"] },
        deleted: { cascadeFrom: "public.playbooks" },
    },
    {
        table: "public.playbook_org_access_overrides",
        exported: { excluded: ORGANIZATION_SETTING },
        deleted: { cascadeFrom: "public.playbooks" },
    },
    // Memory
    {
        table: "public.memory_files",
        exported: { in: ["memory-zip", "account"] },
        deleted: { by: ["memory", "data"] },
    },
    {
        table: "public.memory_consolidation_states",
        exported: { excluded: "the memory curator's bookkeeping (generations and status); no content" },
        deleted: { kept: "the curator's bookkeeping; erased with the account" },
    },
    {
        table: "public.memory_conversation_activity",
        exported: { excluded: "the memory curator's bookkeeping (generations and status); no content" },
        deleted: { kept: "the curator's bookkeeping; its user columns are cleared with the account" },
    },
    {
        table: "public.memory_conversation_turn_leases",
        exported: { excluded: "the memory curator's bookkeeping (generations and status); no content" },
        deleted: { kept: TRANSIENT },
    },
    {
        table: "public.memory_consolidation_results",
        exported: { excluded: "the memory curator's bookkeeping (generations and status); no content" },
        deleted: { cascadeFrom: "public.memory_files" },
    },
    // Exports
    {
        table: "public.db_jobs",
        exported: {
            excluded:
                "the job queue; an export.build row points at an export artifact, which is a copy of data exported here",
        },
        deleted: { by: ["chats", "projects", "library", "tabular-reviews", "playbooks", "skills", "memory", "data"] },
    },
];

export function inventoryEntry(table: string): InventoryEntry | undefined {
    return USER_DATA_INVENTORY.find((entry) => entry.table === table);
}
