import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "../../lib/supabase";
import { oneFolderAtATime } from "./localFiles.attaching";
import { getDocumentPath, onDisk, summarizeFolder } from "./localFiles.info";
import { folderRefusal } from "./localFiles.paths";
import { scanFolder } from "./localFiles.scan";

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

describe("whether a folder can become a project", () => {
  let base: string;

  /**
   * Where these folders are made: the temporary folder, unless that is one
   * no project can be made from. On macOS it is under /private, a system
   * folder, and every folder here would be refused for that alone. There
   * they are made beside the installed packages, which nothing checks in.
   */
  async function fixtureParent(): Promise<string> {
    const temporary = await fs.realpath(os.tmpdir());
    const usable =
      folderRefusal(path.join(temporary, "mike-folder-x", "Acme"), {
        home: os.homedir(),
        mikeFolder: null,
        projects: [],
      }) === null;
    if (usable) return temporary;
    const beside = path.join(process.cwd(), "node_modules", ".cache", "mike-tests");
    await fs.mkdir(beside, { recursive: true });
    return fs.realpath(beside);
  }

  beforeEach(async () => {
    // As the disk names it, so that a refusal is about the folder and not
    // about a temporary directory that is itself reached through a link.
    base = await fs.realpath(await fs.mkdtemp(path.join(await fixtureParent(), "mike-folder-")));
  });

  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  /** Answers the list of the person's projects, or fails to. */
  function projectsDb(answer: { data: unknown; error: unknown }): Db {
    const query = {
      select: () => query,
      eq: () => query,
      then: (resolve: (value: typeof answer) => unknown) => Promise.resolve(answer).then(resolve),
    };
    return { from: () => query } as unknown as Db;
  }

  it("counts what a free folder holds", async () => {
    const folder = path.join(base, "Globex");
    await fs.mkdir(path.join(folder, "Leases"), { recursive: true });
    await fs.writeFile(path.join(folder, "Leases", "Lease.pdf"), "the lease");
    await fs.writeFile(path.join(folder, "notes.txt"), "notes");
    const summary = await summarizeFolder(projectsDb({ data: [], error: null }), { userId: "u1", folder });
    expect(summary).toEqual({ ok: true, folder, name: "Globex", documents: 1, folders: 1, otherFiles: 1, unread: 0 });
  });

  // Folders nested deeper than Mike reads are said, not passed over as empty.
  it("says when part of the folder was not looked in", async () => {
    const folder = path.join(base, "Deep");
    const names = Array.from({ length: 34 }, (_, index) => `d${index + 1}`);
    const at = (depth: number) => path.join(folder, ...names.slice(0, depth));
    await fs.mkdir(at(34), { recursive: true });
    await fs.writeFile(path.join(at(32), "Seen.pdf"), "seen");
    await fs.writeFile(path.join(at(33), "Unseen.pdf"), "not seen");

    const scan = await scanFolder(folder);
    expect(scan.files.map((file) => file.name)).toEqual(["Seen.pdf"]);
    expect(scan.unread).toEqual([at(33)]);
    const summary = await summarizeFolder(projectsDb({ data: [], error: null }), { userId: "u1", folder });
    expect(summary).toMatchObject({ ok: true, documents: 1, unread: 1 });
  });

  // A list that could not be read says nothing of which folders are taken.
  it("does not pass a folder when the other projects could not be read", async () => {
    const folder = path.join(base, "Acme");
    await fs.mkdir(folder);
    const db = projectsDb({ data: null, error: { message: "connection lost" } });
    await expect(summarizeFolder(db, { userId: "u1", folder })).rejects.toThrow("list projects failed");
  });

  // The check reads the person's projects and the write comes later. Two
  // requests for one folder would both pass a check made before either wrote.
  it("gives a folder to only one of two projects asked for at once", async () => {
    const folder = path.join(base, "Acme");
    await fs.mkdir(folder);
    const projects: { id: string; name: string; local_folder: string }[] = [];
    const query = {
      select: () => query,
      eq: () => query,
      then: (resolve: (value: unknown) => unknown) =>
        Promise.resolve({ data: [...projects], error: null }).then(resolve),
    };
    const db = { from: () => query } as unknown as Db;
    const make = async (id: string) => {
      const summary = await summarizeFolder(db, { userId: "u1", folder });
      if (!summary.ok) return summary.refusal.reason;
      await new Promise((resolve) => setTimeout(resolve, 10)); // The project is being made.
      projects.push({ id, name: id, local_folder: summary.folder });
      return "made";
    };

    expect(
      await Promise.all([oneFolderAtATime("u1", () => make("p1")), oneFolderAtATime("u1", () => make("p2"))]),
    ).toEqual(["made", "inside_project"]);
    expect(projects.map((project) => project.id)).toEqual(["p1"]);
  });

  it("keeps one person's turn from waiting on another's, or on one that failed", async () => {
    const order: string[] = [];
    let release = () => {};
    const held = oneFolderAtATime("u1", () => new Promise<void>((resolve) => (release = resolve)));
    const other = oneFolderAtATime("u2", async () => void order.push("u2"));
    const next = oneFolderAtATime("u1", async () => void order.push("u1 next"));
    await other;
    expect(order).toEqual(["u2"]);
    release();
    await held;
    await next;
    await expect(oneFolderAtATime("u1", async () => Promise.reject(new Error("failed")))).rejects.toThrow("failed");
    await oneFolderAtATime("u1", async () => void order.push("u1 after a failure"));
    expect(order).toEqual(["u2", "u1 next", "u1 after a failure"]);
  });

  // A link to a project's folder is that folder under another name.
  it.skipIf(process.platform === "win32")("refuses a link to another project's folder", async () => {
    const folder = path.join(base, "Acme");
    const alias = path.join(base, "AcmeAlias");
    await fs.mkdir(path.join(folder, "Leases"), { recursive: true });
    await fs.symlink(folder, alias, "dir");
    const db = projectsDb({ data: [{ id: "p1", name: "Acme", local_folder: folder }], error: null });

    const refused = { reason: "inside_project", projectId: "p1", projectName: "Acme" };
    expect(await summarizeFolder(db, { userId: "u1", folder: alias })).toMatchObject({ ok: false, refusal: refused });
    expect(await summarizeFolder(db, { userId: "u1", folder: path.join(alias, "Leases") })).toMatchObject({
      ok: false,
      refusal: refused,
    });
    // Its own project is not in its own way (Locate folder).
    expect(await summarizeFolder(db, { userId: "u1", folder: alias, exceptProjectId: "p1" })).toMatchObject({
      ok: true,
    });
  });

  // A project's folder that is away for now (its disk is not connected) is
  // still at the place its path leads to, links and all.
  it.skipIf(process.platform === "win32")(
    "refuses the folder above a project's that is away and was reached through a link",
    async () => {
      const real = path.join(base, "real");
      const alias = path.join(base, "alias");
      await fs.mkdir(real);
      await fs.symlink(real, alias, "dir");
      const recorded = path.join(alias, "Matter"); // Not there just now.
      expect(await onDisk(recorded)).toBe(path.join(real, "Matter"));
      expect(await onDisk(path.join(recorded, "Leases", "2024"))).toBe(path.join(real, "Matter", "Leases", "2024"));
      const db = projectsDb({ data: [{ id: "p1", name: "Matter", local_folder: recorded }], error: null });

      const refused = { reason: "contains_project", projectId: "p1", projectName: "Matter" };
      expect(await summarizeFolder(db, { userId: "u1", folder: alias })).toMatchObject({ ok: false, refusal: refused });
      expect(await summarizeFolder(db, { userId: "u1", folder: real })).toMatchObject({ ok: false, refusal: refused });
      // And the same once it is back.
      await fs.mkdir(path.join(real, "Matter"));
      expect(await summarizeFolder(db, { userId: "u1", folder: real })).toMatchObject({ ok: false, refusal: refused });
    },
  );

  // A link to a system folder is that folder.
  it.skipIf(process.platform === "win32")("refuses a link to a system folder", async () => {
    const alias = path.join(base, "SystemDocs");
    await fs.symlink("/usr", alias, "dir");
    const db = projectsDb({ data: [], error: null });
    expect(await summarizeFolder(db, { userId: "u1", folder: "/usr" })).toMatchObject({
      ok: false,
      refusal: { reason: "system" },
    });
    expect(await summarizeFolder(db, { userId: "u1", folder: alias })).toMatchObject({
      ok: false,
      refusal: { reason: "system" },
    });
  });
});
