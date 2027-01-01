import path from "path";

/**
 * The folders the person has named to the app through the system itself: its
 * folder picker, or a folder dropped on the window. The app's main process
 * tells the backend of each over the channel between the two processes. No
 * request can add one, so a request can point only at a folder the person
 * chose: the path it carries is looked up here and never used itself.
 */
const KEPT = 64;
const chosen = new Map<string, string>();
const waiting = new Set<{ key: string; found: (folder: string) => void }>();

export const FOLDER_CHOSEN = "mike:folder-chosen";

export function noteChosenFolder(folder: string): void {
  if (!path.isAbsolute(folder)) return;
  const told = path.resolve(folder);
  chosen.delete(told);
  chosen.set(told, told);
  for (const oldest of chosen.keys()) {
    if (chosen.size <= KEPT) break;
    chosen.delete(oldest);
  }
  for (const waiter of [...waiting]) {
    if (waiter.key === told) waiter.found(told);
  }
}

/**
 * The chosen folder a request means, as the app's main process gave it, or
 * null. The window's word and the page's request travel separately, so a
 * request that arrives first waits a moment for the other.
 */
export async function chosenFolder(requested: string, waitMs = 3_000): Promise<string | null> {
  if (!requested || !path.isAbsolute(requested)) return null;
  const key = path.resolve(requested);
  const known = chosen.get(key);
  if (known) return known;
  return new Promise((resolve) => {
    const waiter = {
      key,
      found: (folder: string) => {
        clearTimeout(timer);
        waiting.delete(waiter);
        resolve(folder);
      },
    };
    const timer = setTimeout(() => {
      waiting.delete(waiter);
      resolve(null);
    }, waitMs);
    waiting.add(waiter);
  });
}

type Channel = {
  on(event: "message", heard: (message: unknown) => void): unknown;
  off(event: "message", heard: (message: unknown) => void): unknown;
  channel?: { unref(): void } | null;
};

function heard(message: unknown): void {
  if (!message || typeof message !== "object") return;
  const { type, folder } = message as { type?: unknown; folder?: unknown };
  if (type === FOLDER_CHOSEN && typeof folder === "string") noteChosenFolder(folder);
}

/** Hear of chosen folders from the process that started this one. */
export function listenForChosenFolders(from: Channel = process): void {
  from.off("message", heard);
  from.on("message", heard);
  // Listening must not be what keeps this process running.
  from.channel?.unref();
}

export function stopListeningForChosenFolders(from: Channel = process): void {
  from.off("message", heard);
  chosen.clear();
}
