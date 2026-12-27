import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { TabularCell as TabularCellData } from "../shared/types";
import { TabularCell } from "./TabularCell";

describe("TabularCell", () => {
    it("passes the cited source document through the click handler", () => {
        const onCitationClick = vi.fn();
        const cell = {
            id: "cell-1",
            status: "done",
            content: {
                summary:
                    "Answer [[document:doc-2||page:4||quote:Exact language]]",
                flag: "grey",
                reasoning: "",
            },
        } as TabularCellData;

        render(
            <TabularCell
                cell={cell}
                onExpand={vi.fn()}
                onCitationClick={onCitationClick}
            />,
        );

        fireEvent.click(screen.getByTitle('Page 4: "Exact language"'));

        expect(onCitationClick).toHaveBeenCalledWith(
            4,
            "Exact language",
            undefined,
            undefined,
            "doc-2",
        );
    });

    it.each([
        ["generating", undefined],
        ["error", undefined],
        ["done", { summary: "", flag: "grey", reasoning: "" }],
        ["done", { summary: "Answer", flag: "grey", reasoning: "" }],
    ] as const)(
        "fills the row's height when %s",
        (status, content) => {
            const { container } = render(
                <TabularCell
                    cell={{ id: "cell-1", status, content } as TabularCellData}
                    onExpand={vi.fn()}
                />,
            );
            // The row sets the height; nothing in the cell fixes its own.
            expect(container.firstElementChild).toHaveClass("h-full");
            expect(container.innerHTML).not.toMatch(/\bh-8\b/);
        },
    );
});
