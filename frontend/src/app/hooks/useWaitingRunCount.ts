"use client";

import { useEffect, useState } from "react";
import { getWaitingRunCount } from "@/app/lib/mikeApi";

/** How often the sidebar re-reads how many runs wait for the person. */
export const WAITING_RUN_POLL_MS = 60_000;

const RUNS_CHANGED_EVENT = "mike:runs-changed";

/**
 * Tell every waiting-run count on the page to re-read: after something that
 * can change it, such as starting, cancelling or listing (which settles) runs.
 */
export function notifyRunsChanged(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(RUNS_CHANGED_EVENT));
}

/**
 * How many runs in the workspace wait for the person to answer or approve
 * something. Re-read every minute while the page is visible, when the page
 * becomes visible again, when `notifyRunsChanged` is called, and when
 * `refreshKey` changes (the sidebar passes the page path: answering a run
 * happens in its chat, which does not announce it). Zero while unknown: a
 * count that cannot be read is not worth an error in the sidebar.
 */
export function useWaitingRunCount(
  workspace: string | undefined,
  enabled = true,
  refreshKey?: string,
): number {
  // Keyed by workspace, so another workspace's count never shows while the
  // new one is read.
  const [state, setState] = useState<{ workspace: string | undefined; count: number }>({
    workspace,
    count: 0,
  });
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    // Reads can overlap (the interval, a change, the page showing again):
    // only the latest one's answer is shown, never an older one after it.
    let latest = 0;
    const read = () => {
      if (document.visibilityState === "hidden") return;
      const own = ++latest;
      getWaitingRunCount(workspace)
        .then((count) => {
          if (!cancelled && own === latest) setState({ workspace, count });
        })
        .catch(() => {
          // The Runs page reports failures; the sidebar count stays quiet.
        });
    };
    read();
    const timer = setInterval(read, WAITING_RUN_POLL_MS);
    window.addEventListener(RUNS_CHANGED_EVENT, read);
    document.addEventListener("visibilitychange", read);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener(RUNS_CHANGED_EVENT, read);
      document.removeEventListener("visibilitychange", read);
    };
  }, [workspace, enabled, refreshKey]);
  return enabled && state.workspace === workspace ? state.count : 0;
}
