import { beforeAll, expect, it } from "vitest";
import inventory from "../../../../../tools/db-surface-inventory.json";
import { comparison } from "./stack/compare";
import { email, id } from "./stack/seed";
import { describeStack } from "./stack/stack";

const user = (row: number) => id("users", row);
const org = (row: number) => id("organizations", row);
const later = "2099-01-01T00:00:00.000Z";
const soon = new Date(Date.now() + 20 * 60_000).toISOString();
const hex = (digit: string, length: number) => digit.repeat(length);
const me = { p_user_id: user(1), p_user_email: email(1) };
const page = { p_limit: 50, p_offset: 0 };
const actor = { p_org_id: org(1), p_actor_id: user(1) };
const turn = { p_surface: "chat", p_conversation_id: id("chats", 1) };
const review = { target_review_id: id("tabular_reviews", 1), target_generation_id: id("generation", 1) };
const upload = { target_session_id: id("new_upload", 1) };
const tokens = {
  account_email: email(1), account_id: "account", encrypted_access_token: "a", access_token_iv: "b", access_token_tag: "c",
  encrypted_refresh_token: "d", refresh_token_iv: "e", refresh_token_tag: "f", scope: "drive", expires_at: later,
};

/** What the seed leaves in a state the functions refuse to work from, or find nothing in. */
const PREPARE = `
  update public.chat_messages set role = 'assistant', author_user_id = '${user(1)}', citations = null,
    content = '[{"type": "ask_inputs", "event_id": "ask-1"}]' where id = '${id("chat_messages", 1)}';
  update public.tabular_reviews set columns_config = '[{"index": 0, "name": "One"}]';
  update public.skills set type = 'assistant';
  update public.documents set project_id = null, library_kind = 'file' where id = '${id("documents", 2)}';
  update public.document_version_texts set extractor_version = 1;
  update public.document_version_texts set status = 'failed', text_content = null, source_sha256 = null
    where version_id = '${id("document_versions", 2)}';
  update public.upload_session_files set status = 'uploaded' where id = '${id("upload_session_files", 2)}';
  update public.org_departure_archives set expires_at = '2099-01-01' where id = '${id("org_departure_archives", 1)}';
  update public.organizations set purge_after = '2026-02-02' where id = '${org(3)}';
  insert into public.chats (id, user_id, title) values ('${id("chats", 7)}', '${user(1)}', 'Personal');
  insert into public.projects (id, user_id, name, org_id) values
    ('${id("projects", 7)}', '${user(1)}', 'Personal', null), ('${id("projects", 8)}', '${user(3)}', 'Left behind', '${org(2)}');
  insert into public.google_workspace_oauth_states
    (user_id, org_id, provider, state_hash, encrypted_state_config, state_config_iv, state_config_tag, expires_at)
    values ('${user(1)}', '${org(1)}', 'google-drive', 'drive', 'a', 'b', 'c', '2099-01-01'),
           ('${user(1)}', '${org(1)}', 'gmail', 'gmail', 'a', 'b', 'c', '2099-01-01');
  insert into public.db_jobs (id, kind, payload, dedupe_key) values ('${id("db_jobs", 7)}', 'seed.cancel', '{}', 'a,"b"')`;

/**
 * In order: each starts from the rows the ones before it left. Both overloads
 * of a function are called where there are two. Every call succeeds, since two
 * equal refusals would prove little; refusals are in the conformance suite.
 */
const CALLS: [name: string, args?: Record<string, unknown>][] = [
  ["document_lifecycle_version"],
  ["get_chats_overview", { ...me, ...page, p_workspace: "personal" }],
  ["get_chats_overview", { ...me, ...page, p_workspace: org(1), p_before_updated_at: later, p_before_id: id("chats", 9) }],
  ["get_projects_overview", me],
  ["get_projects_overview", { ...me, ...page, p_scope: "all", p_search_term: null, p_sort_key: "name", p_sort_direction: "asc", p_practice: null, p_owner_user_id: null, p_workspace: org(1), p_participating_only: false }],
  ["get_project_summaries", { ...me, ...page, p_workspace: org(1) }],
  ["get_project_filter_options", { ...me, p_workspace: org(1) }],
  ["get_project_ids_overview", { ...me, ...page, p_scope: "all", p_search_term: null, p_practice: null, p_owner_user_id: null, p_workspace: org(1) }],
  ["search_project_directory", { ...me, ...page, p_search_term: "name", p_workspace: org(1) }],
  ["get_skills_overview", { ...me, p_type: "assistant" }],
  ["get_skills_overview", { ...me, ...page, p_type: null, p_scope: "all", p_search_term: null, p_sort_key: "created", p_sort_direction: "desc", p_practice: null, p_language: null, p_jurisdiction: null, p_workspace: org(1) }],
  ["get_skill_ids_overview", { ...me, ...page, p_type: null, p_scope: "all", p_search_term: null, p_practice: null, p_language: null, p_jurisdiction: null, p_workspace: org(1) }],
  ["get_skill_filter_options", { ...me, p_type: null, p_scope: "all", p_workspace: org(1) }],
  ["get_tabular_reviews_overview", { ...me, p_project_id: null }],
  ["get_tabular_reviews_overview", { ...me, ...page, p_project_id: null, p_scope: "all", p_search_term: null, p_sort_key: "created", p_sort_direction: "desc", p_workspace: org(1), p_owner_user_id: null }],
  ["get_tabular_review_ids_overview", { ...me, ...page, p_project_id: null, p_scope: "all", p_search_term: null, p_workspace: org(1), p_owner_user_id: null }],
  ["get_tabular_review_history_status", { ...me, p_review_ids: [id("tabular_reviews", 1), id("tabular_reviews", 2)] }],
  ["get_library_filter_options", { p_user_id: user(2), p_library_kind: "file", p_workspace: org(2) }],
  ["get_library_document_ids", { p_user_id: user(2), p_library_kind: "file", p_search_term: null, p_file_type: null, ...page, p_workspace: org(2) }],
  ["search_library_documents", { p_user_id: user(2), p_library_kind: "file", ...page, p_search_term: "", p_file_type: null, p_sort_key: "name", p_sort_direction: "asc", p_workspace: org(2) }],
  ["organization_audit_events_page", { ...actor, p_actor_email: email(1), p_filter: { username_pattern: undefined }, p_sort_by: "created_at", p_sort_direction: "desc", ...page }],
  ["organization_audit_actors", { ...actor, p_search: "", ...page }],
  ["org_members_by_email", { p_org_id: org(1), p_emails: [email(1), 'a,"b"@example.test'] }],
  ["org_members_departure_items", { p_org_id: org(1), p_user_ids: [user(1), user(2)] }],
  ["org_default_departure_successor", { p_org_id: org(1), p_departing: [user(2)] }],
  ["org_item_is_ownerless", { p_kind: "project", p_item_id: id("projects", 8) }],
  ["ownerless_org_item_ids", { p_org_ids: [org(1), org(2)] }],
  ["org_private_access_role", { p_org_id: org(1), p_kind: "project", p_item_id: id("projects", 1), p_user_id: user(1) }],
  ["org_private_document_access", { p_org_id: org(1), p_document_id: id("documents", 1), p_user_id: user(1) }],
  ["list_org_private_content_access", { p_org_ids: [org(1)], p_user_id: user(1), p_offset: 0 }],
  ["list_org_departure_archives", { ...actor, ...page }],
  ["list_org_departure_work", { ...actor, p_limit: 50 }],
  ["document_text_access", { p_document_id: id("documents", 1), ...me }],
  ["read_document_text", { ...me, p_document_id: id("documents", 1), p_version_id: id("document_versions", 1) }],
  ["find_document_text", { ...me, p_workspace: org(1), p_scope: "document", p_query: "text_content", p_project_id: null, p_document_id: id("documents", 1), p_version_id: id("document_versions", 1), p_limit: 5, p_offset: 0 }],
  ["document_cache_writer_active", { p_version_ids: [id("document_versions", 1)] }],
  ["document_cleanup_referenced_keys", { p_keys: ["storage_path 1: \"q\" 'a' \\ % é 漢 😀, (x)", "nobody"] }],
  ["set_org_private_content_permission", { ...actor, p_target_id: user(3), p_enabled: true }],
  ["list_org_private_content", { p_org_id: org(1), p_actor_id: user(3), ...page, p_search: "" }],
  ["open_org_private_content", { p_org_id: org(1), p_actor_id: user(3), p_kind: "project", p_item_id: id("projects", 1) }],
  ["close_org_private_content", { p_org_id: org(1), p_actor_id: user(3), p_kind: "project", p_item_id: id("projects", 1) }],
  ["create_project_with_memory", { p_user_id: user(1), p_name: "With memory", p_cm_number: null, p_practice: null, p_org_id: org(1), p_memory_enabled: true }],
  ["resolve_project_folder_path", { target_project_id: id("projects", 1), target_user_id: user(1), base_folder_id: null, path_segments: ["One", "Two, \"b\""], conflict_resolution: "rename" }],
  ["resolve_library_folder_path", { target_user_id: user(1), target_library_kind: "file", base_folder_id: null, path_segments: ["One", "Two"], conflict_resolution: "error", target_org_id: org(1) }],
  ["merge_user_response_style", { p_user_id: user(1), p_patch: { tone: "plain" } }],
  ["merge_user_web_search", { p_user_id: user(1), p_patch: { enabled: true } }],
  ["sync_user_password_set", { p_user_id: user(1) }],
  ["replace_user_router_models", { target_user_id: user(1), target_router: "openrouter", target_model_ids: ["a/b", "c/d"] }],
  ["replace_org_router_models", { target_org_id: org(1), target_router: "openrouter", target_model_ids: ["a/b"] }],
  ["record_api_key_usage", { p_batch_id: id("usage", 1), p_rows: [{ user_id: user(1), org_id: org(1), day: "2026-01-09", model: "m", provider: "p", key_source: "user", surface: "chat", requests: 1, input_tokens: 2, output_tokens: 3, cache_read_tokens: 4, cache_write_tokens: 5 }] }],
  ["replace_mike_skills", { p_source_commit: hex("a", 40), p_skills: [{ skill_key: "one", distribution: "default", title: "One", type: "assistant", prompt_md: "Do it", jurisdictions: ["US"], content_hash: hex("b", 64), assets: [{ filename: "a.docx", file_type: "docx", storage_path: "s/a", size_bytes: 1, content_hash: hex("c", 64) }] }] }],
  ["install_missing_default_skills", { p_user_id: user(3) }],
  ["install_missing_default_skills", { p_user_id: user(3), p_defaults: [{ default_key: "mine", title: "Mine", type: "assistant", prompt_md: "x" }] }],
  ["ensure_user_memory_file", { p_user_id: user(1), p_org_id: org(1) }],
  ["write_memory_file", { p_memory_file_id: id("memory_files", 1), p_expected_revision: 9007199254740001, p_expected_epoch: 9007199254740001, p_content: "remember", p_content_sha256: hex("d", 64), p_size_bytes: 8, p_source: "manual", p_updated_by: user(1) }],
  ["wipe_memory_file", { p_memory_file_id: id("memory_files", 1), p_enabled: true, p_updated_by: user(1), p_source: "wipe" }],
  ["wipe_memory_files", { p_ids: [id("memory_files", 1), id("memory_files", 2)], p_enabled: false, p_updated_by: user(1), p_source: "wipe" }],
  ["enable_memory_file", { p_memory_file_id: id("memory_files", 1), p_updated_by: user(1) }],
  ["begin_memory_conversation_turn", { ...turn, p_actor_user_id: user(1), p_activity_id: id("activity", 1), p_lease_seconds: 60, p_quiet_seconds: 60 }],
  ["schedule_memory_consolidation", { ...turn, p_actor_user_id: user(1), p_project_id: id("projects", 1), p_turn_id: id("chat_messages", 1), p_activity_id: id("activity", 1), p_quiet_seconds: 60 }],
  ["release_memory_conversation_turn", { ...turn, p_activity_id: id("activity", 1), p_quiet_seconds: 60 }],
  ["set_memory_consolidation_status", { p_state_id: id("memory_consolidation_states", 1), p_generation: 9007199254740001, p_status: "idle", p_error_code: null, p_mark_processed: true }],
  ["refresh_memory_file_status", { p_memory_file_id: id("memory_files", 1), p_expected_epoch: 9007199254740004, p_current_job_id: null, p_requested_status: "idle", p_error_code: null }],
  ["delete_user_private_memories", { p_user_id: user(1) }],
  ["append_chat_assistant_events", { p_chat_id: id("chats", 1), p_message_id: id("chat_messages", 1), p_author_user_id: user(1), p_events: [{ type: "content", text: "x" }], p_citations: [] }],
  ["append_chat_ask_inputs_response", { p_chat_id: id("chats", 1), p_message_id: id("chat_messages", 1), p_author_user_id: user(1), p_ask_event_id: "ask-1", p_response: { type: "ask_inputs_response", ask_event_id: "ask-1", assistant_message_id: id("chat_messages", 1), responses: [] } }],
  ["begin_tabular_review_generation", { ...review, expected_updated_at: "2026-01-02T03:04:05.123456+00:00", lease_seconds: 60 }],
  ["renew_tabular_review_generation", { ...review, lease_seconds: 60 }],
  ["finish_tabular_review_generation", review],
  ["create_document_version", { p_document_id: id("documents", 1), p_version: { id: id("document_versions", 31), storage_path: "v/31", source: "upload", filename: "v31.docx", file_type: "docx", size_bytes: 5 }, p_activate: false }],
  ["create_document_versions", { p_versions: [{ document_id: id("documents", 1), id: id("document_versions", 32), storage_path: "v/32", source: "upload", filename: "v32.docx", file_type: "docx", size_bytes: 5 }] }],
  ["activate_document_version", { p_document_id: id("documents", 1), p_version_id: id("document_versions", 31) }],
  ["delete_document_version", { p_document_id: id("documents", 1), p_version_id: id("document_versions", 32), p_actor_id: user(1) }],
  ["publish_document_text", { p_version_id: id("document_versions", 1), p_revision: id("text_revision", 1), p_text: "published", p_sha256: hex("e", 64), p_textless_pages: 0 }],
  ["backfill_document_text", { p_limit: 10, p_retry_failed: true }],
  ["publish_playbook_review", { p_run_id: id("playbook_runs", 1), p_user_id: user(1), p_summary: "Summary", p_findings: [{ title: "One" }], p_document_id: null, p_expected_version_id: null, p_expected_storage_path: null, p_version: null, p_edits: [] }],
  ["create_upload_session", { ...upload, target_user_id: user(1), target_purpose: "document_create", target_destination: { project_id: id("projects", 1) }, target_expires_at: soon, target_files: [{ id: id("new_file", 1), resource_id: id("new_file", 2), client_id: "c", filename: "a.docx", target_folder_id: null, file_type: "docx", content_type: "application/octet-stream", expected_size_bytes: 5, staging_storage_path: "s/a", sealed_storage_path: "z/a" }], target_hourly_session_limit: 100 }],
  ["extend_upload_session_expiry", { target_session_id: id("upload_sessions", 1), target_extension_seconds: 60, target_max_session_age_seconds: 3600 }],
  ["queue_upload_session_file_processing", { target_session_id: id("upload_sessions", 2), target_user_id: user(2), target_file_id: id("upload_session_files", 2) }],
  ["claim_upload_processing_job", { target_worker_id: "worker", target_lease_seconds: 60, target_max_running_per_user: 2 }],
  ["refresh_upload_session_status", { target_session_id: id("upload_sessions", 1) }],
  ["complete_google_drive_oauth", { p_state_hash: "drive", p_tokens: tokens }],
  ["complete_google_workspace_oauth", { p_state_hash: "gmail", p_provider: "gmail", p_tokens: tokens }],
  ["disconnect_google_workspace", { p_user_id: user(1), p_provider: "gmail", p_org_id: org(1) }],
  ["disconnect_google_drive", { p_user_id: user(1), p_org_id: org(1) }],
  ["claim_db_job", { p_id: id("db_jobs", 1), p_stale_seconds: 600 }],
  ["claim_db_jobs", { p_limit: 3, p_stale_seconds: 600, p_kind: null }],
  ["cancel_db_jobs", { p_dedupe_keys: ["nobody", 'a,"b"'] }],
  ["resolve_org_departure_archive", { ...actor, p_archive_id: id("org_departure_archives", 1), p_successor_id: null, p_delete: true }],
  ["expire_org_departure_archives", { p_limit: 10 }],
  ["remove_org_member", { p_org_id: org(1), p_user_id: user(2), p_actor_id: user(1), p_successor_id: user(1) }],
  ["prepare_account_org_departures", { p_user_id: user(3) }],
  ["request_account_deletion", { p_user_id: user(3), p_user_email: email(3) }],
  ["soft_delete_organization", actor],
  ["restore_organization", actor],
  ["purge_expired_organizations", { p_limit: 5 }],
];

/**
 * The functions a request calls as the signed-in user (DB_ACCESS_MODE=user).
 * Each decides by who is asking, so a call as the service role, which is all
 * this comparison makes, would say little about it. The suites that sign in
 * (helpers/rlsStack.ts) call them and check what each caller gets, through
 * both drivers: scripts/test-pg-direct-stack.sh runs them on each.
 */
const AS_USER: readonly string[] = [
  "add_playbook_source", "answer_org_invitation", "audit_organization_names", "auth_session_state", "cancel_extraction_jobs",
  "cancel_google_oauth_state", "cancel_playbook_work", "change_org_invitation", "check_org_private_content_access", "close_assistant_turn",
  "courtlistener_connection_row", "create_google_oauth_state", "create_org_invitation", "create_organization", "create_user_mcp_oauth_state",
  "delete_google_drive_grant", "delete_google_workspace_grant", "delete_org_api_key", "delete_own_exports", "delete_project_access_grant",
  "delete_project_org_access_override", "delete_tabular_review_grant", "delete_user_api_key", "delete_user_mcp_oauth_state",
  "delete_user_mcp_oauth_token", "discard_rejected_chat_input", "enqueue_job", "ensure_project_memory_file", "get_export_job",
  "get_skill_addon_asset_files", "get_tabular_review_grant_role", "google_drive_grant", "google_oauth_state", "google_workspace_grant",
  "issue_auth_handoff", "leave_chat", "list_my_org_invitations", "list_org_invitations", "list_project_access_grants", "list_tabular_review_grants",
  "live_db_job_keys", "lookup_profiles_by_emails", "lookup_profiles_by_ids", "open_assistant_turn", "org_api_key_secrets", "org_api_key_status",
  "org_member_departure_preview", "own_api_key_status", "pending_document_cleanup_job_ids", "personal_org_ids_among", "playbook_member_roster",
  "playbook_running_replacements", "purge_org_chats", "purge_org_library", "purge_org_playbooks", "purge_org_projects", "purge_org_skills",
  "purge_org_tabular_reviews", "record_audit_event", "record_own_credential_use", "record_user_mcp_tool_call", "remove_chat_access_grant",
  "remove_tabular_review_grants_for_email", "reorder_tabular_review_rows", "reset_own_message_credits", "revoke_playbook_access",
  "save_assistant_turn", "save_courtlistener_connection", "save_org_api_key", "save_user_api_key", "save_user_mcp_oauth_token",
  "set_chat_access_grant", "set_org_api_key_enabled", "set_org_member_role", "set_own_mfa_on_login", "set_project_org_access_overrides",
  "set_user_api_key_enabled", "share_playbook", "share_skill", "storage_object_access", "storage_object_deletable", "storage_objects_access",
  "submit_skill_open_source", "sync_user_mcp_connector_tools", "tabular_review_has_grants", "touch_org_api_key", "unshare_skill",
  "update_document_version_file", "update_google_drive_grant", "update_google_workspace_grant", "update_org_api_key_settings",
  "update_user_api_key_settings", "upsert_project_access_grant", "upsert_tabular_review_grant", "user_api_key_rows", "user_mcp_oauth_state",
  "user_mcp_oauth_tokens_for", "wipe_org_memories",
];

/**
 * What the built-in sign-in calls as the signed-in user, where requests act as
 * their user. They read the sessions table as that sign-in keeps it, so they
 * answer only in a database set up for it, which has no PostgREST to compare
 * with: rlsUserLogin, rlsAccountDeletion and databaseSession's tests call them.
 */
const BUILTIN_AS_USER: readonly string[] = ["auth_end_own_sessions", "auth_request_own_deletion", "auth_session_identity"];

describeStack("every database function the backend calls, through both drivers", () => {
  const both = comparison();
  beforeAll(async () => {
    await both.prepare(PREPARE);
  });

  it.each(CALLS)("%s %#", async (name, args) => {
    await both.ok((db) => db.rpc(name, args));
    await both.sameEverywhere();
  });

  it("calls each of them", () => {
    const called = new Set([...CALLS.map(([name]) => name), ...AS_USER, ...BUILTIN_AS_USER]);
    expect([...AS_USER, ...BUILTIN_AS_USER].filter((name) => !(name in inventory.rpcs) || CALLS.some(([call]) => call === name))).toEqual([]);
    // The built-in sign-in's exist only in a database set up for it, which has no
    // PostgREST to compare with. lib/auth calls those: authContract, builtinAuth.
    expect(Object.keys(inventory.rpcs).filter((name) => !called.has(name) && !name.startsWith("builtin_auth_"))).toEqual([]);
  });
});
