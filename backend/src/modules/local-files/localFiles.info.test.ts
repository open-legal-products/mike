import { describe, expect, it } from "vitest";
import type { Db } from "../../lib/supabase";
import { getDocumentPath } from "./localFiles.info";

type Row = Record<string, unknown>;

/** Answers `from(table)…maybeSingle()` with the row whose columns equal every `eq`. */
function fakeDb(tables: Record<string, Row[]>): Db {
  return {
    from(table: string) {
      const wanted: [string, unknown][] = [];
      const query = {
        select: () => query,
        eq(column: string, value: unknown) {
          wanted.push([column, value]);
          return query;
        },
        async maybeSingle() {
          const row = (tables[table] ?? []).find((candidate) =>
            wanted.every(([column, value]) => candidate[column] === value),
          );
          return { data: row ?? null, error: null };
        },
      };
      return query;
    },
  } as unknown as Db;
}

const ask = (db: Db, documentId = "doc-1", userId = "user-1") => getDocumentPath(db, { userId, documentId });

describe("where a document's file is", () => {
  const file = {
    id: "doc-1",
    user_id: "user-1",
    local_path: "/Mike/Library/Lease.docx",
    local_storage_key: "documents/user-1/doc-1/source.docx",
    current_version_id: "v1",
  };
  const firstVersion = { id: "v1", document_id: "doc-1", storage_path: "documents/user-1/doc-1/source.docx" };

  it("is the file in the folder, which is the document as it stands", async () => {
    const db = fakeDb({ documents: [file], document_versions: [firstVersion] });
    expect(await ask(db)).toEqual({ ok: true, data: { path: "/Mike/Library/Lease.docx", current: true } });
  });

  // An edit made in Mike is a new version with its own stored file. Until it
  // becomes the file in the folder, that file is the document as it was.
  it("says when the file holds an earlier state than the current version", async () => {
    const db = fakeDb({
      documents: [{ ...file, current_version_id: "v2" }],
      document_versions: [
        firstVersion,
        { id: "v2", document_id: "doc-1", storage_path: "documents/user-1/doc-1/edited.docx" },
      ],
    });
    expect(await ask(db)).toEqual({ ok: true, data: { path: "/Mike/Library/Lease.docx", current: false } });
  });

  it("has no file for a document Mike keeps itself", async () => {
    const db = fakeDb({
      documents: [{ ...file, local_path: null, local_storage_key: null }],
      document_versions: [firstVersion],
    });
    expect(await ask(db)).toEqual({ ok: true, data: { path: null, current: false } });
  });

  it("does not answer for someone else's document", async () => {
    const db = fakeDb({ documents: [file], document_versions: [firstVersion] });
    expect(await ask(db, "doc-1", "user-2")).toMatchObject({ ok: false });
  });
});
