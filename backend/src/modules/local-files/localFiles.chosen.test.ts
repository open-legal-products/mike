import { EventEmitter } from "events";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FOLDER_CHOSEN,
  chosenFolder,
  listenForChosenFolders,
  noteChosenFolder,
  stopListeningForChosenFolders,
} from "./localFiles.chosen";

const folder = (name: string) => path.join(os.tmpdir(), "chosen", name);

afterEach(() => {
  stopListeningForChosenFolders(new EventEmitter());
  vi.useRealTimers();
});

describe("folders the person chose", () => {
  it("knows only a folder it was told of", async () => {
    noteChosenFolder(folder("Lease"));
    expect(await chosenFolder(folder("Lease"), 0)).toBe(folder("Lease"));
    expect(await chosenFolder(folder("Other"), 0)).toBeNull();
    // Neither a parent nor a folder inside it.
    expect(await chosenFolder(path.dirname(folder("Lease")), 0)).toBeNull();
    expect(await chosenFolder(path.join(folder("Lease"), "Drafts"), 0)).toBeNull();
  });

  it("gives the folder as it was told, whatever way the request spells it", async () => {
    noteChosenFolder(folder("Lease"));
    const spelled = path.join(folder("Lease"), "Drafts", "..");
    expect(await chosenFolder(spelled, 0)).toBe(folder("Lease"));
  });

  it("takes no path that is not a whole one", async () => {
    noteChosenFolder("Lease");
    expect(await chosenFolder("Lease", 0)).toBeNull();
    expect(await chosenFolder("", 0)).toBeNull();
  });

  it("waits a moment for the window's word to arrive after the request", async () => {
    const asked = chosenFolder(folder("Late"), 5_000);
    noteChosenFolder(folder("Other"));
    noteChosenFolder(folder("Late"));
    expect(await asked).toBe(folder("Late"));
  });

  it("gives up when no word comes", async () => {
    vi.useFakeTimers();
    const asked = chosenFolder(folder("Never"), 3_000);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await asked).toBeNull();
  });

  it("keeps the latest choices and lets the oldest go", async () => {
    for (let index = 0; index < 70; index += 1) noteChosenFolder(folder(`n${index}`));
    expect(await chosenFolder(folder("n0"), 0)).toBeNull();
    expect(await chosenFolder(folder("n69"), 0)).toBe(folder("n69"));
  });

  it("hears of them from the process that started this one, and from nothing else", async () => {
    const parent = Object.assign(new EventEmitter(), { channel: { unref: vi.fn() } });
    listenForChosenFolders(parent);
    listenForChosenFolders(parent);
    expect(parent.listenerCount("message")).toBe(1);
    expect(parent.channel.unref).toHaveBeenCalled();
    parent.emit("message", { type: FOLDER_CHOSEN, folder: folder("Told") });
    parent.emit("message", { type: "something-else", folder: folder("Ignored") });
    parent.emit("message", { type: FOLDER_CHOSEN, folder: 7 });
    parent.emit("message", "text");
    parent.emit("message", null);
    expect(await chosenFolder(folder("Told"), 0)).toBe(folder("Told"));
    expect(await chosenFolder(folder("Ignored"), 0)).toBeNull();
    stopListeningForChosenFolders(parent);
    expect(parent.listenerCount("message")).toBe(0);
    expect(await chosenFolder(folder("Told"), 0)).toBeNull();
  });
});
