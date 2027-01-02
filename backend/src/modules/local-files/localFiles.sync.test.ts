import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureMikeFolder,
  relocateProjectFolder,
  settleProjectFolders,
  startLocalFiles,
  stopLocalFiles,
  syncLocalFiles,
} from "./localFiles.sync";
import { oneFolderAtATime, releaseProjectFolder, withholdProjectFolder } from "./localFiles.attaching";

// Starting listens for chosen folders on the channel to the process that
// started this one, and lets go of that channel so that listening is not what
// keeps the backend running. A test worker talks to its runner over the same
// channel, and would be free to exit before it had reported.
vi.mock("./localFiles.chosen", async (original) => ({
  ...(await original<typeof import("./localFiles.chosen")>()),
  listenForChosenFolders: vi.fn(),
  stopListeningForChosenFolders: vi.fn(),
}));

afterEach(async () => {
  await stopLocalFiles();
  vi.unstubAllEnvs();
});

describe("starting to keep folders in step", () => {
  // An install that is not the desktop app must start whatever state its
  // database settings are in: it has no folders, so it asks for nothing.
  it("asks for no database where there are no folders", () => {
    vi.stubEnv("MIKE_LOCAL_FILES", "");
    const connect = vi.fn(() => {
      throw new Error("MIKE_DATABASE_URL is required when DB_DRIVER=postgres");
    });
    expect(() => startLocalFiles(connect)).not.toThrow();
    expect(connect).not.toHaveBeenCalled();
  });
});

describe("asking for a look at the folders", () => {
  // Someone who asks while a pass is running is promised the one after it,
  // and is not told "done" before that one has finished, whoever started it.
  it("waits for the pass after the one that was running", async () => {
    vi.stubEnv("MIKE_LOCAL_FILES", "1");
    vi.stubEnv("MIKE_FOLDER", path.join(os.tmpdir(), "mike-sync-test"));
    // Each pass begins by asking who this computer's Mike belongs to. The
    // answer is held back here, which holds the pass; with nobody set up yet
    // the pass then ends without touching a folder.
    const held: Array<() => void> = [];
    const answer = () => new Promise((resolve) => held.push(() => resolve({ data: [] })));
    const db = { from: () => ({ select: () => ({ order: () => ({ limit: answer }) }) }) };

    try {
      startLocalFiles(() => db as never);
      await vi.waitFor(() => expect(held).toHaveLength(1));
      let told = false;
      const asked = syncLocalFiles({ everything: true }).then(() => {
        told = true;
      });

      held[0]();
      await vi.waitFor(() => expect(held).toHaveLength(2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(told).toBe(false);

      held[1]();
      await asked;
      expect(told).toBe(true);
    } finally {
      for (const release of held) release();
    }
  });
});

describe("the parts of the Mike folder", () => {
  let mike: string;
  const recorded = (rows: unknown[]) => {
    const rowsOf = { eq: () => rowsOf, is: () => rowsOf, not: () => rowsOf, limit: async () => ({ data: rows, error: null }) };
    return { from: () => ({ select: () => rowsOf }) } as never;
  };

  afterEach(async () => {
    await fs.rm(mike, { recursive: true, force: true });
  });

  it("are made where they are not, on a first start", async () => {
    mike = await fs.mkdtemp(path.join(os.tmpdir(), "mike-parts-"));
    vi.stubEnv("MIKE_FOLDER", mike);
    await ensureMikeFolder(recorded([]), "u1");
    expect((await fs.readdir(mike)).sort()).toEqual(["Exports", "Library", "Projects"]);
  });

  // The person renamed the Library in Finder, or its disk is away. An empty
  // one made in its place would be read as every document in it deleted.
  it("leave out a Library that has gone while documents are recorded in it", async () => {
    mike = await fs.mkdtemp(path.join(os.tmpdir(), "mike-parts-"));
    vi.stubEnv("MIKE_FOLDER", mike);
    await fs.mkdir(path.join(mike, "Library old"));
    await ensureMikeFolder(recorded([{ id: "d1" }]), "u1");
    expect((await fs.readdir(mike)).sort()).toEqual(["Exports", "Library old", "Projects"]);
  });
});

describe("a project whose record did not follow the Mike folder when it moved", () => {
  let base: string;
  const fakeDb = () => {
    const writes: { table: string; values: Record<string, unknown> }[] = [];
    const rows = { eq: () => rows, then: (done: (value: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(done) };
    const db = {
      from: (table: string) => ({
        select: () => rows,
        update(values: Record<string, unknown>) {
          writes.push({ table, values });
          return { eq: async () => ({ data: null, error: null }) };
        },
      }),
    };
    return { db: db as never, writes };
  };

  async function moved() {
    base = await fs.mkdtemp(path.join(os.tmpdir(), "mike-followed-"));
    const mike = path.join(base, "new", "Mike");
    vi.stubEnv("MIKE_LOCAL_FILES", "1");
    vi.stubEnv("MIKE_FOLDER", mike);
    await fs.mkdir(path.join(mike, "Projects", "Acme"), { recursive: true });
    return { mike, old: path.join(base, "old", "Mike", "Projects", "Acme") };
  }

  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  it("is told where its folder now is", async () => {
    const { mike, old } = await moved();
    const row = { id: "p1", name: "Acme", local_folder: old, local_folder_kind: "new" };
    const { db, writes } = fakeDb();
    await settleProjectFolders(db, [row]);
    const there = path.join(mike, "Projects", "Acme");
    expect(row.local_folder).toBe(there);
    expect(writes[0]).toEqual({ table: "projects", values: { local_folder: there } });
  });

  it("is left alone when another project has the folder of that name", async () => {
    const { mike, old } = await moved();
    const row = { id: "p1", name: "Acme", local_folder: old, local_folder_kind: "new" };
    const other = { id: "p2", name: "Acme", local_folder: path.join(mike, "Projects", "Acme"), local_folder_kind: "new" };
    const { db, writes } = fakeDb();
    await settleProjectFolders(db, [row, other]);
    expect(row.local_folder).toBe(old);
    expect(writes).toEqual([]);
  });

  it("is left alone while its folder is still where it was", async () => {
    const { old } = await moved();
    await fs.mkdir(old, { recursive: true });
    const row = { id: "p1", name: "Acme", local_folder: old, local_folder_kind: "new" };
    const { db, writes } = fakeDb();
    await settleProjectFolders(db, [row]);
    expect(row.local_folder).toBe(old);
    expect(writes).toEqual([]);
  });
});

describe("a project that has no folder yet", () => {
  let mike: string;
  type Placed = { name: string; local_folder: string | null; local_folder_kind: string | null };

  /** The projects as the database holds them now, which may be ahead of what a pass read. */
  function projectsDb(stored: Map<string, Placed>) {
    const db = {
      from: () => ({
        update(values: Partial<Placed>) {
          let id = "";
          let onlyWithout = false;
          const query = {
            eq(_column: string, value: string) {
              id = value;
              return query;
            },
            is() {
              onlyWithout = true;
              return query;
            },
            async select() {
              const row = stored.get(id);
              if (!row || (onlyWithout && row.local_folder !== null)) return { data: [], error: null };
              Object.assign(row, values);
              return { data: [{ id }], error: null };
            },
          };
          return query;
        },
        select() {
          let id = "";
          const query = {
            eq(_column: string, value: string) {
              id = value;
              return query;
            },
            async maybeSingle() {
              const row = stored.get(id);
              return { data: row ? { id, ...row } : null, error: null };
            },
          };
          return query;
        },
      }),
    };
    return db as never;
  }

  const without = (id: string, name: string) => ({ id, name, local_folder: null as string | null, local_folder_kind: null as string | null });

  beforeEach(async () => {
    mike = await fs.mkdtemp(path.join(os.tmpdir(), "mike-place-"));
    vi.stubEnv("MIKE_LOCAL_FILES", "1");
    vi.stubEnv("MIKE_FOLDER", mike);
  });

  afterEach(async () => {
    await fs.rm(mike, { recursive: true, force: true });
  });

  it("is given one in the Mike folder", async () => {
    const row = without("p1", "Acme");
    const stored = new Map([["p1", { name: "Acme", local_folder: null, local_folder_kind: null } as Placed]]);
    await settleProjectFolders(projectsDb(stored), [row], "u1");
    const folder = path.join(mike, "Projects", "Acme");
    expect(row).toMatchObject({ local_folder: folder, local_folder_kind: "new" });
    expect(stored.get("p1")).toMatchObject({ local_folder: folder, local_folder_kind: "new" });
    expect(await fs.readdir(path.join(mike, "Projects"))).toEqual(["Acme"]);
  });

  // Made from a folder of the person's own, and given it after the pass had
  // read the project without one: that folder is the project's, and the one
  // made here is not left behind.
  it("keeps the folder it was given while the pass was at work", async () => {
    const row = without("p1", "Acme");
    const chosen = path.join(mike, "elsewhere", "Acme matter");
    const stored = new Map([["p1", { name: "Acme", local_folder: chosen, local_folder_kind: "existing" } as Placed]]);
    await settleProjectFolders(projectsDb(stored), [row], "u1");
    expect(stored.get("p1")).toMatchObject({ local_folder: chosen, local_folder_kind: "existing" });
    expect(row).toMatchObject({ local_folder: chosen, local_folder_kind: "existing" });
    expect(await fs.readdir(path.join(mike, "Projects"))).toEqual([]);
  });

  it("is left alone while a request is giving that person's project a folder", async () => {
    const row = without("p1", "Acme");
    const stored = new Map([["p1", { name: "Acme", local_folder: null, local_folder_kind: null } as Placed]]);
    await oneFolderAtATime("u1", () => settleProjectFolders(projectsDb(stored), [row], "u1"));
    expect(row.local_folder).toBeNull();
    expect(await fs.readdir(mike)).toEqual([]);
    // Another person's request is not a reason to wait.
    await oneFolderAtATime("u2", () => settleProjectFolders(projectsDb(stored), [row], "u1"));
    expect(row.local_folder).toBe(path.join(mike, "Projects", "Acme"));
  });

  it("is left without one while it is waiting to be taken back", async () => {
    const row = without("p1", "Acme");
    const stored = new Map([["p1", { name: "Acme", local_folder: null, local_folder_kind: null } as Placed]]);
    withholdProjectFolder("p1");
    try {
      await settleProjectFolders(projectsDb(stored), [row], "u1");
      expect(row.local_folder).toBeNull();
    } finally {
      releaseProjectFolder("p1");
    }
    await settleProjectFolders(projectsDb(stored), [row], "u1");
    expect(row.local_folder).toBe(path.join(mike, "Projects", "Acme"));
  });

  // A name the disk refuses, or a project that cannot be told: said, and the
  // other projects are still given their folders and read.
  it("does not stop the others when one cannot be given a folder", async () => {
    const first = without("p1", "Refused");
    const second = without("p2", "Globex");
    const stored = new Map([
      ["p1", { name: "Refused", local_folder: null, local_folder_kind: null } as Placed],
      ["p2", { name: "Globex", local_folder: null, local_folder_kind: null } as Placed],
    ]);
    const mkdir = fs.mkdir.bind(fs);
    const spy = vi.spyOn(fs, "mkdir").mockImplementation(async (dir, options) => {
      if (path.basename(String(dir)) === "Refused") throw Object.assign(new Error("name too long"), { code: "ENAMETOOLONG" });
      return mkdir(dir, options);
    });
    try {
      await expect(settleProjectFolders(projectsDb(stored), [first, second], "u1")).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(first.local_folder).toBeNull();
    expect(second.local_folder).toBe(path.join(mike, "Projects", "Globex"));
  });

  // A name as long as a project may have is still a folder that can be made.
  it("is given a folder whatever the length of its name", async () => {
    const name = "Smith v. " + "案".repeat(85);
    const row = without("p1", name);
    const stored = new Map([["p1", { name, local_folder: null, local_folder_kind: null } as Placed]]);
    await settleProjectFolders(projectsDb(stored), [row], "u1");
    expect(row.local_folder).not.toBeNull();
    expect((await fs.stat(row.local_folder!)).isDirectory()).toBe(true);
  });
});

describe("a project that was renamed in Mike", () => {
  let mike: string;

  /**
   * A database that answers every read with no rows, and refuses the writes
   * and reads of the tables named.
   */
  function fakeDb(refuse: { write?: string[]; read?: string[] }) {
    const writes: { table: string; values: Record<string, unknown> }[] = [];
    const db = {
      from(table: string) {
        const failed = { data: null, error: { message: "the database is away" } };
        const read = refuse.read?.includes(table) ? failed : { data: [], error: null };
        const rows = { eq: () => rows, then: (done: (value: typeof read) => unknown) => Promise.resolve(read).then(done) };
        return {
          select: () => rows,
          update(values: Record<string, unknown>) {
            writes.push({ table, values });
            const wrote = refuse.write?.includes(table) ? failed : { data: null, error: null };
            return { eq: async () => wrote };
          },
        };
      },
    };
    return { db: db as never, writes };
  }

  async function project(folderName: string, name: string) {
    mike = await fs.mkdtemp(path.join(os.tmpdir(), "mike-rename-"));
    vi.stubEnv("MIKE_LOCAL_FILES", "1");
    vi.stubEnv("MIKE_FOLDER", mike);
    const folder = path.join(mike, "Projects", folderName);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "Lease.pdf"), "the lease");
    return { id: "p1", name, local_folder: folder, local_folder_kind: "new" };
  }

  afterEach(async () => {
    await fs.rm(mike, { recursive: true, force: true });
  });

  it("gives its folder the new name and says so to the project", async () => {
    const row = await project("Acme", "Acme lease");
    const { db, writes } = fakeDb({});
    await settleProjectFolders(db, [row]);
    const renamed = path.join(mike, "Projects", "Acme lease");
    expect(await fs.readdir(path.join(mike, "Projects"))).toEqual(["Acme lease"]);
    expect(row.local_folder).toBe(renamed);
    expect(writes[0]).toEqual({ table: "projects", values: { local_folder: renamed } });
  });

  // Nothing says the folder has a new name, so it has its old one: the
  // project still reads its folder, and the next look tries again.
  it("puts the folder's name back when the project cannot be told", async () => {
    const row = await project("Acme", "Acme lease");
    const { db } = fakeDb({ write: ["projects"] });
    await settleProjectFolders(db, [row]);
    expect(await fs.readdir(path.join(mike, "Projects"))).toEqual(["Acme"]);
    expect(row.local_folder).toBe(path.join(mike, "Projects", "Acme"));
    expect(await fs.readFile(path.join(row.local_folder, "Lease.pdf"), "utf8")).toBe("the lease");
  });

  // Neither could be done: the database was away and the old name would
  // not go back (the folder was in use). The project reads its folder as
  // missing, which removes nothing, and the next look tells it again.
  it("tells the project on a later look when the name could not be put back either", async () => {
    const row = await project("Acme", "Acme lease");
    const away = fakeDb({ write: ["projects"] });
    const renamed = path.join(mike, "Projects", "Acme lease");
    const rename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(from) === renamed) throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
      return rename(from, to);
    });
    try {
      await settleProjectFolders(away.db, [row]);
    } finally {
      spy.mockRestore();
    }
    expect(row.local_folder).toBe(path.join(mike, "Projects", "Acme"));
    expect(await fs.readdir(path.join(mike, "Projects"))).toEqual(["Acme lease"]);

    const back = fakeDb({});
    await settleProjectFolders(back.db, [row]);

    expect(row.local_folder).toBe(renamed);
    expect(back.writes[0]).toEqual({ table: "projects", values: { local_folder: renamed } });
    expect(await fs.readFile(path.join(renamed, "Lease.pdf"), "utf8")).toBe("the lease");
  });

  // The folder under its new name was given to another project meanwhile
  // (the person pointed that one at it). Two projects on one folder would
  // read and write the same files: this one stays missing instead.
  it("does not follow its folder to a place another project has been given", async () => {
    const row = await project("Acme", "Acme lease");
    const away = fakeDb({ write: ["projects"] });
    const renamed = path.join(mike, "Projects", "Acme lease");
    const rename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(from) === renamed) throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
      return rename(from, to);
    });
    try {
      await settleProjectFolders(away.db, [row]);
    } finally {
      spy.mockRestore();
    }
    const old = path.join(mike, "Projects", "Acme");
    expect(row.local_folder).toBe(old);
    const other = { id: "p2", name: "Globex", local_folder: renamed, local_folder_kind: "existing" };

    const back = fakeDb({});
    await settleProjectFolders(back.db, [row, other]);

    expect(row.local_folder).toBe(old);
    expect(back.writes).toEqual([]);
    // And it is not followed there later either: what was remembered is dropped.
    await settleProjectFolders(back.db, [row]);
    expect(row.local_folder).toBe(old);
    expect(back.writes).toEqual([]);
  });

  // The project knows its folder's new place. Records of what is in it that
  // could not be rewritten are found again there by the next look, so this
  // does not fail the pass or leave the project pointing at nothing.
  it("keeps the project on its renamed folder when the records in it cannot be rewritten", async () => {
    const row = await project("Acme", "Acme lease");
    const { db } = fakeDb({ read: ["project_subfolders"] });
    await expect(settleProjectFolders(db, [row])).resolves.toBeUndefined();
    const renamed = path.join(mike, "Projects", "Acme lease");
    expect(row.local_folder).toBe(renamed);
    expect(await fs.readdir(path.join(mike, "Projects"))).toEqual(["Acme lease"]);
  });
});

describe("a project whose folder the person points out", () => {
  let base: string;
  type Row = Record<string, unknown>;

  /**
   * Answers every read of a table with its rows, notes every write, and
   * refuses the writes of the tables named.
   */
  function tableDb(tables: Record<string, Row[]>, refuse: { write?: string[] } = {}) {
    const writes: { table: string; values: Row }[] = [];
    const failed = { data: null, error: { message: "the database is away" } };
    const db = {
      from(table: string) {
        let written: Row | null = null;
        const chain = {
          select: () => chain,
          eq: () => chain,
          not: () => chain,
          update(values: Row) {
            written = values;
            writes.push({ table, values });
            return chain;
          },
          maybeSingle: async () => ({ data: tables[table]?.[0] ?? null, error: null }),
          then(done: (value: unknown) => unknown) {
            const answer = written
              ? refuse.write?.includes(table)
                ? failed
                : { data: null, error: null }
              : { data: tables[table] ?? [], error: null };
            return Promise.resolve(answer).then(done);
          },
        };
        return chain;
      },
    };
    return { db: db as never, writes };
  }

  /** A project recorded at a folder that is gone, with one document in it. */
  async function lostProject() {
    base = await fs.mkdtemp(path.join(os.tmpdir(), "mike-locate-"));
    const from = path.join(base, "Matters", "Acme");
    const to = path.join(base, "Archive", "Acme");
    await fs.mkdir(to, { recursive: true });
    const tables = {
      projects: [{ id: "p1", local_folder: from }],
      documents: [
        { id: "d1", local_path: path.join(from, "Leases", "Lease.pdf"), local_size: 9, local_storage_key: null },
      ],
    };
    return { from, to, tables };
  }
  const locate = (db: never, folder: string) =>
    relocateProjectFolder(db, { userId: "u1", projectId: "p1", folder });

  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  it("is told where its folder is, and the documents in it follow", async () => {
    const { to, tables } = await lostProject();
    await fs.mkdir(path.join(to, "Leases"));
    await fs.writeFile(path.join(to, "Leases", "Lease.pdf"), "the lease");
    const { db, writes } = tableDb(tables);

    expect(await locate(db, to)).toEqual({ ok: true });

    // The project first, with what kind of folder it is now in the same write.
    expect(writes[0]).toEqual({ table: "projects", values: { local_folder: to, local_folder_kind: "existing" } });
    expect(writes.slice(1)).toEqual([
      { table: "documents", values: { local_path: path.join(to, "Leases", "Lease.pdf") } },
    ]);
  });

  // Every recorded path would be moved to where no file is, and the next
  // look at the folder would take the documents for deleted.
  it("refuses a folder that holds none of the project's documents", async () => {
    const { to, tables } = await lostProject();
    await fs.writeFile(path.join(to, "Someone else's.pdf"), "another matter");
    const { db, writes } = tableDb(tables);

    expect(await locate(db, to)).toEqual({ ok: false, reason: "not_this_project" });
    expect(writes).toEqual([]);

    const empty = path.join(base, "Empty");
    await fs.mkdir(empty);
    expect(await locate(db, empty)).toEqual({ ok: false, reason: "not_this_project" });
    expect(writes).toEqual([]);
  });

  // Tidied as well as moved: the document is known by its name and size.
  it("knows the folder by a document that was moved about inside it", async () => {
    const { to, tables } = await lostProject();
    await fs.writeFile(path.join(to, "Lease.pdf"), "the lease");
    const { db } = tableDb(tables);
    expect(await locate(db, to)).toEqual({ ok: true });
  });

  // Matters share file names. A file of the same name that is not the
  // document would be taken for it, changed, and the rest for deleted.
  it("asks before taking a folder it knows only by the names in it", async () => {
    const { to, tables } = await lostProject();
    await fs.mkdir(path.join(to, "Leases"));
    await fs.writeFile(path.join(to, "Leases", "Lease.pdf"), "another matter's lease");
    const { db, writes } = tableDb(tables);

    expect(await locate(db, to)).toEqual({ ok: false, reason: "only_names" });
    expect(writes).toEqual([]);
  });

  // Moved and then edited: the person says it is the folder.
  it("takes a folder known only by names once the person has said it is the one", async () => {
    const { to, tables } = await lostProject();
    await fs.mkdir(path.join(to, "Leases"));
    await fs.writeFile(path.join(to, "Leases", "Lease.pdf"), "the lease, as amended");
    const { db, writes } = tableDb(tables);

    expect(await relocateProjectFolder(db, { userId: "u1", projectId: "p1", folder: to, confirmed: true })).toEqual({
      ok: true,
    });
    expect(writes[0]).toEqual({ table: "projects", values: { local_folder: to, local_folder_kind: "existing" } });
  });

  it("does not take a folder with none of the documents, whatever the person says", async () => {
    const { to, tables } = await lostProject();
    await fs.writeFile(path.join(to, "Someone else's.pdf"), "another matter");
    const { db, writes } = tableDb(tables);

    expect(await relocateProjectFolder(db, { userId: "u1", projectId: "p1", folder: to, confirmed: true })).toEqual({
      ok: false,
      reason: "not_this_project",
    });
    expect(writes).toEqual([]);
  });

  // One document that is still what it was is enough to know the folder by.
  it("does not ask when one document is as recorded, though others were edited", async () => {
    const { from, to, tables } = await lostProject();
    tables.documents.push({
      id: "d2",
      local_path: path.join(from, "Leases", "Schedule.docx"),
      local_size: 4,
      local_storage_key: null,
    });
    await fs.mkdir(path.join(to, "Leases"));
    await fs.writeFile(path.join(to, "Leases", "Lease.pdf"), "the lease, as amended");
    await fs.writeFile(path.join(to, "Leases", "Schedule.docx"), "rent");
    const { db } = tableDb(tables);

    expect(await locate(db, to)).toEqual({ ok: true });
  });

  it("takes any folder for a project with no documents on record", async () => {
    const { to, tables } = await lostProject();
    const { db } = tableDb({ ...tables, documents: [] });
    expect(await locate(db, to)).toEqual({ ok: true });
  });

  it("does not answer for a project that is not there", async () => {
    const { to } = await lostProject();
    const { db, writes } = tableDb({ projects: [], documents: [] });
    expect(await locate(db, to)).toEqual({ ok: false, reason: "not_found" });
    expect(writes).toEqual([]);
  });

  // A project that could not be told is not said to have been, and nothing
  // recorded in it is moved to a folder the project does not read.
  it("says so when the project could not be told, and moves nothing else", async () => {
    const { to, tables } = await lostProject();
    await fs.mkdir(path.join(to, "Leases"));
    await fs.writeFile(path.join(to, "Leases", "Lease.pdf"), "the lease");
    const { db, writes } = tableDb(tables, { write: ["projects"] });

    await expect(locate(db, to)).rejects.toThrow("record project folder failed");

    expect(writes.map((write) => write.table)).toEqual(["projects"]);
  });
});
