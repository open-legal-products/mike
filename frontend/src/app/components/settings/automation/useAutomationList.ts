import { useCallback, useEffect, useRef, useState } from "react";

/**
 * A list of a settings section (schedules, tokens, agents) that the person
 * also changes in place. A read that started before a change is not shown
 * over it: it is read again, so a row just made does not vanish behind an
 * older answer. Of overlapping reads, the newest wins.
 */
export function useAutomationList<T>(read: () => Promise<T[]>, onError: (error: unknown) => void) {
  const [rows, setRows] = useState<T[] | null>(null);
  const [failed, setFailed] = useState(false);
  const changes = useRef(0);
  const reads = useRef(0);
  const reportError = useRef(onError);
  reportError.current = onError;

  const load = useCallback(async () => {
    const own = ++reads.current;
    setFailed(false);
    try {
      for (;;) {
        const before = changes.current;
        const next = await read();
        if (own !== reads.current) return;
        if (before === changes.current) {
          setRows(next);
          return;
        }
      }
    } catch (error) {
      if (own !== reads.current) return;
      setFailed(true);
      reportError.current(error);
    }
  }, [read]);

  useEffect(() => {
    setRows(null);
    void load();
  }, [load]);

  /** Change the shown rows after a change the server confirmed. */
  const change = useCallback((update: (current: T[] | null) => T[] | null) => {
    changes.current += 1;
    setRows(update);
  }, []);

  return { rows, failed, load, change };
}
