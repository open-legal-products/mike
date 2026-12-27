import { beforeEach, expect, it, vi } from "vitest";
import type { Db } from "../../../../lib/supabase";

const { runEditDocument } = vi.hoisted(() => ({ runEditDocument: vi.fn() }));
vi.mock("../tools/documentOps", async (original) => ({
  ...(await original<typeof import("../tools/documentOps")>()),
  runEditDocument,
}));

import { createKeyedLock } from "../tools/documentLocks";
import { runToolCalls } from "../tools/toolDispatcher";

const replay = {
  base_sha256: "before",
  result_sha256: "after",
  author: "Author",
  text_digest: "digest",
  steps: [{ op: "delete_paragraph", para: 4 }],
};

async function edit(args: Record<string, unknown>) {
  const frames: Record<string, unknown>[] = [];
  const result = await runToolCalls(
    [{ id: "call", function: { name: "edit_document", arguments: JSON.stringify({ doc_id: "doc-0", ...args }) } }],
    new Map([["doc-0", { filename: "Lease.docx", file_type: "docx" }]]) as never,
    "u1",
    {} as Db,
    (frame: string) => {
      frames.push(JSON.parse(frame.replace(/^data: /, "")));
    },
    undefined,
    undefined,
    { "doc-0": { document_id: "d1", version_id: "v1", version_number: 1 } } as never,
    new Map(),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { documentLocks: createKeyedLock() },
  );
  return { frames, result };
}

/** What the model is told. `toolResults` is `unknown[]`, as it is for every tool. */
function toolReply(result: { toolResults: unknown[] }) {
  return JSON.parse((result.toolResults[0] as { content: string }).content);
}

beforeEach(() => {
  runEditDocument.mockReset();
  runEditDocument.mockResolvedValue({
    ok: true,
    version_id: "v2",
    version_number: 2,
    storage_path: "edit-1",
    download_url: "",
    annotations: [],
    errors: [{ index: 2, reason: "Could not find a paragraph." }],
    replay,
  });
});

it("passes every kind of edit to the document, in one list", async () => {
  await edit({
    edits: [{ find: "ten", replace: "twelve", context_before: "", context_after: "" }],
    insert_paragraphs: [{ anchor: "Governing law", position: "before", text: "New clause." }],
    delete_paragraphs: [{ anchor: "The Buyer" }],
    format_text: [{ find: "Title", context_before: "", context_after: "", font_size: 14 }],
  });

  expect(runEditDocument.mock.calls[0][0].edits.map((item: { type?: string }) => item.type ?? "replace")).toEqual([
    "replace", "format", "delete_paragraph", "insert_paragraph",
  ]);
});

it("accepts a call with no substitutions at all", async () => {
  const { frames } = await edit({ delete_paragraphs: [{ anchor: "The Buyer" }] });

  expect(runEditDocument).toHaveBeenCalledOnce();
  expect(frames.at(-1)).toMatchObject({ type: "doc_edited", version_id: "v2" });
});

it("refuses a call that asks for nothing", async () => {
  const { frames, result } = await edit({ edits: [] });

  expect(runEditDocument).not.toHaveBeenCalled();
  expect(frames.at(-1)).toMatchObject({ type: "doc_edited", error: expect.stringContaining("at least one entry") });
  expect(toolReply(result).error).toContain("at least one entry");
});

it("streams the replay steps but keeps them out of the stored event", async () => {
  const { frames, result } = await edit({ delete_paragraphs: [{ anchor: "The Buyer" }] });

  expect(frames.at(-1)).toMatchObject({ type: "doc_edited", replay });
  // The steps describe one moment of the document: a chat reloaded later
  // has no use for them.
  expect(result.docsEdited).toHaveLength(1);
  expect(result.docsEdited[0]).not.toHaveProperty("replay");
});

it("names a failed edit by the list and position the model wrote", async () => {
  const { result } = await edit({
    edits: [{ find: "ten", replace: "twelve", context_before: "", context_after: "" }],
    delete_paragraphs: [{ anchor: "The Buyer" }],
    insert_paragraphs: [{ anchor: "nowhere", position: "after", text: "New clause." }],
  });

  // Combined order is edits, format_text, delete_paragraphs, insert_paragraphs.
  expect(toolReply(result).errors).toEqual([
    { in: "insert_paragraphs", index: 0, reason: "Could not find a paragraph." },
  ]);
});

it("counts the edits it made, though edits made side by side share one card", async () => {
  runEditDocument.mockResolvedValue({
    ok: true,
    version_id: "v2",
    version_number: 2,
    storage_path: "edit-1",
    download_url: "",
    // A heading and its body text, inserted together, are one change.
    annotations: [{ edit_id: "e1", op: "insert_paragraph", inserted_text: "Notices\nNotices are sent by email." }],
    errors: [],
    replay,
  });
  const { result } = await edit({
    insert_paragraphs: [
      { anchor: "Governing law", position: "before", text: "Notices" },
      { anchor: "Governing law", position: "before", text: "Notices are sent by email.", format_like: "English law governs." },
    ],
  });

  // Reporting one of two as applied would have the model insert the other again.
  expect(toolReply(result)).toMatchObject({ applied: 2, errors: [] });
});
