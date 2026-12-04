import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
    SkeletonCheckbox,
    TableFilters,
    TableHeaderRow,
    TableStickyCell,
    TableScrollArea,
    TablePrimaryCell,
    TableRow,
    markJoinedSelectedRows,
    rowActionSelectionIds,
    selectionAnchorAfterRowSelection,
    selectionRangeIds,
    selectedIdsAfterRangeClick,
    selectedIdsAfterShiftClick,
    tableTreeCellStyle,
} from "./TablePrimitive";

describe("table row actions", () => {
    it("targets the full selection when the context row is selected", () => {
        expect(rowActionSelectionIds("row-2", ["row-1", "row-2"])).toEqual([
            "row-1",
            "row-2",
        ]);
    });
    it("targets only an unselected context row", () => {
        expect(rowActionSelectionIds("row-3", ["row-1", "row-2"])).toEqual([
            "row-3",
        ]);
    });

    it("adds a shift-clicked row without clearing the selection", () => {
        expect(
            selectedIdsAfterShiftClick("row-3", ["row-1", "row-2"]),
        ).toEqual(["row-1", "row-2", "row-3"]);
        expect(
            selectedIdsAfterShiftClick("row-2", ["row-1", "row-2"]),
        ).toEqual(["row-1", "row-2"]);
    });

    it("adds the inclusive range between shift-clicked rows", () => {
        expect(
            selectedIdsAfterRangeClick(
                "row-4",
                ["row-1", "row-2", "row-3", "row-4"],
                ["row-1"],
                "row-2",
            ),
        ).toEqual(["row-1", "row-2", "row-3", "row-4"]);
        expect(
            selectedIdsAfterRangeClick(
                "row-2",
                ["row-1", "row-2"],
                [],
                null,
            ),
        ).toEqual(["row-2"]);
    });

    it("ranges across interleaved file and folder row keys", () => {
        expect(
            selectionRangeIds(
                [
                    "document:file-1",
                    "folder:folder-1",
                    "document:file-2",
                    "folder:folder-2",
                ],
                "folder:folder-1",
                "folder:folder-2",
            ),
        ).toEqual([
            "folder:folder-1",
            "document:file-2",
            "folder:folder-2",
        ]);
    });

    it("does not reuse a row as the shift anchor after it is deselected", () => {
        const rowKeys = [
            "document:row-1",
            "document:row-2",
            "document:row-3",
            "document:row-4",
            "document:row-5",
        ];
        let anchor = selectionAnchorAfterRowSelection(
            null,
            "document:row-1",
            ["document:row-1"],
            true,
        );

        anchor = selectionAnchorAfterRowSelection(
            anchor,
            "document:row-1",
            ["document:row-1"],
            false,
        );

        expect(anchor).toBeNull();
        expect(
            selectionRangeIds(rowKeys, anchor, "document:row-5"),
        ).toEqual(["document:row-5"]);
    });
});

describe("table filters", () => {
    it("marks the current option with the shared dropdown selected state", async () => {
        const user = userEvent.setup();
        render(
            <TableFilters
                label="Filter by file type"
                value="pdf"
                allLabel="All file types"
                options={[
                    { value: "pdf", label: "PDF" },
                    { value: "docx", label: "Word" },
                ]}
                onChange={vi.fn()}
            />,
        );

        await user.click(
            screen.getByRole("button", { name: "Filter by file type" }),
        );

        expect(screen.getByRole("menuitem", { name: "PDF" })).toHaveAttribute(
            "data-selected",
            "true",
        );
        expect(
            screen.getByRole("menuitem", { name: "All file types" }),
        ).not.toHaveAttribute("data-selected");
    });
});

describe("selected row joins", () => {
    function rowNamed(name: string) {
        return screen.getByText(name).closest('[data-slot="table-row"]')!;
    }

    function joins(name: string) {
        const row = rowNamed(name);
        return [
            row.hasAttribute("data-joined-above") ? "above" : null,
            row.hasAttribute("data-joined-below") ? "below" : null,
        ].filter(Boolean);
    }

    function Rows({ selected }: { selected: string[] }) {
        return (
            <TableScrollArea>
                {["One", "Two", "Three", "Four"].map((name) => (
                    <TableRow key={name} selected={selected.includes(name)}>
                        {name}
                    </TableRow>
                ))}
            </TableScrollArea>
        );
    }

    it("marks a row as a table row, and selected when it is", () => {
        render(<Rows selected={["Two"]} />);
        expect(rowNamed("Two")).toHaveAttribute("data-selected", "true");
        expect(rowNamed("One")).not.toHaveAttribute("data-selected");
    });

    it("joins selected rows that meet, and leaves a lone one rounded", async () => {
        const { rerender } = render(<Rows selected={["One", "Two", "Four"]} />);
        expect(joins("One")).toEqual(["below"]);
        expect(joins("Two")).toEqual(["above"]);
        expect(joins("Three")).toEqual([]);
        expect(joins("Four")).toEqual([]);

        // Selecting the row between them joins all four.
        rerender(<Rows selected={["One", "Two", "Three", "Four"]} />);
        await vi.waitFor(() =>
            expect(joins("Three")).toEqual(["above", "below"]),
        );
        expect(joins("Four")).toEqual(["above"]);

        rerender(<Rows selected={["Four"]} />);
        await vi.waitFor(() => expect(joins("Four")).toEqual([]));
        expect(joins("One")).toEqual([]);
    });

    it("joins rows at different depths, but not ones with something between", () => {
        render(
            <TableScrollArea>
                <div>
                    <TableRow selected>Folder</TableRow>
                    <div>
                        <TableRow selected>Inside</TableRow>
                    </div>
                </div>
                <div>
                    <TableRow selected>Next</TableRow>
                </div>
            </TableScrollArea>,
        );
        expect(joins("Folder")).toEqual(["below"]);
        expect(joins("Inside")).toEqual(["above", "below"]);

        // A version list opened below "Inside" moves "Next" down.
        const place = (name: string, top: number) => {
            (rowNamed(name) as HTMLElement).getBoundingClientRect = () =>
                ({ top, bottom: top + 40 }) as DOMRect;
        };
        place("Folder", 0);
        place("Inside", 40);
        place("Next", 160);
        markJoinedSelectedRows(document.body);
        expect(joins("Folder")).toEqual(["below"]);
        expect(joins("Inside")).toEqual(["above"]);
        expect(joins("Next")).toEqual([]);
    });

    // DocTable renders its documents before its folders and interleaves
    // them with CSS `order`: rows join in the order they are shown.
    it("joins rows in the order they are shown, not the document's", () => {
        render(
            <TableScrollArea>
                <div>
                    <TableRow selected>A.pdf</TableRow>
                    <TableRow selected>Z.pdf</TableRow>
                </div>
                <div>
                    <TableRow selected>M folder</TableRow>
                </div>
            </TableScrollArea>,
        );
        const place = (name: string, top: number) => {
            (rowNamed(name) as HTMLElement).getBoundingClientRect = () =>
                ({ top, bottom: top + 40 }) as DOMRect;
        };
        // Shown A, M, Z.
        place("A.pdf", 0);
        place("M folder", 40);
        place("Z.pdf", 80);
        markJoinedSelectedRows(document.body);
        expect(joins("A.pdf")).toEqual(["below"]);
        expect(joins("M folder")).toEqual(["above", "below"]);
        expect(joins("Z.pdf")).toEqual(["above"]);
    });
});

describe("table skeletons", () => {
    it("uses the same geometry as a table checkbox", () => {
        const { container } = render(<SkeletonCheckbox />);

        expect(container.firstChild).toHaveClass(
            "mr-3",
            "h-2.5",
            "w-2.5",
            "shrink-0",
        );
    });
});

describe("table surface", () => {
    it("uses high-contrast text for header labels", () => {
        render(<TableHeaderRow>Header</TableHeaderRow>);

        expect(screen.getByText("Header")).toHaveClass("text-gray-700");
        expect(screen.getByText("Header")).not.toHaveClass(
            "backdrop-blur-xl",
        );
    });

    it("sets its first column in line with the page title", () => {
        const { container } = render(
            <TableScrollArea>
                <div>Rows</div>
            </TableScrollArea>,
        );
        // -1px + the surface's 1px border + the first cell's 12px = the
        // title's 12px, at every screen size.
        expect(container.firstElementChild).toHaveClass("-mx-px");
        expect(container.firstElementChild!.className).not.toMatch(
            /md:-?m[xlr]-/,
        );
    });

    it("lines a table with grid lines up with the page header by its border", () => {
        const { container } = render(
            <TableScrollArea preserveGridBorder>
                <div>Rows</div>
            </TableScrollArea>,
        );
        // The page header's own 12px: the title's on the left, the buttons'
        // on the right.
        expect(container.firstElementChild).toHaveClass("mx-3");
        expect(container.firstElementChild!.className).not.toMatch(
            /md:m[xlr]-/,
        );
    });

    it("uses the table surface without a persistent liquid-glass class", () => {
        const { container } = render(
            <TableScrollArea>
                <div>Rows</div>
            </TableScrollArea>,
        );

        const surface = container.querySelector(".table-surface");
        expect(surface).not.toBeNull();
        expect(surface).not.toHaveClass("liquid-glass-subtle");
        expect(surface).not.toHaveClass("liquid-glass-flat");
        expect(surface).not.toHaveClass("tabular-review-table-surface");
    });

    it("marks tabular review surfaces so their grid border is preserved", () => {
        const { container } = render(
            <TableScrollArea preserveGridBorder>
                <div>Rows</div>
            </TableScrollArea>,
        );

        expect(container.querySelector(".table-surface")).toHaveClass(
            "tabular-review-table-surface",
        );
    });

    it("renders viewport overlays outside the scrolling content", () => {
        render(
            <TableScrollArea
                viewportOverlay={<div data-testid="viewport-overlay" />}
            >
                <div>Rows</div>
            </TableScrollArea>,
        );

        const rows = screen.getByText("Rows");
        const scrollViewport = rows.parentElement;
        const overlay = screen.getByTestId("viewport-overlay");

        expect(scrollViewport).toHaveClass("overflow-auto");
        expect(scrollViewport).not.toContainElement(overlay);
        expect(overlay.parentElement).toBe(scrollViewport?.parentElement);
        expect(overlay.parentElement).toHaveClass("relative");
    });

    it("keeps the sticky header and rows in the same scroll viewport", () => {
        render(
            <TableScrollArea header={<div>Header</div>}>
                <div>Rows</div>
            </TableScrollArea>,
        );

        const rows = screen.getByText("Rows");
        const header = screen.getByText("Header");
        const scrollViewport = rows.parentElement;

        expect(scrollViewport).toHaveClass("overflow-auto");
        expect(scrollViewport).toContainElement(header);
        expect(header.parentElement).toHaveClass(
            "table-sticky-header",
            "sticky",
            "top-0",
            "w-max",
            "min-w-full",
        );
    });

    it("marks sticky columns for an opaque app-background fallback", () => {
        render(<TableStickyCell>Sticky</TableStickyCell>);

        expect(screen.getByText("Sticky")).toHaveClass("table-sticky-cell");
    });

    it("marks sticky header cells with the first-column surface", () => {
        render(<TableStickyCell header>Header</TableStickyCell>);

        expect(screen.getByText("Header")).toHaveClass("table-sticky-cell");
    });
});

describe("table tree indentation", () => {
    it("centers each child checkbox beneath its parent chevron", () => {
        expect(tableTreeCellStyle(1)).toEqual({ paddingLeft: 37 });
        expect(tableTreeCellStyle(2)).toEqual({ paddingLeft: 62 });
    });

    it("applies tree indentation to primary cells", () => {
        render(
            <TablePrimaryCell
                label="Nested workflow"
                selected={false}
                onSelectionChange={vi.fn()}
                style={tableTreeCellStyle(1)}
            />,
        );

        expect(
            screen.getByRole("checkbox", {
                name: "Select Nested workflow",
            }).parentElement?.parentElement,
        ).toHaveStyle({ paddingLeft: "37px" });
    });
});

describe("clickable table rows", () => {
    // A row is a click shortcut for opening its item, not a control of its
    // own: it already contains a real checkbox and a real row-actions button.
    // Giving the row role="button" + tabIndex would add a third tab stop per
    // row (90 on a 30-row page), announce the whole row as one unnamed button
    // nesting those two controls, and make Space open the row instead of
    // paging the list. Live A/B: .claude/pr295-evidence/fr-02-row-tabstops-pr.log.
    it("leaves a clickable row out of the tab order and the a11y tree", async () => {
        const onClick = vi.fn();
        render(
            <TableRow onClick={onClick} data-testid="row">
                <TablePrimaryCell
                    label="Lease agreement"
                    selected={false}
                    onSelectionChange={vi.fn()}
                />
            </TableRow>,
        );

        const row = screen.getByTestId("row");
        expect(row).not.toHaveAttribute("role");
        expect(row).not.toHaveAttribute("tabindex");
        expect(screen.queryByRole("button")).not.toBeInTheDocument();

        // The click target itself is untouched.
        await userEvent.click(row);
        expect(onClick).toHaveBeenCalledTimes(1);
    });
});
