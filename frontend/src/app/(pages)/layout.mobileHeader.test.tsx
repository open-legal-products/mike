import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import MikeLayout from "./layout";

const navigation = vi.hoisted(() => ({
    pathname: "/assistant/chat/chat-1",
    push: vi.fn(),
}));

vi.mock("next/navigation", () => ({
    usePathname: () => navigation.pathname,
    useRouter: () => ({ push: navigation.push }),
}));
vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({
        isAuthenticated: true,
        authLoading: false,
    }),
}));
// The desktop tab reporter has its own test.
vi.mock("@/app/components/shared/DesktopTabReporter", () => ({
    DesktopTabReporter: () => null,
}));
vi.mock("@/app/contexts/ChatHistoryContext", () => ({
    ChatHistoryProvider: ({ children }: { children: React.ReactNode }) =>
        children,
}));
// Records what the layout actually renders the sidebar with, so the
// persistence tests can compare it against the stored preference.
const sidebarState = vi.hoisted(() => ({ isOpen: false }));
vi.mock("@/app/components/shared/AppSidebar", () => ({
    AppSidebar: ({ isOpen }: { isOpen: boolean }) => {
        sidebarState.isOpen = isOpen;
        return null;
    },
}));
vi.mock("@/app/components/shared/FullScreenLoader", () => ({
    FullScreenLoader: () => null,
}));

beforeEach(() => {
    navigation.pathname = "/assistant/chat/chat-1";
    navigation.push.mockReset();
    localStorage.clear();
    sidebarState.isOpen = false;
});

describe("mobile page header", () => {
    it("floats transparently over chat pages", () => {
        render(
            <MikeLayout>
                <div>Chat</div>
            </MikeLayout>,
        );

        const header = document.querySelector('[data-slot="mobile-header"]');
        expect(header).toHaveClass(
            "fixed",
            "inset-x-0",
            "top-0",
            "bg-transparent",
        );
    });

    it("floats transparently over project chat workspaces", () => {
        navigation.pathname = "/projects/project-1/assistant/chat/chat-1";
        render(
            <MikeLayout>
                <div>Project chat</div>
            </MikeLayout>,
        );

        const header = document.querySelector('[data-slot="mobile-header"]');
        expect(header).toHaveClass(
            "fixed",
            "inset-x-0",
            "top-0",
            "bg-transparent",
        );
    });

    it("uses the header-button styling for the sidebar toggle", () => {
        render(
            <MikeLayout>
                <div>Page</div>
            </MikeLayout>,
        );

        const toggle = screen.getByRole("button", { name: "Open sidebar" });
        expect(toggle).toHaveClass("h-7", "w-7", "rounded-full");
        expect(toggle.parentElement).toHaveClass(
            "liquid-glass-subtle",
            "rounded-full",
        );
    });

    it("keeps the mobile header in normal flow on non-chat pages", () => {
        navigation.pathname = "/projects";
        render(
            <MikeLayout>
                <div>Projects</div>
            </MikeLayout>,
        );

        const header = document.querySelector('[data-slot="mobile-header"]');
        expect(header).toHaveClass("relative", "shrink-0");
        expect(header).not.toHaveClass("fixed");
        // The page header's own insets, which it stands in for.
        expect(header).toHaveClass("pt-3", "px-3");
    });

    it("has a slot for a sheet page's title after the left buttons, before the actions", () => {
        navigation.pathname = "/projects";
        render(
            <MikeLayout>
                <div>Projects</div>
            </MikeLayout>,
        );

        const header = document.querySelector('[data-slot="mobile-header"]')!;
        const title = header.querySelector('[data-slot="mobile-title"]')!;
        expect(title.previousElementSibling).toHaveAttribute(
            "data-slot",
            "mobile-back",
        );
        expect(title).toHaveClass("min-w-0", "flex-1", "empty:hidden");
        // Beside a title the actions take only their own width.
        expect(title.nextElementSibling).toHaveClass(
            "[[data-slot=mobile-title]:not(:empty)~&]:flex-initial",
        );
    });
});

describe("the page beside the sidebar", () => {
    // The sidebar's own margin keeps every page 8px from it (AppSidebar).
    // A page that set its own gap as well would sit twice as far away.
    it.each([
        "app/(pages)/layout.tsx",
        "app/components/shared/PageSheet.tsx",
        "app/components/settings/SettingsShell.tsx",
        "app/(pages)/ide/page.tsx",
        "app/(pages)/projects/[id]/assistant/chat/[chatId]/page.tsx",
    ])("is not given a second gap by %s", (file) => {
        const source = readFileSync(resolve(__dirname, "../..", file), "utf8");
        expect(source).not.toMatch(/["'`\s]md:ml-(?!0\b)/);
        expect(source).not.toMatch(/["'`\s]md:pl-\d/);
    });

    it("lets the IDE's own inset stand from the window's edge below md only", () => {
        for (const file of [
            "app/(pages)/ide/page.tsx",
            "app/(pages)/projects/[id]/assistant/chat/[chatId]/page.tsx",
        ]) {
            const source = readFileSync(
                resolve(__dirname, "../..", file),
                "utf8",
            );
            expect(source).toMatch(/"my-2 ml-2 mr-3 [^"]*\bmd:ml-0\b/);
        }
    });
});

/**
 * The desktop sidebar has two pieces of state: `isSidebarOpen` (what is
 * rendered) and `isSidebarOpenDesktop` (what the toggle flips). Only the
 * former has a mount-time value on desktop — the initializer always starts
 * open — so the stored key has to mirror it. Storing the preference instead
 * makes the next mount restore a value that disagrees with the sidebar on
 * screen, and the first toggle click only re-syncs the two.
 * Live A/B: .claude/pr295-evidence/fr-03-sidebar-toggle-pr.log.
 */
describe("desktop sidebar persistence", () => {
    it("stores the state the sidebar is rendered with", () => {
        localStorage.setItem("sidebarOpen", "false");

        render(
            <MikeLayout>
                <div>Page</div>
            </MikeLayout>,
        );

        expect(sidebarState.isOpen).toBe(true);
        expect(localStorage.getItem("sidebarOpen")).toBe("true");
    });

    it("collapses on the first toggle click after a remount", async () => {
        localStorage.setItem("sidebarOpen", "false");
        const first = render(
            <MikeLayout>
                <div>Page</div>
            </MikeLayout>,
        );
        first.unmount();

        // A reload re-reads the key written by the previous session.
        render(
            <MikeLayout>
                <div>Page</div>
            </MikeLayout>,
        );
        expect(sidebarState.isOpen).toBe(true);

        await userEvent.click(
            screen.getByRole("button", { name: "Open sidebar" }),
        );

        expect(sidebarState.isOpen).toBe(false);
        expect(localStorage.getItem("sidebarOpen")).toBe("false");
    });
});
