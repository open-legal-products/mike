import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyAcross, moveMikeFolder, startLocalFiles, stopLocalFiles, syncLocalFiles } from "./localFiles.sync";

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
      expect(await moving).toEqual({ ok: true, folder: path.join(base, "elsewhere", "Mike") });
      // And the move ends with a look at everything, at the new place.
      await vi.waitFor(() => expect(held).toHaveLength(3));
    } finally {
      for (const release of held) release();
    }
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
