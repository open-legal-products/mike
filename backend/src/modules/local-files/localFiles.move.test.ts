import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  copyAcross,
  moveMikeFolder,
  relocateProjectFolder,
  removeCopied,
  inAProjectFolder,
  startLocalFiles,
  stopLocalFiles,
  syncLocalFiles,
} from "./localFiles.sync";
import { setMikeFolder } from "./localFiles.paths";

// See localFiles.sync.test.ts: a test worker talks to its runner over the
// channel that starting lets go of.
vi.mock("./localFiles.chosen", async (original) => ({
  ...(await original<typeof import("./localFiles.chosen")>()),
  listenForChosenFolders: vi.fn(),
  stopListeningForChosenFolders: vi.fn(),
}));

let base: string;

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "mike-move-"));
});

afterEach(async () => {
  await stopLocalFiles();
  vi.unstubAllEnvs();
  await fs.rm(base, { recursive: true, force: true });
});

// A project made from a folder of the person's own reads everything under
// that folder. The Mike folder put in it would be read as that project's.
describe("a place for the Mike folder", () => {
  it("is not in a folder that a project is made from, by a link to it either", async () => {
    const from = path.join(base, "home", "Mike");
    const matter = path.join(base, "Matters", "Acme");
    await fs.mkdir(path.join(from, "Projects", "Globex"), { recursive: true });
    await fs.mkdir(path.join(matter, "Leases"), { recursive: true });
    await fs.mkdir(path.join(base, "disk"));
    await fs.symlink(matter, path.join(base, "shortcut"));
    const read = [path.join(from, "Library"), path.join(from, "Projects", "Globex"), matter];
    const at = (parent: string) => inAProjectFolder(read, from, path.join(parent, "Mike"));

    expect(await at(matter)).toBe(true);
    expect(await at(path.join(matter, "Leases"))).toBe(true);
    expect(await at(path.join(base, "shortcut"))).toBe(true);
    // Beside the project, on another disk, and where Mike's own folders are read.
    expect(await at(path.join(base, "Matters"))).toBe(false);
    expect(await at(path.join(base, "disk"))).toBe(false);
    expect(await inAProjectFolder(read, from, path.join(from, "Projects", "Globex", "Mike"))).toBe(false);
  });
});

describe("moving the Mike folder", () => {
  // A look at the folders while they are half way between two places would
  // find documents missing at each, and remove their records.
  it("starts no look at the folders until the move is over", async () => {
    const from = path.join(base, "home", "Mike");
    await fs.mkdir(path.join(from, "Library"), { recursive: true });
    await fs.writeFile(path.join(from, "Library", "Lease.pdf"), "the lease");
    await fs.mkdir(path.join(base, "elsewhere"));
    vi.stubEnv("MIKE_LOCAL_FILES", "1");
    vi.stubEnv("MIKE_FOLDER", from);
    // Every pass, and the move, begin by asking who this computer's Mike
    // belongs to. Holding that answer back holds each of them in turn.
    const held: Array<() => void> = [];
    const answer = () => new Promise((resolve) => held.push(() => resolve({ data: [] })));
    const db = { from: () => ({ select: () => ({ order: () => ({ limit: answer }) }) }) };

    try {
      startLocalFiles(() => db as never);
      await vi.waitFor(() => expect(held).toHaveLength(1));
      // A pass is running, and another is asked for behind it.
      const queued = syncLocalFiles({ everything: true });
      const moving = moveMikeFolder(path.join(base, "elsewhere"));
      // The move has looked at where it is going and is waiting for the pass.
      await new Promise((resolve) => setTimeout(resolve, 50));
      held[0]();
      await queued;
      // The move is now asking, with the files already at the new place.
      await vi.waitFor(() => expect(held).toHaveLength(2));
      expect(await fs.readdir(path.join(base, "elsewhere", "Mike", "Library"))).toEqual(["Lease.pdf"]);

      await syncLocalFiles({ everything: true });
      await syncLocalFiles();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(held).toHaveLength(2);

      held[1]();
      expect(await moving).toEqual({ ok: true, folder: path.join(base, "elsewhere", "Mike"), left: 0 });
      // And the move ends with a look at everything, at the new place.
      await vi.waitFor(() => expect(held).toHaveLength(3));
    } finally {
      for (const release of held) release();
    }
  });
});

describe("moving the Mike folder while the folders are first being read", () => {
  // Asked for before the pass under way has read which folders the projects
  // are made from: nothing is known to be in the way yet.
  it("does not go into a project's folder that the pass was still to read", async () => {
    const from = path.join(base, "home", "Mike");
    const matter = path.join(base, "Matters", "Acme");
    await fs.mkdir(path.join(from, "Library"), { recursive: true });
    await fs.mkdir(matter, { recursive: true });
    vi.stubEnv("MIKE_LOCAL_FILES", "1");
    vi.stubEnv("MIKE_FOLDER", from);
    setMikeFolder(from);
    // Who this computer's Mike belongs to is held back, and the pass with it.
    let release = () => {};
    const who = new Promise((resolve) => (release = () => resolve({ data: [{ user_id: "u1" }], error: null })));
    const rows: Record<string, unknown[]> = {
      projects: [{ id: "p1", name: "Acme", local_folder: matter, local_folder_kind: "existing" }],
    };
    /** Answers every question with the table's rows, and one row asked for with none. */
    const table = (name: string) => {
      let one = false;
      const asked: object = new Proxy(
        {},
        {
          get: (_target, step) => {
            if (step === "then") {
              const answer = name === "user_profiles" ? who : Promise.resolve({ data: one ? null : (rows[name] ?? []), error: null });
              return answer.then.bind(answer);
            }
            return () => {
              if (step === "maybeSingle" || step === "single") one = true;
              return asked;
            };
          },
        },
      );
      return asked;
    };
    const db = { from: table, rpc: () => table("rpc") };

    try {
      startLocalFiles(() => db as never);
      const moving = moveMikeFolder(matter);
      // The move has looked at where it is going and is waiting for the pass.
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();

      expect(await moving).toEqual({ ok: false, reason: "in_project" });
      // Still where it was, and nothing of it in the project's folder.
      expect(await fs.readdir(from)).toContain("Library");
      expect(await fs.readdir(matter)).toEqual([]);
      // And the next move asked for is not taken for one already under way.
      expect(await moveMikeFolder(matter)).toEqual({ ok: false, reason: "in_project" });
    } finally {
      release();
    }
  });
});

describe("pointing a project at its folder while the Mike folder is moved", () => {
  // The move rewrites where every project's folder is recorded. Read before
  // the move had finished, a project's folder would be the one it had, and
  // nothing recorded in it would be found under that to follow.
  it("reads where the project is only once the move is over", async () => {
    const from = path.join(base, "home", "Mike");
    await fs.mkdir(path.join(from, "Library"), { recursive: true });
    await fs.mkdir(path.join(base, "elsewhere"));
    vi.stubEnv("MIKE_LOCAL_FILES", "1");
    vi.stubEnv("MIKE_FOLDER", from);
    // A move earlier in this file left the folder's place set for the process.
    setMikeFolder(from);
    const held: Array<() => void> = [];
    const answer = () => new Promise((resolve) => held.push(() => resolve({ data: [] })));
    const db = { from: () => ({ select: () => ({ order: () => ({ limit: answer }) }) }) };
    let asked = 0;
    const askedDb = {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => {
                asked += 1;
                return { data: null, error: null };
              },
            }),
          }),
        }),
      }),
    };

    try {
      startLocalFiles(() => db as never);
      await vi.waitFor(() => expect(held).toHaveLength(1));
      const moving = moveMikeFolder(path.join(base, "elsewhere"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      held[0]();
      // The move has moved the files and is about to rewrite the records.
      await vi.waitFor(() => expect(held).toHaveLength(2));

      const located = relocateProjectFolder(askedDb as never, {
        userId: "u1",
        projectId: "p1",
        folder: path.join(base, "elsewhere"),
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(asked).toBe(0);

      held[1]();
      expect(await moving).toMatchObject({ ok: true });
      expect(await located).toEqual({ ok: false, reason: "not_found" });
      expect(asked).toBe(1);
    } finally {
      for (const release of held) release();
    }
  });
});

describe("moving the Mike folder to another disk", () => {
  it("copies it, then removes the original", async () => {
    const from = path.join(base, "home", "Mike");
    await fs.mkdir(path.join(from, "Library", "Leases"), { recursive: true });
    await fs.writeFile(path.join(from, "Library", "Leases", "Lease.pdf"), "the lease");
    await fs.mkdir(path.join(base, "disk"));
    vi.stubEnv("MIKE_LOCAL_FILES", "1");
    vi.stubEnv("MIKE_FOLDER", from);
    setMikeFolder(from);
    const db = { from: () => ({ select: () => ({ order: () => ({ limit: async () => ({ data: [] }) }) }) }) };
    const rename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      if (String(source) === from) throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
      return rename(source, target);
    });
    try {
      startLocalFiles(() => db as never);
      const to = path.join(base, "disk", "Mike");
      expect(await moveMikeFolder(path.join(base, "disk"))).toEqual({ ok: true, folder: to, left: 0 });
      expect(await fs.readFile(path.join(to, "Library", "Leases", "Lease.pdf"), "utf8")).toBe("the lease");
      expect(await fs.readdir(path.join(base, "home"))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  // The old folder could not be read to be cleared (a disk that went away
  // once everything was copied). The move is done; how much is still at the
  // old place is not known, and the answer says that and not "nothing".
  it("says it does not know what stayed when the old folder could not be cleared", async () => {
    const from = path.join(base, "home", "Mike");
    await fs.mkdir(path.join(from, "Library"), { recursive: true });
    await fs.writeFile(path.join(from, "Library", "Lease.pdf"), "the lease");
    await fs.mkdir(path.join(base, "disk"));
    vi.stubEnv("MIKE_LOCAL_FILES", "1");
    vi.stubEnv("MIKE_FOLDER", from);
    setMikeFolder(from);
    const db = { from: () => ({ select: () => ({ order: () => ({ limit: async () => ({ data: [] }) }) }) }) };
    const rename = fs.rename.bind(fs);
    const readdir = fs.readdir.bind(fs) as (...args: unknown[]) => Promise<unknown>;
    let listings = 0;
    const spies = [
      vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
        if (String(source) === from) throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
        return rename(source, target);
      }),
      // Everything under it is listed before and after the copy, and then
      // once more to clear it: that third listing is the one that fails.
      vi.spyOn(fs, "readdir").mockImplementation((async (...args: unknown[]) => {
        const options = args[1] as { recursive?: boolean } | undefined;
        if (String(args[0]) === from && options?.recursive && ++listings > 2) {
          throw Object.assign(new Error("input/output error"), { code: "EIO" });
        }
        return readdir(...args);
      }) as never),
    ];
    try {
      startLocalFiles(() => db as never);
      const to = path.join(base, "disk", "Mike");
      expect(await moveMikeFolder(path.join(base, "disk"))).toEqual({ ok: true, folder: to, left: null });
      expect(await fs.readFile(path.join(to, "Library", "Lease.pdf"), "utf8")).toBe("the lease");
      expect(await fs.readFile(path.join(from, "Library", "Lease.pdf"), "utf8")).toBe("the lease");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  // A file that could not be taken from the old folder (open in another
  // program) stays there. The move is still done, and the answer says how
  // many stayed, so that the person can be told.
  it("says how many files stayed in the old folder", async () => {
    const from = path.join(base, "home", "Mike");
    await fs.mkdir(path.join(from, "Library"), { recursive: true });
    await fs.writeFile(path.join(from, "Library", "Lease.pdf"), "the lease");
    await fs.writeFile(path.join(from, "Library", "Memo.docx"), "a memo");
    await fs.mkdir(path.join(base, "disk"));
    vi.stubEnv("MIKE_LOCAL_FILES", "1");
    vi.stubEnv("MIKE_FOLDER", from);
    setMikeFolder(from);
    const db = { from: () => ({ select: () => ({ order: () => ({ limit: async () => ({ data: [] }) }) }) }) };
    const rename = fs.rename.bind(fs);
    const unlink = fs.unlink.bind(fs);
    const held = path.join(from, "Library", "Lease.pdf");
    const spies = [
      vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
        if (String(source) === from) throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
        return rename(source, target);
      }),
      vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
        if (String(file) === held) throw Object.assign(new Error("in use"), { code: "EBUSY" });
        return unlink(file);
      }),
    ];
    try {
      startLocalFiles(() => db as never);
      const to = path.join(base, "disk", "Mike");
      expect(await moveMikeFolder(path.join(base, "disk"))).toEqual({ ok: true, folder: to, left: 1 });
      expect(await fs.readFile(path.join(to, "Library", "Lease.pdf"), "utf8")).toBe("the lease");
      expect(await fs.readFile(held, "utf8")).toBe("the lease");
      await expect(fs.stat(path.join(from, "Library", "Memo.docx"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("removing the original of a Mike folder that was copied", () => {
  async function copied() {
    const from = path.join(base, "Mike");
    const to = path.join(base, "disk", "Mike");
    await fs.mkdir(path.join(from, "Library", "Leases"), { recursive: true });
    await fs.writeFile(path.join(from, "Library", "Leases", "Lease.pdf"), "the lease");
    await fs.writeFile(path.join(from, "Library", "Memo.docx"), "a memo");
    await fs.mkdir(path.dirname(to));
    return { from, to, seen: await copyAcross(from, to) };
  }
  const later = (file: string) => fs.utimes(file, new Date(), new Date(Date.now() + 5000));

  it("removes what was copied and the folders it was in", async () => {
    const { from, to, seen } = await copied();
    expect(await removeCopied(from, to, seen)).toBe(0);
    await expect(fs.stat(from)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(to, "Library", "Memo.docx"), "utf8")).toBe("a memo");
  });

  // Saved, or put there, after the copy was checked and before the original
  // was cleared away: it goes across as it now is, and is not removed unread.
  it("takes across a file that was saved or added after the copy was made", async () => {
    const { from, to, seen } = await copied();
    const lease = path.join(from, "Library", "Leases", "Lease.pdf");
    await fs.writeFile(lease, "the lease, as amended today");
    await later(lease);
    await fs.writeFile(path.join(from, "Library", "New.pdf"), "added just now");

    expect(await removeCopied(from, to, seen)).toBe(0);

    expect(await fs.readFile(path.join(to, "Library", "Leases", "Lease.pdf"), "utf8")).toBe(
      "the lease, as amended today",
    );
    expect(await fs.readFile(path.join(to, "Library", "New.pdf"), "utf8")).toBe("added just now");
    await expect(fs.stat(from)).rejects.toMatchObject({ code: "ENOENT" });
  });

  // Saved again while it was being taken across: it is left where it is,
  // with what it says, and counted.
  it("leaves in place a file that is still being saved", async () => {
    const { from, to, seen } = await copied();
    const lease = path.join(from, "Library", "Leases", "Lease.pdf");
    await fs.writeFile(lease, "the lease, as amended today");
    await later(lease);
    const copyFile = fs.copyFile.bind(fs);
    const spy = vi.spyOn(fs, "copyFile").mockImplementation(async (source, target, mode) => {
      await copyFile(source, target, mode);
      await fs.writeFile(lease, "the lease, as amended again a moment later");
      await fs.utimes(lease, new Date(), new Date(Date.now() + 9000));
    });
    try {
      expect(await removeCopied(from, to, seen)).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readFile(lease, "utf8")).toBe("the lease, as amended again a moment later");
    // Everything else went.
    expect(await fs.readdir(path.join(from, "Library"))).toEqual(["Leases"]);
  });
});

describe("copying the Mike folder to another disk", () => {
  async function tree() {
    const from = path.join(base, "Mike");
    await fs.mkdir(path.join(from, "Library", "Leases"), { recursive: true });
    await fs.writeFile(path.join(from, "Library", "Leases", "Lease.pdf"), "the lease");
    return from;
  }

  it("copies everything to a place that was not there", async () => {
    const from = await tree();
    const to = path.join(base, "disk", "Mike");
    await fs.mkdir(path.dirname(to));
    await copyAcross(from, to);
    expect(await fs.readFile(path.join(to, "Library", "Leases", "Lease.pdf"), "utf8")).toBe("the lease");
  });

  // Something was put there between the check and the copy. It is someone
  // else's: it is neither written over nor cleared away.
  it("leaves alone a place that something has been put in meanwhile", async () => {
    const from = await tree();
    const to = path.join(base, "disk", "Mike");
    await fs.mkdir(path.join(to, "Library"), { recursive: true });
    await fs.writeFile(path.join(to, "Library", "Theirs.pdf"), "someone else's");

    await expect(copyAcross(from, to)).rejects.toMatchObject({ code: "EEXIST" });

    expect(await fs.readdir(path.join(to, "Library"))).toEqual(["Theirs.pdf"]);
    expect(await fs.readFile(path.join(to, "Library", "Theirs.pdf"), "utf8")).toBe("someone else's");
  });

  // The copy was taken before the save, and the original is removed once
  // the copy is made: the save would be lost. The move is given up instead.
  it("gives up, keeping the original, when a file was saved in it while it was copied", async () => {
    const from = await tree();
    const to = path.join(base, "disk", "Mike");
    await fs.mkdir(path.dirname(to));
    const lease = path.join(from, "Library", "Leases", "Lease.pdf");
    const cp = fs.cp.bind(fs);
    const spy = vi.spyOn(fs, "cp").mockImplementation(async (source, target, options) => {
      await cp(source, target, options);
      await fs.writeFile(lease, "the lease, as amended today");
    });
    try {
      await expect(copyAcross(from, to)).rejects.toThrow("changed while it was copied");
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readFile(lease, "utf8")).toBe("the lease, as amended today");
    expect(await fs.readdir(path.dirname(to))).toEqual([]);
  });

  it("clears away half a copy, which is its own", async () => {
    const from = await tree();
    const to = path.join(base, "disk", "Mike");
    await fs.mkdir(path.dirname(to));
    const cp = vi.spyOn(fs, "cp").mockImplementation(async (_from, target) => {
      await fs.mkdir(path.join(String(target), "Leases"), { recursive: true });
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    });
    try {
      await expect(copyAcross(from, to)).rejects.toMatchObject({ code: "ENOSPC" });
    } finally {
      cp.mockRestore();
    }
    expect(await fs.readdir(path.dirname(to))).toEqual([]);
  });
});
