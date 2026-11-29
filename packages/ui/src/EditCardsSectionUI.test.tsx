import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { EditCardUI } from "./EditCardUI";
import { EditCardsSectionUI } from "./EditCardsSectionUI";

describe("EditCardsSectionUI", () => {
    it("renders a single edit directly without the section wrapper", () => {
        const { container } = render(
            <EditCardsSectionUI
                summary="1 tracked change"
                actions={<button type="button">Accept all</button>}
                className="test-surface"
            >
                <article>Only edit</article>
            </EditCardsSectionUI>,
        );

        expect(container.firstElementChild).toBe(
            screen.getByText("Only edit"),
        );
        expect(screen.queryByText("1 tracked change")).toBeNull();
        expect(screen.queryByRole("button", { name: "Accept all" })).toBeNull();
        expect(
            screen.queryByRole("button", { name: "Collapse edits" }),
        ).toBeNull();
    });

    it("renders its summary and actions and toggles the cards", async () => {
        const user = userEvent.setup();

        render(
            <EditCardsSectionUI
                summary="2 tracked changes"
                actions={<button type="button">Accept all</button>}
                className="test-surface"
            >
                <div>First edit</div>
                <div>Second edit</div>
            </EditCardsSectionUI>,
        );

        expect(screen.getByText("2 tracked changes")).toHaveClass("text-sm");
        expect(
            screen.getByRole("group", { name: "Tracked change actions" }),
        ).toBeInTheDocument();
        expect(screen.getByText("First edit")).toBeVisible();

        await user.click(screen.getByRole("button", { name: "Collapse edits" }));
        expect(screen.queryByText("First edit")).toBeNull();
        expect(
            screen.getByRole("button", { name: "Expand edits" }),
        ).toHaveAttribute("aria-expanded", "false");

        await user.click(screen.getByRole("button", { name: "Expand edits" }));
        expect(screen.getByText("Second edit")).toBeVisible();
    });

    it("draws one card around its edits, with a full-width line above each", () => {
        const edit = (text: string) => (
            <EditCardUI key={text} replacementText={text} surfaceClassName="edit-surface" />
        );
        const { container, rerender } = render(
            <EditCardsSectionUI summary="2 tracked changes" className="section-surface">
                {[edit("First"), edit("Second")]}
            </EditCardsSectionUI>,
        );
        expect(container.firstElementChild).toHaveClass("section-surface");
        expect(container.querySelector(".edit-surface")).toBeNull();
        const list = screen.getByText("First").closest("[class*=border-t]");
        expect(list?.children).toHaveLength(2);
        // The inset is the edits' own, so their lines run edge to edge.
        expect(list?.className).not.toMatch(/(^| )p[xlr]?-/);

        // A single edit has no section to share, so it keeps its own card.
        rerender(
            <EditCardsSectionUI summary="1 tracked change" className="section-surface">
                {[edit("First")]}
            </EditCardsSectionUI>,
        );
        expect(container.querySelector(".section-surface")).toBeNull();
        expect(container.firstElementChild).toHaveClass("edit-surface");
    });
});
