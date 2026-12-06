import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppSidebar } from "./AppSidebar";

const panel = vi.hoisted(() => ({ open: false, toggle: vi.fn() }));

vi.mock("next/navigation", () => ({
    useRouter: () => ({ push: vi.fn() }),
    usePathname: () => "/projects",
}));
vi.mock("next/image", () => ({
    default: () => <span aria-hidden="true" />,
}));
vi.mock("@/app/lib/mikeApi", () => ({
    listProjectsPage: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({
        user: { id: "sidebar-user", email: "alice@example.com" },
        signOut: vi.fn(),
    }),
}));
vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: () => ({
        profile: { displayName: "Alice", tier: "Free" },
    }),
}));
vi.mock("@/app/contexts/ChatHistoryContext", () => ({
    useChatHistoryContext: () => ({
        chats: [],
        loadingMoreChats: false,
        loadMoreChats: vi.fn(),
        setCurrentChatId: vi.fn(),
    }),
}));
vi.mock("@/app/contexts/AssistantPanelContext", () => ({
    useAssistantPanel: () => panel,
}));
vi.mock("@/app/components/chat/mike-icon", () => ({
    MikeIcon: () => <span aria-hidden="true" />,
}));

beforeEach(() => {
    panel.open = false;
    panel.toggle.mockReset();
});

// The assistant's side panel is reached from the sidebar on every page.
describe("AppSidebar assistant panel toggle", () => {
    it("opens the assistant panel from above the account button", async () => {
        const user = userEvent.setup();
        render(<AppSidebar isOpen onToggle={vi.fn()} />);

        const toggle = screen.getByRole("button", { name: "Ask Mike" });
        expect(toggle).toHaveAttribute("type", "button");
        expect(toggle).toHaveAttribute("aria-pressed", "false");
        expect(toggle).toHaveTextContent("Ask Mike");
        // Before the account button, in the sidebar's footer.
        const account = screen.getByRole("button", { name: "Account menu" });
        expect(
            toggle.compareDocumentPosition(account) &
                Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(toggle.parentElement).toBe(account.parentElement);

        await user.click(toggle);

        expect(panel.toggle).toHaveBeenCalledTimes(1);
    });

    it("says the panel is open with more than its colour", () => {
        panel.open = true;
        render(<AppSidebar isOpen onToggle={vi.fn()} />);

        const toggle = screen.getByRole("button", { name: "Ask Mike" });
        expect(toggle).toHaveAttribute("aria-pressed", "true");
        expect(toggle).toHaveAttribute("title", "Close the assistant panel");
    });

    it("stays reachable, as an icon with its name, on the collapsed rail", () => {
        render(<AppSidebar isOpen={false} onToggle={vi.fn()} />);

        const toggle = screen.getByRole("button", { name: "Ask Mike" });
        expect(toggle).toHaveAttribute("title", "Ask Mike");
        expect(toggle).not.toHaveTextContent("Ask Mike");
        // The rail exists from md up; below it the mobile bar has the toggle.
        expect(toggle).toHaveClass("hidden", "md:flex");
        expect(toggle).toHaveClass("focus-visible:ring-2");
    });
});
