import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFolderStore } from "./localFiles.store";

const updateDocumentVersion = vi.hoisted(() => vi.fn(async () => ({ data: {}, error: null })));
const createDocumentVersion = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]): Promise<{ data: unknown; error: unknown }> => ({ data: {}, error: null })),
);
const linked = vi.hoisted(() => ({ file: null as string | null }));
const linkLocalFile = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => {}));
vi.mock("../documents/documents.service", async (original) => ({
  ...(await original<typeof import("../documents/documents.service")>()),
  updateDocumentVersion,
  createDocumentVersion,
}));
vi.mock("../../lib/storage", async (original) => ({
  ...(await original<typeof import("../../lib/storage")>()),
  // The file a stored key stands for, when it stands for one.
  localFilePath: () => linked.file,
  linkLocalFile,
}));

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "mike-store-"));
  updateDocumentVersion.mockClear();
  createDocumentVersion.mockClear();
  linkLocalFile.mockReset();
  linked.file = null;
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** A database holding one library document whose file is `file`. */
function fakeDb(file: string, versionKey = "local/key") {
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
      { id: "v1", document_id: "d1", storage_path: versionKey, filename: path.basename(file), content_sha256: "old" },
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

  // No version is the file (the one that was has been removed, or pointed at
  // another object). Recording only the file's size and time would leave
  // what the file now says in no version at all.
  it("makes the file a version again when no version is the file", async () => {
    const file = path.join(dir, "Lease.docx");
    await fs.writeFile(file, "new");
    linked.file = file;
    const store = createFolderStore(fakeDb(file, "documents/u1/d1/versions/elsewhere.docx"), {
      kind: "library",
      userId: "u1",
    });
    const [document] = await store.documents();

    await store.contentsChanged(document, { localPath: file, size: 3, mtimeMs: 2, sha256: "new" });

    expect(updateDocumentVersion).not.toHaveBeenCalled();
    expect(createDocumentVersion.mock.calls.map(([, version]) => version)).toEqual([
      {
        document_id: "d1",
        storage_path: "local/key",
        pdf_storage_path: null,
        source: "upload",
        filename: "Lease.docx",
        file_type: "docx",
        size_bytes: 3,
        page_count: null,
        content_sha256: "new",
      },
    ]);
  });

  it("stops the pass when the file cannot be made a version", async () => {
    const file = path.join(dir, "Lease.docx");
    await fs.writeFile(file, "new");
    linked.file = file;
    createDocumentVersion.mockResolvedValueOnce({ data: null, error: { message: "connection lost" } });
    const store = createFolderStore(fakeDb(file, "elsewhere"), { kind: "library", userId: "u1" });
    const [document] = await store.documents();

    await expect(
      store.contentsChanged(document, { localPath: file, size: 3, mtimeMs: 2, sha256: "new" }),
    ).rejects.toThrow("record the file as a version");
  });
});

// A file that was fetched to another folder and put back, because the move
// could not be recorded whole: the record is made to say where it is.
describe("recording that a file stayed where it was", () => {
  function recordingDb(file: string) {
    const db = fakeDb(file) as unknown as { from(table: string): Record<string, unknown> };
    const updates: { table: string; values: Record<string, unknown>; id?: unknown }[] = [];
    const from = (table: string) => {
      const rows = db.from(table);
      return {
        ...rows,
        then: undefined,
        select: rows.select,
        update(values: Record<string, unknown>) {
          const update: (typeof updates)[number] = { table, values };
          updates.push(update);
          return {
            eq: async (_column: string, id: unknown) => {
              update.id = id;
              return { data: null, error: null };
            },
          };
        },
      };
    };
    return { db: { from } as never, updates };
  }

  it("ties the stored file to it again and writes its place back", async () => {
    const file = path.join(dir, "Lease.pdf");
    const { db, updates } = recordingDb(file);
    const store = createFolderStore(db, { kind: "library", userId: "u1" });
    const [document] = await store.documents();

    await store.fileStayed(document);

    expect(linkLocalFile).toHaveBeenCalledWith("local/key", file);
    expect(updates).toEqual([
      { table: "documents", values: { local_path: file, local_size: 3, local_mtime_ms: 1 }, id: "d1" },
    ]);
  });

  it("writes its place back even when the stored file cannot be tied to it", async () => {
    const file = path.join(dir, "Lease.pdf");
    const { db, updates } = recordingDb(file);
    const store = createFolderStore(db, { kind: "library", userId: "u1" });
    const [document] = await store.documents();
    linkLocalFile.mockRejectedValueOnce(new Error("the link could not be written"));

    await expect(store.fileStayed(document)).rejects.toThrow("the link could not be written");
    expect(updates.map((update) => update.values.local_path)).toEqual([file]);
  });
});
