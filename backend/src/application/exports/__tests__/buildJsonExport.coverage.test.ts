import { describe, expect, it, vi } from "vitest";

// Which review rows the user may read is the access suite's question (and
// the grid's rule, filterReadableReviewRows); here every row is readable.
vi.mock("../../../modules/tabular/tabular.service", () => ({
    loadReviewRows: async (db: any, reviewId: string) =>
        (await db.from("tabular_review_rows").select("*").eq("review_id", reviewId)).data ?? [],
    filterReadableReviewRows: async (_db: unknown, rows: unknown[]) => ({
        rows,
        readableDocumentIds: new Set<string>(),
    }),
}));
import {
    buildUserAccountExport,
    buildUserChatsExport,
    buildUserLibraryExport,
    buildUserPlaybooksExport,
    buildUserProjectsExport,
    buildUserSkillsExport,
    buildUserTabularReviewsExport,
} from "../buildJsonExport";
import { makeExportDb } from "./exportDb.fixture";

// What each export carries. Access rules are the access suite's; here the
// user is a member of one organization and every row is their own, so the
// question is only whether each kind of content reaches the file at all,
// in the workspace it belongs to and no other.

import { email, ids, org, userId, workspaceTables } from "./workspaceTables.fixture";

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
        const tables = workspaceTables();
        // A co-editor added this asset to the user's skill: the skills
        // export has it, so the account export does too.
        tables.documents.push({
            id: "skill-asset-by-colleague",
            user_id: "colleague",
            org_id: null,
            project_id: null,
            library_kind: "skill_asset",
            skill_id: "skill-personal",
        });
        const { db } = makeExportDb(tables);
        const account = await buildUserAccountExport(db, userId, email, null);

        expect(ids(account.projects)).toEqual(["project-personal"]);
        expect(ids(account.project_access_grants)).toEqual(["grant-personal"]);
        expect(ids(account.library_folders)).toEqual(["library-folder-personal"]);
        expect(ids(account.documents)).toEqual([
            "legacy-library-file",
            "library-file",
            "skill-asset",
            "project-document",
            "skill-asset-by-colleague",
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
        expect(ids(account.connectors.google_drive)).toEqual(["drive"]);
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
        expect(firm.connectors.google_drive).toEqual([]);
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
