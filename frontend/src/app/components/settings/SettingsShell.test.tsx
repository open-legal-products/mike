import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTINGS_SEARCH_ENTRIES } from "@/app/lib/settingsSearch";
import { SettingsSearch } from "./SettingsSearch";
import { SettingsShell } from "./SettingsShell";

// The page header's breadcrumbs measure themselves against a media query.
vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
    })),
);

const navigation = vi.hoisted(() => ({ pathname: "/settings", push: vi.fn() }));

vi.mock("next/navigation", () => ({
    usePathname: () => navigation.pathname,
    useRouter: () => ({ push: navigation.push }),
}));

const GROUPS = [
    {
        id: "personal",
        label: "Personal",
        sections: [
            {
                id: "memory",
                label: "Memory",
                description: "What Mike remembers.",
                href: "/settings/memory",
                icon: () => null,
            },
        ],
    },
];

const shell = () => (
    <SettingsShell
        title="Settings"
        rootHref="/settings"
        groups={GROUPS as never}
        search={<SettingsSearch entries={SETTINGS_SEARCH_ENTRIES} />}
    >
        <p>content</p>
    </SettingsShell>
);
const renderShell = () => render(shell());

beforeEach(() => {
    vi.clearAllMocks();
    navigation.pathname = "/settings";
});

describe("SettingsShell", () => {
    it("heads the overview in its centre column, the search beneath, with no page header", () => {
        const { container } = renderShell();

        const heading = screen.getByRole("heading", { level: 1, name: "Settings" });
        const block = container.querySelector(
            '[data-slot="settings-overview-heading"]',
        );
        expect(block).toContainElement(heading);
        expect(block).toContainElement(screen.getByRole("searchbox"));
        expect(block).toHaveClass("items-center", "text-center");
        expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
        expect(
            screen.queryByRole("button", { name: "Back to Settings" }),
        ).not.toBeInTheDocument();
    });

    it("keeps a section's page header, without the search", async () => {
        const user = userEvent.setup();
        navigation.pathname = "/settings/memory";
        const { container } = renderShell();

        expect(screen.getAllByText("Memory").length).toBeGreaterThan(0);
        expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
        expect(
            screen.queryByRole("button", { name: "Search settings" }),
        ).not.toBeInTheDocument();
        expect(
            container.querySelector('[data-slot="settings-overview-heading"]'),
        ).toBeNull();
        await user.click(
            screen.getAllByRole("button", { name: "Back to Settings" })[0],
        );
        expect(navigation.push).toHaveBeenCalledWith("/settings");
    });
});

// The search is gone once its result's page opens, so the frame, which stays,
// is what waits for the section.
describe("a section chosen in the search", () => {
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    let heading: HTMLElement;

    beforeEach(() => {
        Element.prototype.scrollIntoView = scrollIntoView;
        heading = document.createElement("h2");
        heading.id = "password";
    });

    afterEach(() => {
        vi.useRealTimers();
        heading.remove();
        Element.prototype.scrollIntoView = originalScrollIntoView;
    });

    const mountHeading = () => act(async () => { document.body.appendChild(heading); });

    async function choosePassword(user = userEvent.setup()) {
        await user.type(screen.getByRole("searchbox"), "password");
        await user.click(screen.getByRole("button", { name: /^Password/ }));
        expect(navigation.push).toHaveBeenCalledWith("/settings/security#password");
    }

    it("is focused when its page mounts, however long that takes", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const view = renderShell();
        await choosePassword(userEvent.setup({ advanceTimers: vi.advanceTimersByTime }));
        navigation.pathname = "/settings/security";
        view.rerender(shell());
        expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();

        act(() => { vi.advanceTimersByTime(5_000); });
        await mountHeading();
        expect(scrollIntoView).toHaveBeenCalledTimes(1);
        expect(heading).toHaveFocus();
    });

    it("is given up when the person goes somewhere else first", async () => {
        const view = renderShell();
        await choosePassword();
        navigation.pathname = "/settings/appearance";
        view.rerender(shell());
        await mountHeading();
        expect(heading).not.toHaveFocus();
    });

    it("is given up when the settings close first", async () => {
        const view = renderShell();
        await choosePassword();
        view.unmount();
        await mountHeading();
        expect(heading).not.toHaveFocus();
    });
});
