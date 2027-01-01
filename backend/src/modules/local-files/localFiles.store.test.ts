import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFolderStore } from "./localFiles.store";

const updateDocumentVersion = vi.hoisted(() => vi.fn(async () => ({ data: {}, error: null })));
vi.mock("../documents/documents.service", async (original) => ({
  ...(await original<typeof import("../documents/documents.service")>()),
  updateDocumentVersion,
}));

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "mike-store-"));
  updateDocumentVersion.mockClear();
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** A database holding one library document whose file is `file`. */
function fakeDb(file: string) {
  const tables: Record<string, unknown[]> = {
    documents: [
      {
        id: "d1",
        project_id: null,
        library_folder_id: null,
        current_version_id: "v1",
        local_path: file,
        local_storage_key: "local/key",
        local_size: 3,
        local_mtime_ms: 1,
      },
    ],
    document_versions: [
      { id: "v1", document_id: "d1", storage_path: "local/key", filename: path.basename(file), content_sha256: "old" },
    ],
  };
  const from = (table: string) => {
    const answer = { data: tables[table] ?? [], error: null };
    const rows: Record<string, unknown> = {
      then: (done: (value: typeof answer) => unknown) => Promise.resolve(answer).then(done),
    };
    for (const step of ["select", "update", "eq", "is", "in", "or", "not", "limit"]) rows[step] = () => rows;
    return rows;
  };
  return { from } as never;
}

describe("recording that a file's contents changed on disk", () => {
  async function changed(name: string) {
    const file = path.join(dir, name);
    await fs.writeFile(file, "new");
    const store = createFolderStore(fakeDb(file), { kind: "library", userId: "u1" });
    const [document] = await store.documents();
    await store.contentsChanged(document, {
      localPath: file,
      folderId: null,
      filename: name,
      size: 3,
      mtimeMs: 2,
      sha256: "new",
    });
    return updateDocumentVersion.mock.calls[0] as unknown as [unknown, string, string, Record<string, unknown>];
  }

  // The PDF kept for showing a .doc was made of what the file said before.
  // Without it the preview is made again, of what the file says now.
  it("lets go of the PDF that was made of an Office file for showing it", async () => {
    const [, documentId, versionId, patch] = await changed("Lease.doc");
    expect([documentId, versionId]).toEqual(["d1", "v1"]);
    expect(patch).toEqual({ content_sha256: "new", size_bytes: 3, pdf_storage_path: null });
  });

  // A PDF is shown as it is: what is recorded for showing it is the file.
  it("keeps what a PDF is shown from, which is the file itself", async () => {
    const [, , , patch] = await changed("Lease.pdf");
    expect(patch).toEqual({ content_sha256: "new", size_bytes: 3 });
  });
});
