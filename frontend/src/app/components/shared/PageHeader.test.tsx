import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageChromeContext } from "@/app/contexts/PageChromeContext";
import { PageHeader } from "./PageHeader";
import { OpenPage, PageSheet } from "./PageSheet";
import {
    PAGE_HEADER_ROW_CLASS,
    PAGE_HEADER_SHEET_ROW_CLASS,
    PAGE_HEADER_TITLE_CLASS,
} from "./pageHeaderStyles";

// The breadcrumbs measure themselves against a media query on a later frame.
vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
    })),
);

// A page's title is one size wherever it appears: as a plain title, as
// breadcrumbs, and as the placeholder shown while a name loads.
describe("PageHeader title size", () => {
    it("sits below the display headings", () => {
        expect(PAGE_HEADER_TITLE_CLASS.split(" ")).toEqual(
            expect.arrayContaining(["font-serif", "text-lg", "font-medium"]),
        );
        expect(PAGE_HEADER_TITLE_CLASS).not.toContain("text-2xl");
    });

    it("sets the breadcrumbs at the title's size", () => {
        render(
            <PageHeader
                breadcrumbs={[
                    { label: "Organization", onClick: () => {} },
                    { label: "Members", cursor: "text" },
                ]}
            />,
        );
        const trail = screen
            .getAllByText("Members")[0]
            .closest(".font-serif") as HTMLElement;
        expect(trail).toHaveClass("text-lg", "font-medium", "font-serif");
        expect(trail).not.toHaveClass("text-2xl");
    });

    it("holds a loading crumb's place at the height of a line of the title", () => {
        const { container } = render(
            <PageHeader
                breadcrumbs={[
                    { label: "Projects", onClick: () => {} },
                    { loading: true, skeletonClassName: "w-40" },
                ]}
            />,
        );
        const skeleton = container.querySelector(".animate-pulse");
        expect(skeleton).toHaveClass("h-5", "w-40");
    });

    it("sits its title on the same line as the sidebar's logo text", () => {
        // The sidebar's logo row is 36px tall (its 28px controls inside 4px
        // of padding) and starts 12px down plus the sidebar's 1px border, so
        // its middle is 31px down. The header's 38px of content has to start
        // 12px down to share that middle; with 12px beneath, the row is 62px,
        // which a header with only its 28px title needs as a minimum.
        const { container } = render(
            <PageHeader>
                <h1>Projects</h1>
            </PageHeader>,
        );
        const header = container.firstElementChild;
        expect(header).toHaveClass("min-h-[62px]", "pt-3", "pb-3");
    });

    it("is 12px from the top, sides and what is below at every screen size", () => {
        const { container } = render(
            <PageHeader>
                <h1>Projects</h1>
            </PageHeader>,
        );
        expect(container.firstElementChild).toHaveClass("pt-3", "px-3", "pb-3");
        // Nothing changes it at a wider size.
        expect(
            PAGE_HEADER_ROW_CLASS.split(" ").filter((name) =>
                name.includes(":"),
            ),
        ).toEqual([]);
    });

    it("mirrors the sidebar's header on a page sheet", () => {
        // 36px, as the sidebar's 28px header is inside its 4px padding, so
        // the title is on the logo text's line and the buttons sit 4px from
        // the sheet's top and right edges (the group's own padding), as the
        // toggle does from the sidebar's. The title stays 12px in, over the
        // toolbar's first pill and the table's first column. 12px below it,
        // as below a header off the sheet.
        expect(PAGE_HEADER_SHEET_ROW_CLASS.split(" ")).toEqual([
            "h-9",
            "shrink-0",
            "ml-3",
            "mb-3",
        ]);
    });

    it("lets a page pass its own title at the same size", () => {
        render(
            <PageHeader>
                <h1 className={`${PAGE_HEADER_TITLE_CLASS} text-gray-900`}>
                    Projects
                </h1>
            </PageHeader>,
        );
        expect(screen.getByRole("heading", { name: "Projects" })).toHaveClass(
            "text-lg",
            "font-serif",
        );
    });
});

// On a small screen only the current crumb shows; the way up to its parent is
// a back button in the top bar, beside the sidebar toggle.
describe("PageHeader on a small screen", () => {
    it("puts the way back in the top bar, not beside the title", async () => {
        const user = userEvent.setup();
        const back = vi.fn();
        const topBar = document.createElement("div");
        document.body.appendChild(topBar);
        const { container } = render(
            <PageChromeContext.Provider
                value={{ mobileActionsContainer: null, mobileBackContainer: topBar }}
            >
                <PageHeader
                    breadcrumbs={[
                        { label: "Settings", onClick: back, title: "Back to Settings" },
                        { label: "Memory", cursor: "text" },
                    ]}
                />
            </PageChromeContext.Provider>,
        );
        await user.click(
            within(topBar).getByRole("button", { name: "Back to Settings" }),
        );
        expect(back).toHaveBeenCalledTimes(1);
        expect(
            within(container).queryByRole("button", { name: "Back to Settings" }),
        ).toBeNull();
        topBar.remove();
    });

    it("keeps it beside the title where there is no top bar", () => {
        render(
            <PageHeader
                breadcrumbs={[
                    { label: "Settings", onClick: () => {}, title: "Back to Settings" },
                    { label: "Memory", cursor: "text" },
                ]}
            />,
        );
        expect(
            screen
                .getAllByRole("button", { name: "Back to Settings" })
                .some((button) => button.classList.contains("sm:hidden")),
        ).toBe(true);
    });

    it("lines its title up with the top bar's sidebar toggle, the toolbar and the table", () => {
        const { container } = render(
            <PageHeader>
                <h1>Projects</h1>
            </PageHeader>,
        );
        // 12px in, all of it padding: no margin adds to that.
        expect(container.firstElementChild).toHaveClass("px-3");
        expect(container.firstElementChild!.className).not.toMatch(
            /(^|[\s:])m[xlr]-/,
        );
    });
});

// A page on a sheet: the header's groups are already on glass.
describe("PageHeader on a page sheet", () => {
    it("drops the groups' own pill beside the title, and keeps it in the top bar", () => {
        const topBar = document.createElement("div");
        document.body.appendChild(topBar);
        const { container } = render(
            <PageChromeContext.Provider
                value={{ mobileActionsContainer: topBar, mobileBackContainer: null }}
            >
                <PageSheet>
                    <PageHeader actions={[{ type: "new", title: "New project" }]}>
                        <h1>Projects</h1>
                    </PageHeader>
                </PageSheet>
            </PageChromeContext.Provider>,
        );

        const inHeader = within(container)
            .getByRole("button", { name: "New project" })
            .closest('[data-surface]');
        expect(inHeader).toHaveAttribute("data-surface", "plain");
        expect(inHeader).not.toHaveClass("liquid-glass-subtle");
        // The top bar is off the sheet.
        const inTopBar = within(topBar)
            .getByRole("button", { name: "New project" })
            .closest('[data-surface]');
        expect(inTopBar).toHaveClass("liquid-glass-subtle");
        topBar.remove();
    });

    it("sets every button beside the title in one row on a sheet, and keeps the top bar's groups", () => {
        const topBar = document.createElement("div");
        document.body.appendChild(topBar);
        const { container } = render(
            <PageChromeContext.Provider
                value={{ mobileActionsContainer: topBar, mobileBackContainer: null }}
            >
                <PageSheet>
                    <PageHeader
                        actionGroups={[
                            [{ type: "new", title: "New project" }],
                            [{ label: "Share", title: "Share" }],
                        ]}
                    >
                        <h1>Projects</h1>
                    </PageHeader>
                </PageSheet>
            </PageChromeContext.Provider>,
        );

        const rows = container.querySelectorAll("[data-surface]");
        expect(rows).toHaveLength(1);
        expect(rows[0]).toContainElement(
            within(container).getByRole("button", { name: "New project" }),
        );
        expect(rows[0]).toContainElement(
            within(container).getByRole("button", { name: "Share" }),
        );
        expect(topBar.querySelectorAll("[data-surface]")).toHaveLength(2);
        topBar.remove();
    });

    it("keeps the groups' pill off a sheet", () => {
        render(
            <PageHeader actions={[{ type: "new", title: "New project" }]}>
                <h1>Projects</h1>
            </PageHeader>,
        );
        expect(
            screen.getByRole("button", { name: "New project" }).closest('[data-surface]'),
        ).toHaveClass("liquid-glass-subtle");
    });
});

// A small screen has no sheet: a sheet page's title joins the top bar, after
// its buttons on the left, instead of taking a row of its own.
describe("PageHeader title on a small screen", () => {
    function renderWithTopBar(surface: "sheet" | "open" | null) {
        const title = document.createElement("div");
        const actions = document.createElement("div");
        document.body.append(title, actions);
        const header = (
            <PageHeader
                actions={[{ type: "new", title: "New project" }]}
            >
                <h1>Projects</h1>
            </PageHeader>
        );
        const view = render(
            <PageChromeContext.Provider
                value={{
                    mobileActionsContainer: actions,
                    mobileBackContainer: null,
                    mobileTitleContainer: title,
                }}
            >
                {surface === "sheet" ? (
                    <PageSheet>{header}</PageSheet>
                ) : surface === "open" ? (
                    <OpenPage>{header}</OpenPage>
                ) : (
                    header
                )}
            </PageChromeContext.Provider>,
        );
        return { ...view, title, actions };
    }

    afterEach(() => {
        document.body.innerHTML = "";
    });

    it("moves a sheet page's title into the top bar, once, with no row of its own", () => {
        // The file's matchMedia stub reports a small screen.
        const { container, title, actions } = renderWithTopBar("sheet");
        expect(screen.getAllByRole("heading", { name: "Projects" })).toHaveLength(1);
        expect(title).toContainElement(
            screen.getByRole("heading", { name: "Projects" }),
        );
        expect(
            container.querySelector('[data-slot="page-sheet-content"]')!
                .childElementCount,
        ).toBe(0);
        expect(
            within(actions).getByRole("button", { name: "New project" }),
        ).toBeInTheDocument();
        // The heading gives way to the buttons instead of running under them.
        expect(
            screen.getByRole("heading", { name: "Projects" }).parentElement,
        ).toHaveClass("min-w-0", "[&>h1]:min-w-0", "[&>h1]:truncate");
    });

    it("moves an open page's title there too", () => {
        const { container, title } = renderWithTopBar("open");
        expect(title).toContainElement(
            screen.getByRole("heading", { name: "Projects" }),
        );
        expect(
            container.querySelector('[data-slot="open-page"]')!.childElementCount,
        ).toBe(0);
    });

    it("keeps the title in its row on a page that is neither", () => {
        const { title } = renderWithTopBar(null);
        expect(title).toBeEmptyDOMElement();
        expect(screen.getByRole("heading", { name: "Projects" })).toBeInTheDocument();
    });

    it("keeps a sheet page's title in its row from md up", () => {
        vi.stubGlobal(
            "matchMedia",
            vi.fn((query: string) => ({
                matches: true,
                media: query,
                addEventListener: () => {},
                removeEventListener: () => {},
            })),
        );
        try {
            const { title } = renderWithTopBar("sheet");
            expect(title).toBeEmptyDOMElement();
            expect(
                screen.getByRole("heading", { name: "Projects" }).parentElement,
            ).toHaveClass(...PAGE_HEADER_SHEET_ROW_CLASS.split(" "));
        } finally {
            vi.stubGlobal(
                "matchMedia",
                vi.fn((query: string) => ({
                    matches: false,
                    media: query,
                    addEventListener: () => {},
                    removeEventListener: () => {},
                })),
            );
        }
    });
});
