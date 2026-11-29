import { createRef, type ComponentProps } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HighlightBubble } from "./HighlightBubble";

function renderBubble(props: Partial<ComponentProps<typeof HighlightBubble>> = {}) {
    const hostRef = createRef<HTMLDivElement>();
    return render(
        <div ref={hostRef}>
            <span className="pdf-text-highlight">quote</span>
            <HighlightBubble hostRef={hostRef} highlightKey="1" label="Citation 1" onClose={vi.fn()} {...props} />
        </div>,
    );
}
const names = () =>
    screen.getAllByRole("button", { hidden: true }).map((button) => button.getAttribute("aria-label") ?? button.textContent);

afterEach(() => vi.restoreAllMocks());

describe("HighlightBubble", () => {
    it("offers previous, next and close for a citation", () => {
        const onPrevious = vi.fn();
        const onNext = vi.fn();
        const onClose = vi.fn();
        renderBubble({ onPrevious, onNext, onClose });
        expect(names()).toEqual(["Previous citation", "Next citation", "Clear highlight"]);
        for (const button of screen.getAllByRole("button", { hidden: true })) fireEvent.click(button);
        for (const handler of [onPrevious, onNext, onClose]) expect(handler).toHaveBeenCalledOnce();
        expect(screen.getByLabelText("Citation 1")).toHaveClass("liquid-glass-translucent", "rounded-full");
    });

    it("offers accept and reject first for a tracked change", () => {
        const onResolve = vi.fn();
        renderBubble({ onResolve });
        expect(names()).toEqual(["Accept", "Reject", "Previous change", "Next change", "Clear highlight"]);
        fireEvent.click(screen.getByText("Accept"));
        fireEvent.click(screen.getByText("Reject"));
        expect(onResolve.mock.calls).toEqual([["accept"], ["reject"]]);
    });

    it("disables what cannot be done", () => {
        const { unmount } = renderBubble({ onResolve: vi.fn(), resolveDisabled: true, onNext: vi.fn() });
        const disabled = () =>
            screen.getAllByRole<HTMLButtonElement>("button", { hidden: true }).map((button) => button.disabled);
        expect(disabled()).toEqual([true, true, true, false, false]);
        unmount();
        // Neither answer can be given twice while the first is being saved.
        renderBubble({ onResolve: vi.fn(), resolving: "accept" });
        expect(disabled().slice(0, 2)).toEqual([true, true]);
    });

    it("leaves the caret and selection in the document when pressed", () => {
        renderBubble();
        expect(fireEvent.mouseDown(screen.getByRole("group", { hidden: true }))).toBe(false);
    });

    it("shows above the highlight once it is painted, and hides while it is scrolled away", async () => {
        let top = 300;
        vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
            return this.getAttribute("role") === "group" ? new DOMRect(0, 0, 120, 36) : new DOMRect(0, 0, 600, 800);
        });
        vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(
            () => [new DOMRect(40, top, 200, 20)] as unknown as DOMRectList,
        );
        renderBubble();
        const bubble = screen.getByRole("group", { hidden: true });
        await waitFor(() => expect(bubble).toBeVisible());
        expect(bubble.style.transform).toBe("translate(40px, 258px)");
        top = 2000;
        await waitFor(() => expect(bubble).not.toBeVisible());
        top = 400;
        await waitFor(() => expect(bubble.style.transform).toBe("translate(40px, 358px)"));
        expect(bubble).toBeVisible();
    });

    it("docks at once when there is nothing to paint", async () => {
        renderBubble({ hasMark: false });
        await waitFor(() => expect(screen.getByRole("group")).toBeVisible());
    });
});
