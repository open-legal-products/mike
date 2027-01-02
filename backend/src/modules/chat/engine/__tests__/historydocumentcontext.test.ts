import { beforeEach, describe, expect, it, vi } from "vitest";

const { reportError } = vi.hoisted(() => ({ reportError: vi.fn() }));
vi.mock("../../../../lib/observability/sentry", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()), reportError,
}));
beforeEach(() => vi.clearAllMocks());
import { buildDocContext, buildProjectDocContext, createAssistantHistoryLoader } from "../contextBuilders";
import { tableDb } from "../../../../__tests__/helpers/tableDb";

function historyDatabase(maxRows = 1000) {
  const tables = {
    documents: [{ id: "picked", user_id: "reader", project_id: null, status: "ready", current_version_id: "v1" }],
    document_versions: [{ id: "v1", filename: "picked.pdf", storage_path: "files/picked.pdf", deleted_at: null }],
    project_subfolders: [],
    chat_messages: Array.from({ length: 1001 }, (_, i) => ({
      id: `answer-${String(i).padStart(4, "0")}`, chat_id: "chat", role: "assistant",
      // All timestamps tie, including the page boundary. The primary key
      // must still distinguish every row; chronological cursors alone cannot.
      created_at: "2026-01-01T00:00:00Z",
      content: i === 1000 ? [{ type: "ask_inputs_response", document_ids: ["picked"] }] : [],
    })),
  };
  return tableDb(tables, { maxRows });
}

function expectPicked(context: Awaited<ReturnType<typeof buildDocContext>>, label: string) {
  expect(context.docIndex[label]).toMatchObject({ document_id: "picked", version_id: "v1", filename: "picked.pdf" });
  expect(context.docStore.get(label)).toMatchObject({ filename: "picked.pdf", storage_path: "files/picked.pdf" });
  expect([...context.docStore.keys()]).toEqual(Object.keys(context.docIndex));
}

describe("history read failures", () => {
  it("keeps project context when its initial history read fails, then recovers", async () => {
    const fake = historyDatabase();
    fake.tables.documents.push({ id: "project-file", project_id: "project", status: "ready", current_version_id: "v1" });
    const failure = { code: "08006", message: "synthetic database unavailable" };
    const from = fake.db.from.bind(fake.db);
    const spy = vi.spyOn(fake.db, "from").mockImplementation((table: string) => {
      const query = from(table);
      if (table === "chat_messages") Object.assign(query, {
        then(resolve: (value: unknown) => unknown) { return Promise.resolve({ data: null, error: failure }).then(resolve); },
      });
      return query;
    });
    const failed = await buildProjectDocContext("project", "reader", fake.db, [], null, "chat");
    expect(Object.values(failed.docIndex).map((doc) => doc.document_id)).toEqual(["project-file"]);
    expect(reportError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "chat.context_failed", cause: failure }),
      { level: "warning", tags: { component: "chat-stream" } },
    );
    spy.mockRestore();
    expectPicked(await buildProjectDocContext("project", "reader", fake.db, [], null, "chat"), "attachment-doc-0");
  });
  it.each([{ failedPage: 1, rejects: false }, { failedPage: 2, rejects: false }, { failedPage: 2, rejects: true }])("reports failure on page $failedPage (rejects=$rejects), continues with attachments and recovers next turn", async ({ failedPage, rejects }) => {
    const fake = historyDatabase();
    fake.tables.documents.push({ id: "history-only", user_id: "reader", project_id: null, status: "ready", current_version_id: "v1" });
    fake.tables.chat_messages[0].content = [{ type: "doc_created", document_id: "history-only" }];
    const originalFrom = fake.db.from.bind(fake.db);
    const originalError = new Error("synthetic history transport failure");
    let pages = 0;
    vi.spyOn(fake.db, "from").mockImplementation((table: string) => {
      const query = originalFrom(table);
      if (table === "chat_messages") {
        const then = Reflect.get(query, "then").bind(query);
        Object.assign(query, {
          then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) {
            pages++;
            return pages === failedPage
              ? (rejects ? Promise.reject(originalError) : Promise.resolve({ data: null, error: originalError })).then(resolve, reject)
              : then(resolve, reject);
          },
        });
      }
      return query;
    });
    const messages = [{ role: "user" as const, content: "Read this", files: [{ document_id: "picked", filename: "picked.pdf" }] }];
    const history = createAssistantHistoryLoader(fake.db, "chat");
    const continued = await buildDocContext(messages, "reader", fake.db, "chat", "chat_messages", null, history);
    expectPicked(continued, "doc-0");
    expect(Object.values(continued.docIndex).map((doc) => doc.document_id)).toEqual(["picked"]);
    expect(reportError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "chat.context_failed", cause: originalError, message: "Document history lookup failed" }),
      { level: "warning", tags: { component: "chat-stream" } },
    );
    const cached = await history();
    expect(cached).toEqual({ data: null, error: originalError });
    expect(pages).toBe(failedPage);
    reportError.mockClear();
    const recovered = await buildDocContext([], "reader", fake.db, "chat");
    expectPicked(recovered, "doc-0");
    expect(Object.values(recovered.docIndex).map((doc) => doc.document_id)).toEqual(["picked", "history-only"]);
    expect(reportError).not.toHaveBeenCalled();
  });
});

describe("retained document history pagination", () => {
  it("preserves chronological callback order with timestamp ties and the requested history source", async () => {
    const row = (id: string, created_at: string, chat_id = "chat", role = "assistant") => ({ id, created_at, chat_id, role, content: [{ type: "content", text: id }] });
    const fake = tableDb({
      word_chat_messages: [row("c", "2025-12-31"), row("b", "2026-01-01"), row("a", "2026-01-01"), row("other-chat", "2026-01-01", "other"), row("user-row", "2026-01-01", "chat", "user")],
      chat_messages: [row("wrong-table", "2026-01-01")],
    }, { maxRows: 1 });
    const result = await createAssistantHistoryLoader(fake.db, "chat", "word_chat_messages")();
    expect(result.error).toBeNull();
    expect(result.data?.map((row) => row.content)).toEqual(["c", "a", "b"].map((text) => [{ type: "content", text }]));
    expect(fake.calls.map((call) => call.table)).toEqual(Array(4).fill("word_chat_messages"));
    expect(await createAssistantHistoryLoader(fake.db, null)()).toEqual({ data: [], error: null });
    expect(fake.calls).toHaveLength(4);
  });
  it.each([1000, 37])("keeps project selections beyond a response cap of %i", async (cap) => {
    const fake = historyDatabase(cap);
    const before = structuredClone(fake.tables);
    const context = await buildProjectDocContext("project", "reader", fake.db, [], null, "chat");
    expectPicked(context, "attachment-doc-0");
    expect(fake.calls.filter((call) => call.table === "chat_messages").length).toBeGreaterThan(1);
    expect(fake.calls.every((call) => call.op === "select")).toBe(true);
    expect(fake.tables).toEqual(before);
  });

  it("keeps ordinary chat selections through its shared history callback", async () => {
    const fake = historyDatabase();
    const history = createAssistantHistoryLoader(fake.db, "chat");
    expectPicked(await buildDocContext([], "reader", fake.db, "chat", "chat_messages", null, history), "doc-0");
  });
});
