import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import MikeLayout from "./layout";

const navigation = vi.hoisted(() => ({ pathname: "/projects" }));

vi.mock("next/navigation", () => ({
    usePathname: () => navigation.pathname,
    useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ isAuthenticated: true, authLoading: false }),
}));
vi.mock("@/app/contexts/ChatHistoryContext", () => ({
    ChatHistoryProvider: ({ children }: { children: React.ReactNode }) =>
        children,
}));
vi.mock("@/app/components/shared/AppSidebar", () => ({
    AppSidebar: () => <nav aria-label="Sidebar" />,
}));
vi.mock("@/app/components/shared/FullScreenLoader", () => ({
    FullScreenLoader: () => null,
}));
vi.mock("@/app/components/assistant/GlobalAssistantPanel", () => ({
    GlobalAssistantPanel: () => <aside aria-label="Assistant" />,
}));

function renderLayout() {
    return render(
        <MikeLayout>
            <div>Page</div>
        </MikeLayout>,
    );
}

beforeEach(() => {
    navigation.pathname = "/projects";
    localStorage.clear();
    Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 1440,
    });
});

// The assistant is one panel in the app shell, not a feature of some pages.
describe("the assistant panel in the app shell", () => {
    it("is closed until asked for", () => {
        renderLayout();

        expect(
            screen.queryByRole("complementary", { name: "Assistant" }),
        ).not.toBeInTheDocument();
    });

    it.each([
        "/projects",
        "/projects/project-1",
        "/assistant",
        "/assistant/chat/chat-1",
        "/library",
        "/tabular-reviews/review-1",
        "/workflows",
        "/playbooks",
        "/ide",
        "/settings",
        "/organizations",
        "/history",
    ])("sits beside the page on %s", (pathname) => {
        navigation.pathname = pathname;
        localStorage.setItem("assistantPanelOpen", "true");
        renderLayout();

        const panel = screen.getByRole("complementary", { name: "Assistant" });
        const content = document.querySelector('[data-slot="content-area"]')!;
        // The sheet after the page's, in the same row, so the page narrows
        // to make room rather than being covered.
        expect(content.nextElementSibling).toBe(panel);
        expect(content).toHaveClass("flex-1", "min-w-0");
        expect(content).toHaveTextContent("Page");
    });

    it("opens and closes from the mobile bar, beside the sidebar's button", async () => {
        const user = userEvent.setup();
        renderLayout();

        const header = document.querySelector<HTMLElement>(
            '[data-slot="mobile-header"]',
        )!;
        const toggle = within(header).getByRole("button", { name: "Ask Mike" });
        expect(toggle).toHaveAttribute("aria-pressed", "false");
        expect(toggle.parentElement).toBe(
            within(header).getByRole("button", { name: "Open sidebar" })
                .parentElement,
        );

        await user.click(toggle);

        expect(
            screen.getByRole("complementary", { name: "Assistant" }),
        ).toBeInTheDocument();
        expect(toggle).toHaveAttribute("aria-pressed", "true");

        await user.click(toggle);

        expect(
            screen.queryByRole("complementary", { name: "Assistant" }),
        ).not.toBeInTheDocument();
    });
});
