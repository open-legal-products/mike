import { describe, expect, it } from "vitest";
import {
    buildUserAccountExport,
    buildUserChatsExport,
    buildUserLibraryExport,
    buildUserPlaybooksExport,
    buildUserProjectsExport,
    buildUserSkillsExport,
    buildUserTabularReviewsExport,
} from "../buildJsonExport";
import { makeExportDb, type Row } from "./exportDb.fixture";

// What each export carries. Access rules are the access suite's; here the
// user is a member of one organization and every row is their own, so the
// question is only whether each kind of content reaches the file at all,
// in the workspace it belongs to and no other.

const userId = "u1";
const email = "u1@example.test";
const org = "firm";
const ids = (rows: Row[] | undefined) => (rows ?? []).map((row) => row.id);
const own = (id: string, fields: Row = {}): Row => ({
    id,
    user_id: userId,
    project_id: null,
    org_id: null,
    archived_at: null,
    created_at: id,
    ...fields,
});

/** One of everything, in Personal and in the organization. */
function workspaceTables(): Record<string, Row[]> {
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
        user_courtlistener_connections: [
            own("courtlistener", { enabled: true, encrypted_key: "SECRET-KEY", iv: "SECRET-KEY-IV", auth_tag: "SECRET-KEY-TAG" }),
        ],
        api_key_usage_daily: [
            own("usage-personal", { day: "2026-12-01", model: "m", surface: "chat", requests: 3 }),
            own("usage-firm", { org_id: org, day: "2026-12-01", model: "m", surface: "chat", requests: 5 }),
        ],
    };
}

describe("per-feature exports", () => {
    it("exports the projects a user created, their folders, sharing and documents", async () => {
        const { db } = makeExportDb(workspaceTables());

        const personal = await buildUserProjectsExport(db, userId, email, null);
        expect(personal.workspace).toEqual({ personal: true });
        expect(ids(personal.projects)).toEqual(["project-personal"]);
        expect(ids(personal.project_subfolders)).toEqual(["folder-personal"]);
        expect(ids(personal.project_access_grants)).toEqual(["grant-personal"]);
        expect(ids(personal.documents)).toEqual(["project-document"]);
        expect(ids(personal.document_versions)).toEqual(["version-project-document"]);

        const firm = await buildUserProjectsExport(db, userId, email, org);
        expect(firm.workspace).toEqual({ organization_id: org });
        expect(ids(firm.projects)).toEqual(["project-firm"]);
        expect(ids(firm.project_subfolders)).toEqual(["folder-firm"]);
        expect(firm.documents).toEqual([]);
    });

    it("exports the library's files, templates and folders, and nothing filed elsewhere", async () => {
        const { db } = makeExportDb(workspaceTables());

        const personal = await buildUserLibraryExport(db, userId, email, null);
        expect(ids(personal.library_folders)).toEqual(["library-folder-personal"]);
        // Project documents and skill assets have their own exports.
        expect(ids(personal.documents)).toEqual(["legacy-library-file", "library-file"]);
        expect(ids(personal.document_versions)).toEqual(["version-library-file"]);
        expect(ids(personal.document_edits)).toEqual(["edit-library-file"]);

        const firm = await buildUserLibraryExport(db, userId, email, org);
        expect(ids(firm.library_folders)).toEqual(["library-folder-firm"]);
        expect(ids(firm.documents)).toEqual(["library-template-firm"]);
    });

    it("exports the skills a user created with their assets and shares", async () => {
        const { db } = makeExportDb(workspaceTables());

        const personal = await buildUserSkillsExport(db, userId, email, null);
        expect(ids(personal.skills)).toEqual(["skill-personal"]);
        expect(ids(personal.skill_assets)).toEqual(["skill-asset"]);
        expect(ids(personal.document_versions)).toEqual(["version-skill-asset"]);
        expect(ids(personal.skill_shares_by_user)).toEqual(["skill-share"]);
        expect(ids(personal.quick_actions)).toEqual(["quick-action"]);
        expect(ids(personal.default_skill_installations)).toEqual(["installation"]);
        expect(ids(personal.hidden_skills)).toEqual(["hidden"]);
        expect(ids(personal.skill_shares_with_user)).toEqual(["skill-share-with-me"]);

        const firm = await buildUserSkillsExport(db, userId, email, org);
        expect(ids(firm.skills)).toEqual(["skill-firm"]);
        expect(firm.skill_assets).toEqual([]);
        // How the account has set skills up is Personal's.
        for (const key of ["quick_actions", "default_skill_installations", "hidden_skills", "skill_shares_with_user"])
            expect(firm).not.toHaveProperty(key);
    });

    it("exports the playbooks a user created with their shares, never their reference text", async () => {
        const { db } = makeExportDb(workspaceTables());

        const personal = await buildUserPlaybooksExport(db, userId, email, null);
        expect(ids(personal.playbooks)).toEqual(["playbook-personal"]);
        expect(ids(personal.playbook_shares)).toEqual(["playbook-share"]);
        expect(ids(personal.playbook_shares_with_user)).toEqual(["playbook-share-with-me"]);
        expect(ids(personal.playbook_sources)).toEqual(["playbook-source"]);
        expect(JSON.stringify(personal)).not.toContain("The confidential guidance");

        const firm = await buildUserPlaybooksExport(db, userId, email, org);
        expect(ids(firm.playbooks)).toEqual(["playbook-firm"]);
        expect(firm.playbook_shares).toEqual([]);
        expect(firm).not.toHaveProperty("playbook_shares_with_user");
    });

    it("exports chat transcripts with their subagent runs, Word edits and sharing", async () => {
        const { db } = makeExportDb(workspaceTables());

        const personal = await buildUserChatsExport(db, userId, email, null);
        expect(ids(personal.assistant_chats.subagent_runs)).toEqual(["subagent-personal"]);
        expect(ids(personal.word_addin_chats.document_edits)).toEqual(["word-edit"]);
        expect(ids(personal.chat_access_grants)).toEqual(["chat-grant"]);

        const firm = await buildUserChatsExport(db, userId, email, org);
        expect(ids(firm.assistant_chats.subagent_runs)).toEqual(["subagent-firm"]);
        expect(firm.chat_access_grants).toEqual([]);
    });

    it("exports each tabular review's rows and the documents they draw on", async () => {
        const { db } = makeExportDb(workspaceTables(), {}, { maxRows: 1 });

        const personal = await buildUserTabularReviewsExport(db, userId, email, null);
        expect(ids(personal.tabular_review_rows)).toEqual(["row-personal"]);
        // A composite-key table, read in full behind a gateway that returns
        // one row at a time.
        expect(personal.tabular_review_row_sources.map((row) => row.document_id)).toEqual([
            "legacy-library-file",
            "library-file",
        ]);
        expect(ids(personal.tabular_review_access_grants)).toEqual(["review-grant"]);

        const firm = await buildUserTabularReviewsExport(db, userId, email, org);
        expect(ids(firm.tabular_review_rows)).toEqual(["row-firm"]);
        expect(firm.tabular_review_row_sources.map((row) => row.document_id)).toEqual([
            "library-template-firm",
        ]);
    });
});

describe("account export", () => {
    it("carries everything the per-feature exports carry", async () => {
        const { db } = makeExportDb(workspaceTables());
        const account = await buildUserAccountExport(db, userId, email, null);

        expect(ids(account.projects)).toEqual(["project-personal"]);
        expect(ids(account.project_access_grants)).toEqual(["grant-personal"]);
        expect(ids(account.library_folders)).toEqual(["library-folder-personal"]);
        expect(ids(account.documents)).toEqual([
            "legacy-library-file",
            "library-file",
            "skill-asset",
            "project-document",
        ]);
        expect(ids(account.skills)).toEqual(["skill-personal"]);
        expect(ids(account.chats.subagent_runs)).toEqual(["subagent-personal"]);
        expect(ids(account.chat_access_grants)).toEqual(["chat-grant"]);
        expect(ids(account.word_addin_chats.chats)).toEqual(["word-chat"]);
        expect(ids(account.word_addin_chats.document_edits)).toEqual(["word-edit"]);
        expect(ids(account.tabular_review_rows)).toEqual(["row-personal"]);
        expect(account.tabular_review_row_sources).toHaveLength(2);
        expect(ids(account.tabular_review_access_grants)).toEqual(["review-grant"]);
        expect(ids(account.playbooks)).toEqual(["playbook-personal"]);
        expect(ids(account.playbook_shares)).toEqual(["playbook-share"]);
        expect(ids(account.playbook_shares_with_user)).toEqual(["playbook-share-with-me"]);
        expect(ids(account.api_key_usage)).toEqual(["usage-personal"]);
        expect(ids(account.connectors.mcp_connectors)).toEqual(["connector-personal"]);
        expect(ids(account.connectors.mcp_connector_tools)).toEqual(["connector-tool"]);
        expect(ids(account.connectors.mcp_tool_calls)).toEqual(["tool-call"]);
        expect(ids(account.connectors.google_workspace)).toEqual(["gmail"]);
        expect(account.connectors.courtlistener).toMatchObject([{ id: "courtlistener", has_key: true }]);
    });

    it("keeps each workspace's content to its own export", async () => {
        const { db } = makeExportDb(workspaceTables());
        const firm = await buildUserAccountExport(db, userId, email, org);

        expect(ids(firm.library_folders)).toEqual(["library-folder-firm"]);
        expect(ids(firm.chats.subagent_runs)).toEqual(["subagent-firm"]);
        expect(firm.word_addin_chats.chats).toEqual([]);
        expect(ids(firm.tabular_review_rows)).toEqual(["row-firm"]);
        expect(ids(firm.playbooks)).toEqual(["playbook-firm"]);
        expect(ids(firm.connectors.mcp_connectors)).toEqual(["connector-firm"]);
        expect(firm.connectors.google_workspace).toEqual([]);
        expect(ids(firm.api_key_usage)).toEqual(["usage-firm"]);
        expect(firm).not.toHaveProperty("playbook_shares_with_user");
    });

    it("never carries a credential or a third party's error text", async () => {
        const { db } = makeExportDb(workspaceTables());
        for (const workspace of [null, org]) {
            const serialized = JSON.stringify(
                await buildUserAccountExport(db, userId, email, workspace),
            );
            expect(serialized).not.toContain("SECRET");
            for (const column of ["encrypted_auth_config", "encrypted_access_token", "encrypted_refresh_token", "encrypted_key", "error_message"])
                expect(serialized).not.toContain(column);
        }
    });
});
