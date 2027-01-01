import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { settleProjectFolders, startLocalFiles, stopLocalFiles, syncLocalFiles } from "./localFiles.sync";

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
