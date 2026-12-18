import { describe, expect, it, vi } from "vitest";
import { buildProjectDocContext } from "../contextBuilders";
import { tableDb } from "../../../../__tests__/helpers/tableDb";
import type { createServerSupabase } from "../../../../lib/supabase";

function contextDatabase() {
  const documents = [
    {
      id: "project-doc",
      project_id: "p1",
      user_id: "other",
      status: "ready",
      folder_id: "folder-1",
      current_version_id: "v1",
    },
    {
      id: "attachment",
      project_id: null,
      user_id: "u1",
      status: "ready",
      current_version_id: "v2",
    },
    {
      id: "private-doc",
      project_id: null,
      user_id: "other",
      status: "ready",
      current_version_id: "v3",
    },
    {
      id: "pending-doc",
      project_id: null,
      user_id: "u1",
      status: "processing",
      current_version_id: "v4",
    },
  ];
  const tables: Record<string, Array<Record<string, unknown>>> = {
    documents,
    project_subfolders: [
      {
        id: "folder-1",
        name: "Drafts",
        project_id: "p1",
        parent_folder_id: null,
      },
    ],
    document_versions: documents.map((doc, index) => ({
      id: doc.current_version_id,
      filename: `${doc.id}.pdf`,
      storage_path: `files/${doc.id}.pdf`,
      file_type: "pdf",
      version_number: index + 1,
      deleted_at: null,
    })),
  };
  const from = vi.fn((table: string) => {
    let rows = [...(tables[table] ?? [])];
    const query = {
      select: vi.fn(() => query),
      order: vi.fn(() => query),
      limit: vi.fn(() => query),
      gt: vi.fn((field: string, value: string) => {
        rows = rows.filter((row) => String(row[field]) > value);
        return query;
      }),
      eq: vi.fn((field: string, value: unknown) => {
        rows = rows.filter((row) => row[field] === value);
        return query;
      }),
      in: vi.fn((field: string, values: unknown[]) => {
        rows = rows.filter((row) => values.includes(row[field]));
        return query;
      }),
      is: vi.fn((field: string, value: unknown) => query.eq(field, value)),
      maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
      then: (resolve: (value: unknown) => unknown) =>
        Promise.resolve({
          data: rows.map((row) => ({ ...row })),
          error: null,
        }).then(resolve),
    };
    return query;
  });
  return {
    db: { from } as unknown as ReturnType<typeof createServerSupabase>,
    documents,
    tables,
    from,
  };
}

describe("project chat document context", () => {
  it("reads project files and direct attachments without assigning attachments or duplicating project files", async () => {
    const { db, documents, from } = contextDatabase();
    const context = await buildProjectDocContext("p1", "u1", db, [
      {
        role: "user",
        content: "Earlier attachment",
        files: [{ filename: "attachment.pdf", document_id: "attachment" }],
      },
      {
        role: "user",
        content: "Compare these files",
        files: [
          { filename: "project.pdf", document_id: "project-doc" },
          { filename: "attachment.pdf", document_id: "attachment" },
          { filename: "private.pdf", document_id: "private-doc" },
          { filename: "pending.pdf", document_id: "pending-doc" },
        ],
      },
    ]);

    expect(
      Object.values(context.docIndex).map((doc) => doc.document_id),
    ).toEqual(["project-doc", "attachment"]);
    const projectLabel = Object.keys(context.docIndex).find(
      (key) => context.docIndex[key].document_id === "project-doc",
    )!;
    const attachmentLabel = Object.keys(context.docIndex).find(
      (key) => context.docIndex[key].document_id === "attachment",
    )!;
    expect(context.folderPaths.get(projectLabel)).toBe("Drafts");
    expect(context.docStore.get(attachmentLabel)).toMatchObject({
      storage_path: "files/attachment.pdf",
      filename: "attachment.pdf",
    });
    expect(context.docIndex[attachmentLabel].version_number).toBe(2);
    expect(
      documents.find((doc) => doc.id === "attachment")?.project_id,
    ).toBeNull();
    expect(
      from.mock.results.every(
        ({ value }) => !("update" in value) && !("insert" in value),
      ),
    ).toBe(true);
  });

  it("avoids a separate attachment lookup when only project files are attached", async () => {
    const { db, from } = contextDatabase();
    await buildProjectDocContext("p1", "u1", db, [
      {
        role: "user",
        content: "Read this",
        files: [{ filename: "project.pdf", document_id: "project-doc" }],
      },
    ]);
    // Only the paged project listing reads documents; no query looks the
    // attachment up by id.
    const documentQueries = from.mock.calls
      .map(([table], i) => [table, from.mock.results[i].value] as const)
      .filter(([table]) => table === "documents");
    expect(documentQueries.length).toBeGreaterThan(0);
    expect(documentQueries.every(([, query]) => query.in.mock.calls.length === 0)).toBe(true);
  });
});

it("includes an attachment shared through the project caller's email", async () => {
  const { db, documents, tables } = contextDatabase();
  Object.assign(documents[2], { skill_id: "shared-skill" });
  tables.skills = [{ id: "shared-skill", user_id: "other", org_id: null }];
  tables.skill_shares = [{ skill_id: "shared-skill", shared_with_email: "reader@example.com", role: "viewer" }];
  const context = await buildProjectDocContext("p1", "u1", db, [{
    role: "user", content: "read attachment", files: [{ document_id: "private-doc", filename: "private-doc.pdf" }],
  }], "reader@example.com");
  expect(Object.values(context.docIndex).map(d => d.document_id)).toContain("private-doc");
});

describe("project chat document context at scale", () => {
  it("gives the model every ready document of a project past max_rows", async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => `doc-${String(i).padStart(4, "0")}`);
    const fake = tableDb({
      documents: ids.map((id, i) => ({
        id, project_id: "p1", status: "ready", current_version_id: `v-${id}`,
        created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      })),
      document_versions: ids.map((id) => ({ id: `v-${id}`, storage_path: `files/${id}`, deleted_at: null })),
      project_subfolders: [],
    });
    const context = await buildProjectDocContext("p1", "u1", fake.db);
    expect(Object.keys(context.docIndex)).toHaveLength(1200);
    expect(context.docIndex["doc-0"].document_id).toBe("doc-0000");
  });
});

describe("project chat documents picked in answer to ask_inputs", () => {
  function pickedDocumentHistory() {
    const { tables } = contextDatabase();
    tables.chat_messages = [{
      id: "answer-1", chat_id: "chat-1", role: "assistant",
      content: [{
        type: "ask_inputs_response", document_ids: ["attachment"],
        responses: [{ id: "document", kind: "documents", filenames: ["attachment.pdf"] }],
      }],
    }];
    return tableDb(tables);
  }

  it("keeps a picked document readable on a later turn with no attachments", async () => {
    const { tables, db, calls } = pickedDocumentHistory();
    const before = structuredClone(tables);
    const context = await buildProjectDocContext("p1", "u1", db, [
      { role: "user", content: "Compare the liability clauses" },
    ], null, "chat-1");

    expect(Object.values(context.docIndex).map((doc) => doc.document_id))
      .toEqual(["project-doc", "attachment"]);
    expect(context.docIndex["attachment-doc-0"]).toMatchObject({
      document_id: "attachment", version_id: "v2", version_number: 2,
    });
    expect(context.docStore.get("attachment-doc-0")).toMatchObject({
      storage_path: "files/attachment.pdf", filename: "attachment.pdf", file_type: "pdf",
    });
    expect(context.folderPaths.get("doc-0")).toBe("Drafts");
    expect([...context.docStore.keys()]).toEqual(Object.keys(context.docIndex));
    expect(calls.every((call) => call.op === "select")).toBe(true);
    expect(tables).toEqual(before);
  });

  it("lists project, direct and history documents once without relabelling project files", async () => {
    const { tables, db } = pickedDocumentHistory();
    tables.projects = [{ id: "p1", user_id: "u1", org_id: null, archived_at: null }];
    tables.chat_messages[0].content = [{
      type: "ask_inputs_response", document_ids: ["project-doc", "attachment", "attachment"],
    }];
    const context = await buildProjectDocContext("p1", "u1", db, [{
      role: "user", content: "Compare these", files: [
        { document_id: "project-doc", filename: "project.pdf" },
        { document_id: "attachment", filename: "attachment.pdf" },
      ],
    }], null, "chat-1");

    expect(Object.values(context.docIndex).map((doc) => doc.document_id))
      .toEqual(["project-doc", "attachment"]);
    expect(context.docIndex["doc-0"].document_id).toBe("project-doc");
    expect(context.folderPaths.get("doc-0")).toBe("Drafts");
    expect([...context.docStore.keys()]).toEqual(Object.keys(context.docIndex));
    for (const [label, doc] of Object.entries(context.docIndex)) {
      expect(context.docStore.get(label)?.filename).toBe(doc.filename);
    }
  });

  it.each(["another-chat", undefined])("does not import another chat's selected files (%s)", async (chatId) => {
    const { db } = pickedDocumentHistory();
    const context = await buildProjectDocContext("p1", "u1", db, [], null, chatId);
    expect(Object.values(context.docIndex).map((doc) => doc.document_id)).toEqual(["project-doc"]);
    expect([...context.docStore.keys()]).toEqual(["doc-0"]);
  });

  it("adds nothing for a skipped document prompt", async () => {
    const { tables, db } = pickedDocumentHistory();
    tables.chat_messages[0].content = [{
      type: "ask_inputs_response",
      responses: [{ id: "document", kind: "documents", filenames: [], skipped: true }],
    }];
    const context = await buildProjectDocContext("p1", "u1", db, [], null, "chat-1");
    expect(Object.values(context.docIndex).map((doc) => doc.document_id)).toEqual(["project-doc"]);
    expect([...context.docStore.keys()]).toEqual(["doc-0"]);
  });

  it("does not give another actor access to the selector's personal file", async () => {
    const { db } = pickedDocumentHistory();
    const context = await buildProjectDocContext("p1", "another-user", db, [], null, "chat-1");
    expect(Object.values(context.docIndex).map((doc) => doc.document_id)).toEqual(["project-doc"]);
    expect([...context.docStore.keys()]).toEqual(["doc-0"]);
  });

  it("rechecks an email-shared selection after access is revoked", async () => {
    const { tables, db } = pickedDocumentHistory();
    Object.assign(tables.documents[1], { user_id: "other", skill_id: "shared-skill" });
    tables.skills = [{ id: "shared-skill", user_id: "other", org_id: null }];
    tables.skill_shares = [{ skill_id: "shared-skill", shared_with_email: "reader@example.com", role: "viewer" }];
    const before = await buildProjectDocContext("p1", "u1", db, [], "reader@example.com", "chat-1");
    expect(Object.values(before.docIndex).map((doc) => doc.document_id)).toContain("attachment");
    expect(before.docStore.get("attachment-doc-0")?.storage_path).toBe("files/attachment.pdf");

    tables.skill_shares.length = 0;
    const after = await buildProjectDocContext("p1", "u1", db, [], "reader@example.com", "chat-1");
    expect(Object.values(after.docIndex).map((doc) => doc.document_id)).toEqual(["project-doc"]);
    expect([...after.docStore.keys()]).toEqual(["doc-0"]);
  });

  it.each(["processing", "no-active-version", "missing-version", "deleted-version", "missing-file"])(
    "excludes a selection that is no longer readable (%s)", async (state) => {
      const { tables, db } = pickedDocumentHistory();
      if (state === "processing") tables.documents[1].status = "processing";
      if (state === "no-active-version") tables.documents[1].current_version_id = null;
      if (state === "missing-version") tables.document_versions.splice(1, 1);
      if (state === "deleted-version") tables.document_versions[1].deleted_at = "2026-12-01T00:00:00Z";
      if (state === "missing-file") tables.document_versions[1].storage_path = null;
      const context = await buildProjectDocContext("p1", "u1", db, [], null, "chat-1");
      expect(Object.values(context.docIndex).map((doc) => doc.document_id)).toEqual(["project-doc"]);
      expect([...context.docStore.keys()]).toEqual(["doc-0"]);
    },
  );
});
