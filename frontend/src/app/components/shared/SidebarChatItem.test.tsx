import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Chat } from "@/app/components/shared/types";
import { SidebarChatItem } from "./SidebarChatItem";

vi.mock("next/navigation", () => ({
    useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/app/contexts/ChatHistoryContext", () => ({
    useChatHistoryContext: () => ({ renameChat: vi.fn(), deleteChat: vi.fn() }),
}));

const chat = {
    id: "c1",
    title: "Due diligence",
    user_id: "u",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-02T00:00:00Z",
} as Chat;

describe("SidebarChatItem", () => {
    it("answers a middle click only where the page can open tabs", () => {
        const onSelect = vi.fn();
        render(<SidebarChatItem chat={chat} isActive={false} onSelect={onSelect} />);
        const row = screen.getByRole("button", { name: "Due diligence" });
        const middleClick = () =>
            fireEvent(
                row,
                new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
            );

        // In a browser the row is not a link: a middle click must not open
        // the chat in place of the page being read.
        middleClick();
        expect(onSelect).not.toHaveBeenCalled();

        window.mikeDesktop = { platform: "darwin", openTab: vi.fn() };
        try {
            middleClick();
            expect(onSelect).toHaveBeenCalledTimes(1);
            // Another button of the mouse is not a middle click.
            fireEvent(
                row,
                new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 2 }),
            );
            expect(onSelect).toHaveBeenCalledTimes(1);
        } finally {
            delete window.mikeDesktop;
        }

        // An ordinary click selects the chat everywhere.
        fireEvent.click(row);
        expect(onSelect).toHaveBeenCalledTimes(2);
    });
});
