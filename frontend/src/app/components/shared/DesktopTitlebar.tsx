"use client";

import { useSyncExternalStore } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { HeaderButtonUI } from "@mike/ui";

type NavigationHistory = EventTarget & {
    canGoBack: boolean;
    canGoForward: boolean;
};

function navigationHistory(): NavigationHistory | null {
    return (
        (globalThis as { navigation?: NavigationHistory }).navigation ?? null
    );
}

function subscribe(onChange: () => void) {
    const history = navigationHistory();
    if (!history) return () => {};
    // Next's app router writes the URL from a useInsertionEffect, and the
    // Navigation API fires currententrychange synchronously inside that
    // pushState or replaceState. React refuses an update scheduled there, so
    // the change is passed on once the commit has finished.
    let subscribed = true;
    const notify = () =>
        queueMicrotask(() => {
            if (subscribed) onChange();
        });
    history.addEventListener("currententrychange", notify);
    return () => {
        subscribed = false;
        history.removeEventListener("currententrychange", notify);
    };
}

// Without the Navigation API there is no way to tell, so both stay usable.
const canGoBack = () => navigationHistory()?.canGoBack ?? true;
const canGoForward = () => navigationHistory()?.canGoForward ?? true;
const notOnServer = () => false;

/**
 * The strip the desktop app keeps clear at the top of its window: it is what
 * the window is dragged by, and holds Back and Forward, which a browser
 * provides itself. The desktop app sets the strip's height and shows the
 * buttons; in a browser the strip has no height and the buttons are not
 * rendered.
 */
export function DesktopTitlebar() {
    const back = useSyncExternalStore(subscribe, canGoBack, notOnServer);
    const forward = useSyncExternalStore(subscribe, canGoForward, notOnServer);
    return (
        <div
            data-slot="desktop-titlebar"
            className="flex h-(--desktop-titlebar-inset) shrink-0 items-center overflow-hidden pl-(--desktop-titlebar-controls-inset)"
        >
            <div data-slot="desktop-history" className="hidden items-center gap-0.5">
                <HeaderButtonUI
                    iconOnly
                    aria-label="Back"
                    title="Back"
                    disabled={!back}
                    onClick={() => window.history.back()}
                >
                    <ChevronLeft aria-hidden="true" className="h-4 w-4" />
                </HeaderButtonUI>
                <HeaderButtonUI
                    iconOnly
                    aria-label="Forward"
                    title="Forward"
                    disabled={!forward}
                    onClick={() => window.history.forward()}
                >
                    <ChevronRight aria-hidden="true" className="h-4 w-4" />
                </HeaderButtonUI>
            </div>
        </div>
    );
}
