import { afterEach, describe, expect, it, vi } from "vitest";
import {
    chatIdOfPath,
    describeDesktopTab,
    desktopBridge,
    getDesktopTabName,
    offerDesktopTabName,
    openedInNewTab,
    opensTabs,
    subscribeDesktopTabName,
} from "./desktopTab";

afterEach(() => {
    delete window.mikeDesktop;
});

describe("what a desktop tab shows for a path", () => {
    it("names each section and gives it its icon", () => {
        expect(describeDesktopTab("/assistant")).toEqual({ title: "Home", icon: "chat" });
        expect(describeDesktopTab("/assistant/chat/abc")).toEqual({ title: "Chat", icon: "chat" });
        expect(describeDesktopTab("/projects")).toEqual({ title: "Projects", icon: "project" });
        expect(describeDesktopTab("/projects/p1")).toEqual({ title: "Project", icon: "project" });
        expect(describeDesktopTab("/projects/p1/folders/f1")).toEqual({ title: "Project", icon: "project" });
        expect(describeDesktopTab("/projects/p1/assistant/chat/c1")).toEqual({ title: "Chat", icon: "chat" });
        expect(describeDesktopTab("/projects/p1/tabular-reviews/r1")).toEqual({
            title: "Tabular Review",
            icon: "tabular-review",
        });
        expect(describeDesktopTab("/library/files")).toEqual({ title: "Library", icon: "library" });
        expect(describeDesktopTab("/settings/models")).toEqual({ title: "Settings", icon: "settings" });
        expect(describeDesktopTab("/elsewhere")).toEqual({ title: "Mike", icon: "chat" });
    });

    it("finds the chat a path shows, in or out of a project", () => {
        expect(chatIdOfPath("/assistant/chat/abc")).toBe("abc");
        expect(chatIdOfPath("/projects/p1/assistant/chat/c1/")).toBe("c1");
        expect(chatIdOfPath("/assistant")).toBeNull();
        expect(chatIdOfPath("/projects/p1")).toBeNull();
    });
});

describe("the name a page offers for its tab", () => {
    it("uses the most specific name on offer and falls back when it goes", () => {
        const project = offerDesktopTabName("Acme v Globex");
        expect(getDesktopTabName()).toBe("Acme v Globex");
        const review = offerDesktopTabName("Disclosure review", 1);
        expect(getDesktopTabName()).toBe("Disclosure review");
        review();
        expect(getDesktopTabName()).toBe("Acme v Globex");
        project();
        expect(getDesktopTabName()).toBeNull();
    });

    it("keeps the more specific name when a less specific one is offered after it", () => {
        const heard = vi.fn();
        const unsubscribe = subscribeDesktopTabName(heard);
        const review = offerDesktopTabName("Disclosure review", 1);
        const project = offerDesktopTabName("Acme v Globex");
        expect(getDesktopTabName()).toBe("Disclosure review");
        // The name did not change, so nobody is told again.
        expect(heard).toHaveBeenCalledTimes(1);
        review();
        expect(getDesktopTabName()).toBe("Acme v Globex");
        expect(heard).toHaveBeenCalledTimes(2);
        unsubscribe();
        project();
        expect(heard).toHaveBeenCalledTimes(2);
    });

    it("takes a blank name as no name", () => {
        const blank = offerDesktopTabName("   ");
        expect(getDesktopTabName()).toBeNull();
        blank();
        expect(getDesktopTabName()).toBeNull();
    });
});

describe("the desktop bridge", () => {
    it("is absent in a browser and on the server", () => {
        expect(desktopBridge()).toBeNull();
        vi.stubGlobal("window", undefined);
        try {
            expect(desktopBridge()).toBeNull();
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe("a click that asks for a new tab", () => {
    const click = (over: Partial<{ metaKey: boolean; ctrlKey: boolean; button: number }> = {}) => ({
        metaKey: false,
        ctrlKey: false,
        button: 0,
        ...over,
    });

    it("does nothing in a browser", () => {
        expect(openedInNewTab(click({ metaKey: true, ctrlKey: true }), "/projects")).toBe(false);
    });

    it("opens a tab behind this one for a Command-click on a Mac", () => {
        const openTab = vi.fn();
        window.mikeDesktop = { platform: "darwin", openTab };
        expect(openedInNewTab(click(), "/projects")).toBe(false);
        expect(openedInNewTab(click({ ctrlKey: true }), "/projects")).toBe(false);
        expect(openedInNewTab(click({ metaKey: true }), "/projects")).toBe(true);
        expect(openTab).toHaveBeenCalledExactlyOnceWith("/projects", { background: true });
    });

    it("opens tabs of its own in the desktop app only", () => {
        delete window.mikeDesktop;
        expect(opensTabs()).toBe(false);
        window.mikeDesktop = { platform: "darwin" };
        expect(opensTabs()).toBe(false);
        window.mikeDesktop = { platform: "darwin", openTab: vi.fn() };
        expect(opensTabs()).toBe(true);
    });

    it("uses Control on Windows, and the middle button anywhere", () => {
        const openTab = vi.fn();
        window.mikeDesktop = { platform: "win32", openTab };
        expect(openedInNewTab(click({ metaKey: true }), "/library")).toBe(false);
        expect(openedInNewTab(click({ ctrlKey: true }), "/library")).toBe(true);
        expect(openedInNewTab(click({ button: 1 }), "/skills")).toBe(true);
        expect(openTab).toHaveBeenCalledTimes(2);
    });
});
