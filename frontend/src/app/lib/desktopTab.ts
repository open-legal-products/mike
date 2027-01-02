/**
 * The desktop app shows each page in a tab of its own window. A page tells the
 * window what its tab should show, and can ask for another tab. In a browser
 * there is no bridge and every function here does nothing.
 */

/** The icons a tab can show; the desktop app draws nothing else. */
export type DesktopTabIcon =
    | "chat"
    | "ide"
    | "project"
    | "library"
    | "tabular-review"
    | "skill"
    | "playbook"
    | "history"
    | "settings"
    | "document";

export type DesktopTabPatch = {
    title?: string;
    icon?: DesktopTabIcon;
    /** An answer is being written in this tab. */
    busy?: boolean;
    /** Where the page beside the sidebar starts, from the window's left edge. */
    contentStart?: number;
    dark?: boolean;
};

/** The person's folders, as far as a page may reach them (see desktopFiles.ts). */
export type DesktopFilesBridge = {
    show: (documentId: string) => Promise<boolean>;
    trash: (documentId: string) => Promise<boolean>;
    trashFolder: (scope: "library" | "project", folderId: string) => Promise<boolean>;
    trashProjectFolder: (projectId: string) => Promise<boolean>;
    open: (target: "mike" | "library" | "exports" | { project: string }) => Promise<boolean>;
    chooseFolder: () => Promise<string | null>;
    pathFor: (file: File) => string;
};

export type DesktopBridge = {
    platform?: string;
    updateTab?: (patch: DesktopTabPatch) => void;
    openTab?: (target: string, options?: { background?: boolean }) => void;
    files?: DesktopFilesBridge;
};

declare global {
    interface Window {
        mikeDesktop?: DesktopBridge;
    }
}

export function desktopBridge(): DesktopBridge | null {
    return typeof window === "undefined" ? null : (window.mikeDesktop ?? null);
}

const SECTIONS: [prefix: string, title: string, icon: DesktopTabIcon][] = [
    ["/assistant/chat", "Chat", "chat"],
    ["/assistant", "Home", "chat"],
    ["/ide", "IDE", "ide"],
    ["/projects", "Projects", "project"],
    ["/library", "Library", "library"],
    ["/tabular-reviews", "Tabular Review", "tabular-review"],
    ["/skills", "Skills", "skill"],
    ["/playbooks", "Playbooks", "playbook"],
    ["/history", "History", "history"],
    ["/settings", "Settings", "settings"],
];

/** The chat a path shows, in or out of a project. */
export function chatIdOfPath(pathname: string): string | null {
    const match =
        /^\/assistant\/chat\/([^/]+)\/?$/.exec(pathname) ??
        /^\/projects\/[^/]+\/assistant\/chat\/([^/]+)\/?$/.exec(pathname);
    return match ? decodeURIComponent(match[1]) : null;
}

/**
 * What a tab shows for a path when the page has no name of its own: the
 * section's name and icon. A page inside a project keeps the project icon,
 * apart from its chats and reviews.
 */
export function describeDesktopTab(pathname: string): {
    title: string;
    icon: DesktopTabIcon;
} {
    const inProject = /^\/projects\/[^/]+\/(.+)$/.exec(pathname);
    if (inProject) {
        if (inProject[1].startsWith("assistant")) {
            return { title: "Chat", icon: "chat" };
        }
        if (inProject[1].startsWith("tabular-reviews")) {
            return { title: "Tabular Review", icon: "tabular-review" };
        }
        return { title: "Project", icon: "project" };
    }
    if (/^\/projects\/[^/]+\/?$/.test(pathname)) {
        return { title: "Project", icon: "project" };
    }
    for (const [prefix, title, icon] of SECTIONS) {
        if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
            return { title, icon };
        }
    }
    return { title: "Mike", icon: "chat" };
}

type NewTabClick = {
    metaKey: boolean;
    ctrlKey: boolean;
    button: number;
};

/**
 * Whether this page can open tabs of its own: in the desktop app, not in a
 * browser. A control that is not a link answers a middle click only then;
 * in a browser a middle click on it does nothing, as it always did.
 */
export function opensTabs(): boolean {
    return Boolean(desktopBridge()?.openTab);
}

/**
 * For a control that is not a link: in the desktop app, a Command-click
 * (Control-click on Windows) or a middle click opens `href` in a new tab
 * behind this one. Returns whether it did, so the caller can skip its own
 * navigation. Links need none of this: the window gives them a tab itself.
 */
export function openedInNewTab(event: NewTabClick, href: string): boolean {
    const bridge = desktopBridge();
    if (!bridge?.openTab) return false;
    const modifier = bridge.platform === "darwin" ? event.metaKey : event.ctrlKey;
    if (!modifier && event.button !== 1) return false;
    bridge.openTab(href, { background: true });
    return true;
}

// The names of what the page is showing (a project, a review inside it), set
// by the components that know them. The most specific one names the tab.
// Chats are named from the chat list instead.
type NameEntry = { name: string; specificity: number };
const names = new Map<symbol, NameEntry>();
const nameListeners = new Set<() => void>();
let pageName: string | null = null;

function recomputeName() {
    let best: NameEntry | null = null;
    for (const entry of names.values()) {
        if (!best || entry.specificity >= best.specificity) best = entry;
    }
    const next = best?.name ?? null;
    if (next === pageName) return;
    pageName = next;
    for (const listener of nameListeners) listener();
}

/**
 * Offers a name for the tab and returns how to withdraw it. A page inside
 * another (a review in a project) passes a higher `specificity`.
 */
export function offerDesktopTabName(name: string, specificity = 0) {
    const key = Symbol("tab name");
    const trimmed = name.trim();
    if (trimmed) names.set(key, { name: trimmed, specificity });
    recomputeName();
    return () => {
        names.delete(key);
        recomputeName();
    };
}

export function getDesktopTabName() {
    return pageName;
}

export function subscribeDesktopTabName(listener: () => void) {
    nameListeners.add(listener);
    return () => {
        nameListeners.delete(listener);
    };
}
