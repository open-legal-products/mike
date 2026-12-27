"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

const DIVIDER_WIDTH = 1;

/**
 * Two panes side by side, joined into one card: a hairline parts them, and
 * doubles as a mouse, touch, and keyboard handle. Stacked, each is its own
 * card. globals.css squares the edges that meet the line.
 */
export function PlaybookPanels({
  sidebar,
  children,
  variant = "sidebar",
  resizeLabel = "Resize rules panel",
}: {
  /**
   * The adjustable pane. When null the main content fills the row, and stays
   * mounted when the pane appears beside it.
   */
  sidebar: ReactNode;
  children: ReactNode;
  /** "trailing" puts the adjustable pane on the right, as a run's document. */
  variant?: "sidebar" | "trailing";
  resizeLabel?: string;
}) {
  const isTrailing = variant === "trailing";
  const hasPane = sidebar != null;
  const minWidth = isTrailing ? 320 : 160;
  const defaultWidth = isTrailing ? 448 : 360;
  const direction = isTrailing ? -1 : 1;
  const sidebarId = useId();
  const layoutRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointerId: number; x: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [layoutWidth, setLayoutWidth] = useState(0);
  const [preferredWidth, setPreferredWidth] = useState(defaultWidth);
  const maxWidth = layoutWidth
    ? Math.max(minWidth, layoutWidth - 320 - DIVIDER_WIDTH)
    : defaultWidth;
  const width = Math.min(preferredWidth, maxWidth);

  useEffect(() => {
    const layout = layoutRef.current;
    if (!layout || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      setLayoutWidth(entry.contentRect.width);
    });
    observer.observe(layout);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!dragging) return;
    const { cursor, userSelect } = document.body.style;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    const stop = () => {
      drag.current = null;
      setDragging(false);
    };
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("blur", stop);
      document.body.style.cursor = cursor;
      document.body.style.userSelect = userSelect;
    };
  }, [dragging]);

  function resize(next: number) {
    setPreferredWidth(Math.min(maxWidth, Math.max(minWidth, next)));
  }

  function stopDragging() {
    drag.current = null;
    setDragging(false);
  }

  const adjustablePane = (
    <div
      id={sidebarId}
      className="flex min-h-0 min-w-0 flex-col [&>section]:flex-1"
    >
      {sidebar}
    </div>
  );

  return (
    <div
      className={`${isTrailing ? "@container/run-layout" : "@container/playbook-panels"} flex min-h-0 min-w-0 flex-1 flex-col`}
    >
      <div
        ref={layoutRef}
        data-slot="playbook-panels"
        data-variant={variant}
        style={{ "--panel-width": `${width}px` } as CSSProperties}
        // Outside the 2px that keeps the cards' shadows, the cards' edges line
        // up with the page's title on the left and its header's buttons on
        // the right, both 12px in.
        className={
          isTrailing
            ? hasPane
              ? "grid min-h-0 flex-1 grid-cols-1 gap-1.5 overflow-y-auto @[41rem]/run-layout:grid-cols-[minmax(0,1fr)_1px_var(--panel-width)] @[41rem]/run-layout:gap-0 @[41rem]/run-layout:overflow-hidden"
              : "grid min-h-0 flex-1 grid-cols-1"
            : "mx-2.5 mb-3 grid min-h-0 flex-1 grid-cols-1 gap-1.5 overflow-y-auto p-0.5 @[48rem]:grid-cols-[var(--panel-width)_1px_minmax(0,1fr)] @[48rem]:gap-0 @[48rem]:overflow-hidden"
        }
      >
        {isTrailing ? children : adjustablePane}
        {hasPane && (
          <div
            role="separator"
            data-slot="playbook-panels-divider"
            aria-label={resizeLabel}
            aria-orientation="vertical"
            aria-controls={sidebarId}
            aria-valuemin={minWidth}
            aria-valuemax={Math.round(maxWidth)}
            aria-valuenow={Math.round(width)}
            aria-valuetext={`${Math.round(width)} pixels`}
            tabIndex={0}
            title="Drag to resize, or use the left and right arrow keys"
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              event.currentTarget.focus();
              event.currentTarget.setPointerCapture(event.pointerId);
              drag.current = { pointerId: event.pointerId, x: event.clientX };
              setDragging(true);
            }}
            onPointerMove={(event) => {
              if (drag.current?.pointerId !== event.pointerId) return;
              const delta = event.clientX - drag.current.x;
              setPreferredWidth((current) =>
                Math.min(
                  maxWidth,
                  Math.max(
                    minWidth,
                    Math.min(current, maxWidth) + delta * direction,
                  ),
                ),
              );
              drag.current.x = event.clientX;
            }}
            onPointerUp={(event) => {
              if (drag.current?.pointerId !== event.pointerId) return;
              event.currentTarget.releasePointerCapture(event.pointerId);
              stopDragging();
            }}
            onPointerCancel={stopDragging}
            onLostPointerCapture={stopDragging}
            onKeyDown={(event) => {
              const next = {
                ArrowLeft: width - 24 * direction,
                ArrowRight: width + 24 * direction,
                Home: minWidth,
                End: maxWidth,
              }[event.key];
              if (next === undefined) return;
              event.preventDefault();
              resize(next);
            }}
            // A hairline to look at, with a wider strip to grab, as between
            // the Assistant's two chats.
            className={`group relative z-10 hidden w-px touch-none cursor-col-resize bg-gray-200 focus-visible:outline-none ${isTrailing ? "@[41rem]/run-layout:block" : "@[48rem]:block"}`}
          >
            <div className="absolute inset-y-0 -left-1.5 -right-1.5" />
            <div
              className={`pointer-events-none absolute inset-y-0 -left-px -right-px transition-colors group-focus-visible:bg-blue-600 ${dragging ? "bg-blue-600" : "group-hover:bg-blue-600/60"}`}
            />
          </div>
        )}
        {isTrailing ? hasPane && adjustablePane : children}
      </div>
    </div>
  );
}
