import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PageHeader } from "./PageHeader";
import { OpenPage, PageSheet, usePageSurface } from "./PageSheet";
import { PAGE_HEADER_SHEET_ROW_CLASS } from "./pageHeaderStyles";
import { TableScrollArea } from "./TablePrimitive";
import { TableToolbar } from "./TableToolbar";

vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
        matches: true,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
    })),
);

function Probe() {
    return <span>{`on ${usePageSurface() ?? "neither"}`}</span>;
}

describe("PageSheet", () => {
    it("is one glass sheet in the sidebar's material, telling what is inside it so", () => {
        const { container } = render(
            <>
                <PageSheet>
                    <Probe />
                </PageSheet>
                <Probe />
            </>,
        );
        expect(container.firstElementChild).toHaveAttribute(
            "data-slot",
            "page-sheet",
        );
        // A sheet only from md up: inset and rounded there, the window's
        // own page below (globals.css clears the material). The sidebar's
        // own margin keeps it 8px away, as it does every page.
        expect(container.firstElementChild).toHaveClass(
            "liquid-glass-float",
            "md:rounded-2xl",
            "md:my-3",
            "md:mr-3",
        );
        expect(container.firstElementChild).not.toHaveClass(
            "rounded-2xl",
            "my-2",
        );
        expect(container.firstElementChild!.className).not.toMatch(/(^|\s)(md:)?ml-/);
        expect(screen.getByText("on sheet")).toBeInTheDocument();
        expect(screen.getByText("on neither")).toBeInTheDocument();
    });

    // What is inside starts under its 1px border, which the sheet clips, so
    // its title, toolbar and table sit where an open page's do.
    it("starts what is inside at its outer edge, under its border", () => {
        const { container } = render(
            <PageSheet>
                <p>Inside</p>
            </PageSheet>,
        );
        const sheet = container.firstElementChild!;
        expect(sheet).toHaveClass("overflow-hidden");
        const content = sheet.firstElementChild!;
        expect(content).toHaveAttribute("data-slot", "page-sheet-content");
        expect(content).toHaveClass("-ml-px", "flex", "min-h-0", "flex-1", "flex-col");
        expect(content).toContainElement(screen.getByText("Inside"));
    });

    it("drops the page's own margins from the header, toolbar and table on it", () => {
        render(
            <PageSheet>
                <PageHeader>
                    <h1>Projects</h1>
                </PageHeader>
                <TableToolbar items={[{ id: "all", label: "All" }]} active="all" />
                <TableScrollArea>
                    <div>Rows</div>
                </TableScrollArea>
            </PageSheet>,
        );

        const header = screen.getByRole("heading", { name: "Projects" })
            .parentElement!;
        expect(header).toHaveClass(...PAGE_HEADER_SHEET_ROW_CLASS.split(" "));
        expect(header).not.toHaveClass("min-h-[62px]");
        expect(header).not.toHaveClass("px-3");

        const toolbar = screen.getByRole("button", { name: "All" })
            .parentElement!.parentElement!;
        // The title's 12px, which is also the top bar's below md, where
        // there is no sheet.
        expect(toolbar).toHaveClass("mx-3");
        expect(toolbar.className).not.toContain("md:mx-");

        const table = screen.getByText("Rows").closest(".table-surface")!
            .parentElement!;
        expect(table).toHaveClass("mb-2", "md:mb-0");
        expect(table).not.toHaveClass("md:mb-3");
        expect(table.className).not.toMatch(/(^|[\s:])m[xlr]-/);
    });

    it("runs a table with grid lines to the sheet's edges from md up, and keeps its card below", () => {
        render(
            <PageSheet>
                <TableScrollArea preserveGridBorder>
                    <div>Rows</div>
                </TableScrollArea>
            </PageSheet>,
        );
        const table = screen.getByText("Rows").closest(".table-surface")!
            .parentElement!;
        expect(table).toHaveClass("md:mx-0", "md:mb-0", "md:rounded-none");
        expect(table).toHaveClass("mx-3", "mb-2", "rounded-2xl");
    });

    it("clears the sheet below md and backs the table's sticky cells with its fill above", () => {
        const css = readFileSync(
            resolve(__dirname, "../../globals.css"),
            "utf8",
        );
        expect(css).toMatch(
            /@media \(width < 48rem\) \{\s*\[data-slot="page-sheet"\] \{\s*border-color: transparent;\s*background-color: transparent;\s*box-shadow: none;/,
        );
        expect(css).toMatch(
            /@media \(width >= 48rem\) \{\s*\[data-slot="page-sheet"\] \.table-surface \{\s*--table-cell-background: var\(--liquid-glass-background-float\);/,
        );
        // On the sheet, a grid table has no side or foot lines.
        expect(css).toMatch(
            /\[data-slot="page-sheet"\] \.table-surface\.tabular-review-table-surface \{\s*border-right-width: 0;\s*border-bottom-width: 0;\s*border-left-width: 0;\s*border-radius: 0;/,
        );
    });

    // The tabular review keeps its sheet: its chat is one beside it.
    it("puts the tabular review on a sheet", () => {
        expect(sourceOf("app/components/tabular/TabularReviewView.tsx")).toMatch(
            /<PageSheet\b/,
        );
    });
});

function sourceOf(file: string) {
    return readFileSync(resolve(__dirname, "../../..", file), "utf8");
}

describe("OpenPage", () => {
    it("is the window's own page, telling what is inside it so", () => {
        const { container } = render(
            <OpenPage className="relative">
                <Probe />
            </OpenPage>,
        );
        const page = container.firstElementChild!;
        expect(page).toHaveAttribute("data-slot", "open-page");
        expect(page).not.toHaveClass("liquid-glass-float");
        // The sidebar's own margin keeps it 8px away, with no border or
        // gap of its own: a sheet lines up with it instead.
        expect(page).toHaveClass("relative");
        expect(page.className).not.toMatch(/(^|\s)(md:)?(ml|pl|border-l)\b/);
        // It runs to the window's edge, for the header's buttons.
        expect(page.className).not.toContain("md:mr-");
        expect(screen.getByText("on open")).toBeInTheDocument();
    });

    it("lines the header, toolbar and table up, and keeps room beside the table on the right", () => {
        render(
            <OpenPage>
                <PageHeader actions={[{ type: "new", title: "New project" }]}>
                    <h1>Projects</h1>
                </PageHeader>
                <TableToolbar items={[{ id: "all", label: "All" }]} active="all" />
                <TableScrollArea>
                    <div>Rows</div>
                </TableScrollArea>
            </OpenPage>,
        );
        const header = screen.getByRole("heading", { name: "Projects" })
            .parentElement!;
        expect(header).toHaveClass("px-3", "pt-3");
        // Off a sheet the header's buttons have their own pill.
        expect(
            screen
                .getAllByRole("button", { name: "New project" })[0]
                .closest("[data-surface]"),
        ).toHaveAttribute("data-surface", "subtle");
        expect(
            screen.getByRole("button", { name: "All" }).parentElement!
                .parentElement,
        ).toHaveClass("mx-3");
        expect(
            screen.getByText("Rows").closest(".table-surface")!.parentElement,
        ).toHaveClass("-mx-px", "md:mr-3");
    });

    // Every other page with a table is open. Each of these renders its page
    // header (or, for a project, the shell its pages share) inside one, so a
    // new wrapper cannot quietly take a page off it.
    it.each([
        "app/(pages)/tabular-reviews/page.tsx",
        "app/components/projects/ProjectsOverview.tsx",
        "app/components/projects/ProjectWorkspace.tsx",
        "app/components/workflows/WorkflowList.tsx",
        "app/components/workflows/WorkflowDetailPage.tsx",
        "app/components/playbooks/PlaybooksWorkspace.tsx",
        "app/components/library/LibraryWorkspace.tsx",
        "app/components/library/PresetTemplatesPage.tsx",
        "app/components/organizations/OrganizationMembers.tsx",
        "app/components/history/AuditHistory.tsx",
    ])("holds %s", (file) => {
        const source = sourceOf(file);
        const headers = source.match(/<(PageHeader|ProjectPageHeader)\b/g) ?? [];
        const pages = source.match(/<OpenPage\b/g) ?? [];
        expect(pages.length).toBeGreaterThan(0);
        expect(pages.length).toBeGreaterThanOrEqual(headers.length);
        expect(source).not.toMatch(/<PageSheet\b/);
    });
});
