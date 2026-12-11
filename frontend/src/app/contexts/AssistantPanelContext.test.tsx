import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    AssistantPanelProvider,
    useAssistantPanel,
} from "./AssistantPanelContext";

const workspace = vi.hoisted(() => ({ key: "user-1:personal" }));
vi.mock("@/app/hooks/useWorkspaceIdentity", () => ({
    useWorkspaceIdentity: () => workspace.key,
}));

const wrapper = ({ children }: { children: ReactNode }) => (
    <AssistantPanelProvider>{children}</AssistantPanelProvider>
);

function setWindowWidth(width: number) {
    Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: width,
    });
}

beforeEach(() => {
    localStorage.clear();
    workspace.key = "user-1:personal";
    setWindowWidth(1440);
});

describe("AssistantPanelProvider", () => {
    it("starts closed and remembers being opened", () => {
        const { result } = renderHook(() => useAssistantPanel(), { wrapper });
        expect(result.current.open).toBe(false);

        act(() => result.current.toggle());

        expect(result.current.open).toBe(true);
        expect(localStorage.getItem("assistantPanelOpen")).toBe("true");

        act(() => result.current.toggle());

        expect(result.current.open).toBe(false);
        expect(localStorage.getItem("assistantPanelOpen")).toBe("false");
    });

    it("comes back open where it docks beside the page", () => {
        localStorage.setItem("assistantPanelOpen", "true");

        const { result } = renderHook(() => useAssistantPanel(), { wrapper });

        expect(result.current.open).toBe(true);
    });

    it("does not load a small window with the panel over the page", () => {
        localStorage.setItem("assistantPanelOpen", "true");
        setWindowWidth(800);

        const { result } = renderHook(() => useAssistantPanel(), { wrapper });

        expect(result.current.open).toBe(false);
        // Left open on the wide window it was opened on.
        expect(localStorage.getItem("assistantPanelOpen")).toBe("true");
    });

    it("keeps the width within what the window allows and remembers it", () => {
        const { result } = renderHook(() => useAssistantPanel(), { wrapper });
        expect(result.current.width).toBe(380);

        act(() => result.current.setWidth(5000));
        expect(result.current.width).toBe(720);
        expect(localStorage.getItem("assistantPanelWidth")).toBe("720");

        act(() => result.current.setWidth(10));
        expect(result.current.width).toBe(320);
    });

    it("restores a remembered width, and ignores one that is not a number", () => {
        localStorage.setItem("assistantPanelWidth", "500");
        const first = renderHook(() => useAssistantPanel(), { wrapper });
        expect(first.result.current.width).toBe(500);
        first.unmount();

        localStorage.setItem("assistantPanelWidth", "wide");
        const second = renderHook(() => useAssistantPanel(), { wrapper });
        expect(second.result.current.width).toBe(380);
    });

    it("gives the page its room back when the window narrows", () => {
        const { result } = renderHook(() => useAssistantPanel(), { wrapper });
        act(() => result.current.setWidth(700));

        act(() => {
            setWindowWidth(1100);
            window.dispatchEvent(new Event("resize"));
        });

        expect(result.current.width).toBe(460);
    });

    it("starts a new chat in another workspace", () => {
        const { result, rerender } = renderHook(() => useAssistantPanel(), {
            wrapper,
        });
        act(() => result.current.openChat("chat-1"));
        expect(result.current.chatId).toBe("chat-1");

        workspace.key = "user-1:org-1";
        rerender();

        expect(result.current.chatId).toBe("");
        expect(result.current.workspaceKey).toBe("user-1:org-1");
    });
});

describe("useAssistantPanel outside the app shell", () => {
    it("is a closed panel whose controls do nothing", () => {
        const { result } = renderHook(() => useAssistantPanel());

        act(() => {
            result.current.toggle();
            result.current.openChat("chat-1");
        });

        expect(result.current.open).toBe(false);
        expect(result.current.chatId).toBe("");
    });
});
