import { fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { NoticeCardUI, noticeActionClassName } from "./NoticeCardUI";

describe("NoticeCardUI", () => {
    it("draws the glass card with title, indented message and a named close button", () => {
        const onDismiss = vi.fn();
        render(
            <NoticeCardUI
                role="alert"
                title="Couldn't save"
                message="Check your connection."
                onDismiss={onDismiss}
                dismissLabel="Dismiss warning"
            />,
        );

        const card = screen.getByRole("alert");
        expect(card).toHaveClass("liquid-glass-float");
        expect(card).toHaveAttribute("data-tone", "error");
        // The tone colours the title; the message overrides it to black.
        expect(screen.getByText("Couldn't save").parentElement?.parentElement).toHaveClass(
            "text-red-600",
        );
        expect(screen.getByText("Check your connection.")).toHaveClass("text-black");

        fireEvent.click(screen.getByRole("button", { name: "Dismiss warning" }));
        expect(onDismiss).toHaveBeenCalledOnce();
    });

    it("draws a one-line confirmation as a title alone", () => {
        const { container } = render(
            <NoticeCardUI tone="success" title="Saved" onDismiss={() => {}} />,
        );
        const title = screen.getByText("Saved");
        // The title's size and weight, in the tone colour, with nothing under it.
        expect(title).toHaveClass("text-sm", "font-medium");
        expect(title).not.toHaveClass("mb-1");
        expect(container.querySelector(".text-black")).toBeNull();
        const row = title.parentElement?.parentElement;
        expect(row).toHaveClass("flex", "text-emerald-700");
        expect(row?.querySelector("svg")).toHaveClass("text-emerald-700");
        expect(container.firstElementChild).toHaveAttribute(
            "data-tone",
            "success",
        );
    });

    it("colours an info notice's title and icon blue, its message black", () => {
        render(<NoticeCardUI tone="info" title="Heads up" message="Details." />);
        const row = screen.getByText("Heads up").parentElement?.parentElement;
        // -700 is the blue shade globals.css lightens for dark mode.
        expect(row).toHaveClass("text-blue-700");
        expect(row?.querySelector("svg")).toHaveClass("text-blue-700");
        expect(screen.getByText("Details.")).toHaveClass("text-black");
    });

    it("keeps supplementary content under a title with no message", () => {
        render(
            <NoticeCardUI title="M" onDismiss={() => {}}>
                <p>extra</p>
            </NoticeCardUI>,
        );
        expect(screen.getByText("M")).toHaveClass("text-sm", "font-medium", "mb-1");
        expect(screen.getByText("extra").parentElement).toBe(
            screen.getByText("M").parentElement,
        );
    });

    it("pads every side by 12px, with or without actions", () => {
        const { rerender } = render(
            <NoticeCardUI data-testid="card" title="T" message="M" onDismiss={() => {}} />,
        );
        const card = screen.getByTestId("card");
        expect(card).toHaveClass("p-3");
        // Centred on the title's first line, 12px from the side.
        expect(screen.getByRole("button", { name: "Dismiss notification" }))
            .toHaveClass("right-3", "top-3.5");
        // The title wraps before the close button rather than under it.
        expect(screen.getByText("T")).toHaveClass("pr-5");

        rerender(
            <NoticeCardUI
                data-testid="card"
                title="T"
                message="M"
                onDismiss={() => {}}
                actions={<button type="button">Retry</button>}
            />,
        );
        expect(card).toHaveClass("p-3");
    });

    it("draws the primary black, the secondary as text and a third blue at the left", () => {
        expect(noticeActionClassName("primary")).toContain("bg-gray-950/88");
        expect(noticeActionClassName()).toContain("bg-gray-950/88");
        expect(noticeActionClassName("secondary")).not.toMatch(/bg-(blue|gray)/);
        // Darker than a plain text button's muted grey.
        expect(noticeActionClassName("secondary")).toContain("text-gray-700");
        expect(noticeActionClassName("secondary")).not.toContain("text-muted-foreground");
        expect(noticeActionClassName("tertiary")).toContain("bg-blue-600/90");
        // A third action sits at the left of the row, the others at the right.
        expect(noticeActionClassName("tertiary")).toContain("mr-auto");
        expect(noticeActionClassName("secondary")).not.toContain("mr-auto");
        expect(noticeActionClassName("primary")).not.toContain("mr-auto");
    });

    it("has no close button when the notice cannot be closed", () => {
        render(<NoticeCardUI role="note" title="Locked in" message="M" />);
        expect(screen.queryByRole("button")).toBeNull();
        // Nothing to keep clear of, so the title runs the full width.
        expect(screen.getByText("Locked in")).not.toHaveClass("pr-5");
    });

    it("keeps the title, message and supplementary content in the same text column", () => {
        render(
            <NoticeCardUI title="T" message="M" onDismiss={() => {}}>
                <p>extra</p>
            </NoticeCardUI>,
        );
        const textColumn = screen.getByText("T").parentElement;
        expect(screen.getByText("M").parentElement).toBe(textColumn);
        expect(screen.getByText("extra").parentElement).toBe(textColumn);
    });

    it("uses a caller's icon in place of the tone icon", () => {
        render(
            <NoticeCardUI
                title="Locked"
                icon={<span data-testid="custom-icon" />}
                onDismiss={() => {}}
            />,
        );
        expect(screen.getByTestId("custom-icon")).toBeInTheDocument();
        expect(screen.getByText("Locked").querySelector("svg")).toBeNull();
    });

    it("renders the action row and forwards the ref and DOM props", () => {
        const ref = createRef<HTMLDivElement>();
        render(
            <NoticeCardUI
                ref={ref}
                role="status"
                tabIndex={-1}
                data-testid="card"
                className="h-auto"
                title="Exported"
                onDismiss={() => {}}
                actions={
                    <button type="button" className={noticeActionClassName()}>
                        Open
                    </button>
                }
            />,
        );
        const card = screen.getByTestId("card");
        expect(ref.current).toBe(card);
        expect(card).toHaveAttribute("role", "status");
        expect(card).toHaveAttribute("tabindex", "-1");
        expect(card).toHaveClass("h-auto");
        expect(screen.getByRole("button", { name: "Open" }).parentElement)
            .toHaveClass("justify-end");
    });
});
