import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopTabReporter } from "./DesktopTabReporter";
import { offerDesktopTabName } from "@/app/lib/desktopTab";

const route = vi.hoisted(() => ({ pathname: "/assistant" }));
const history = vi.hoisted(() => ({
    chats: [{ id: "c1", title: "Lease review" }] as { id: string; title: string }[] | null,
}));
const turns = vi.hoisted(() => ({
    active: false,
    listeners: new Set<() => void>(),
}));

vi.mock("next/navigation", () => ({ usePathname: () => route.pathname }));
vi.mock("@/app/contexts/ChatHistoryContext", () => ({
    useChatHistoryContext: () => ({ chats: history.chats }),
}));
vi.mock("@/app/lib/assistantTurns", () => ({
    hasAnyAssistantTurn: () => turns.active,
    subscribeAnyAssistantTurn: (listener: () => void) => {
        turns.listeners.add(listener);
        return () => turns.listeners.delete(listener);
    },
}));

const updateTab = vi.fn();
const reported = () => Object.assign({}, ...updateTab.mock.calls.map(([patch]) => patch));

beforeEach(() => {
    route.pathname = "/assistant";
    turns.active = false;
    window.mikeDesktop = { platform: "darwin", updateTab };
});
afterEach(() => {
    updateTab.mockClear();
    delete window.mikeDesktop;
    document.documentElement.classList.remove("dark");
});

describe("DesktopTabReporter", () => {
    it("does nothing in a browser", () => {
        delete window.mikeDesktop;
        expect(() => render(<DesktopTabReporter />)).not.toThrow();
        expect(updateTab).not.toHaveBeenCalled();
    });

    it("reports Home for a new chat and the chat's title once it has one", () => {
        const view = render(<DesktopTabReporter />);
        expect(reported()).toMatchObject({ title: "Home", icon: "chat", busy: false, dark: false });
        route.pathname = "/assistant/chat/c1";
        view.rerender(<DesktopTabReporter />);
        expect(reported().title).toBe("Lease review");
        route.pathname = "/assistant/chat/unknown";
        view.rerender(<DesktopTabReporter />);
        expect(reported().title).toBe("Chat");
    });

    it("names a chat the list does not hold from the chat's own page", () => {
        route.pathname = "/assistant/chat/older-than-the-list";
        render(<DesktopTabReporter />);
        expect(reported().title).toBe("Chat");
        let withdraw = () => {};
        act(() => {
            withdraw = offerDesktopTabName("Indemnity cap, 2024");
        });
        expect(reported().title).toBe("Indemnity cap, 2024");
        act(() => withdraw());
    });

    it("prefers the list's name for a chat, which hears of a rename first", () => {
        route.pathname = "/assistant/chat/c1";
        render(<DesktopTabReporter />);
        let withdraw = () => {};
        act(() => {
            withdraw = offerDesktopTabName("The name the page loaded with");
        });
        expect(reported().title).toBe("Lease review");
        act(() => withdraw());
    });

    it("uses the name a page offers, such as a project's", () => {
        route.pathname = "/projects/p1";
        render(<DesktopTabReporter />);
        expect(reported()).toMatchObject({ title: "Project", icon: "project" });
        let withdraw = () => {};
        act(() => {
            withdraw = offerDesktopTabName("Acme v Globex");
        });
        expect(reported().title).toBe("Acme v Globex");
        act(() => withdraw());
        expect(reported().title).toBe("Project");
    });

    it("reports an answer being written, and when it ends", () => {
        render(<DesktopTabReporter />);
        turns.active = true;
        for (const listener of turns.listeners) listener();
        expect(reported().busy).toBe(true);
        turns.active = false;
        for (const listener of turns.listeners) listener();
        expect(reported().busy).toBe(false);
    });

    it("leaves no spinner behind when it stops reporting mid-answer", () => {
        const view = render(<DesktopTabReporter />);
        turns.active = true;
        for (const listener of turns.listeners) listener();
        expect(reported().busy).toBe(true);
        // Signing out removes the reporter while the answer is still being
        // written: nobody is left to say when it ends.
        view.unmount();
        expect(reported().busy).toBe(false);
        expect(turns.listeners.size).toBe(0);
    });

    it("reports a change to dark mode", async () => {
        render(<DesktopTabReporter />);
        document.documentElement.classList.add("dark");
        await vi.waitFor(() => expect(reported().dark).toBe(true));
    });

    it("reports where the page beside the sidebar starts", () => {
        const area = document.createElement("div");
        area.dataset.slot = "content-area";
        area.getBoundingClientRect = () => ({ left: 268 }) as DOMRect;
        document.body.append(area);
        render(<DesktopTabReporter />);
        expect(reported().contentStart).toBe(268);
        area.remove();
    });
});
