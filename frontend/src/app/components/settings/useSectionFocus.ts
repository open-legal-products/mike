"use client";

import { useCallback, useEffect, useRef } from "react";
import { usePathname } from "next/navigation";

/**
 * Wait for the chosen section to mount. Route compilation and page data may
 * take arbitrarily longer than a short timer; DOM arrival is the readiness
 * signal. The caller cancels observation on another choice or unmount.
 */
function focusWhenMounted(id: string): () => void {
    const observer = new MutationObserver(focusWhenReady);
    function focusWhenReady() {
        const target = document.getElementById(id);
        if (!target) return;
        observer.disconnect();
        target.scrollIntoView({ block: "start", behavior: "smooth" });
        if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
        target.focus({ preventScroll: true });
    }
    observer.observe(document.body, { childList: true, subtree: true });
    focusWhenReady();
    return () => observer.disconnect();
}

/**
 * Scrolls to and focuses the section a settings address names in its hash,
 * once its page has mounted. It belongs to the settings frame, which stays
 * across pages: the overview's search, where an address is chosen, is gone by
 * the time the section appears. Going anywhere else first cancels it.
 */
export function useSectionFocus(): (href: string) => void {
    const pathname = usePathname();
    const pending = useRef<{ path: string; cancel: () => void } | null>(null);

    const cancel = useCallback(() => {
        pending.current?.cancel();
        pending.current = null;
    }, []);

    useEffect(() => {
        if (pending.current && pathname !== pending.current.path) cancel();
    }, [pathname, cancel]);

    useEffect(() => cancel, [cancel]);

    return useCallback(
        (href: string) => {
            cancel();
            const [path, id] = href.split("#");
            if (id) pending.current = { path, cancel: focusWhenMounted(id) };
        },
        [cancel],
    );
}
