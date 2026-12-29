"use client";

import { PillButtonUI } from "@mike/ui";

/**
 * A settings list that did not load: said in place of the list, so an empty
 * list never stands in for one that could not be read.
 */
export function SectionLoadError({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-4">
      <p className="text-sm text-red-600">Mike couldn&apos;t load {what}.</p>
      <PillButtonUI tone="white" size="xs" onClick={onRetry}>
        Try again
      </PillButtonUI>
    </div>
  );
}
