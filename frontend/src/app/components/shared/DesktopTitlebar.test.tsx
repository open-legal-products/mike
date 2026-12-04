import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DesktopTitlebar } from "./DesktopTitlebar";

function stubNavigation(state: { canGoBack: boolean; canGoForward: boolean }) {
    const history = Object.assign(new EventTarget(), state);
    vi.stubGlobal("navigation", history);
    return history;
}

describe("DesktopTitlebar", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("keeps the buttons out of a browser, where the desktop app has not shown them", () => {
        stubNavigation({ canGoBack: true, canGoForward: true });
        const { container } = render(<DesktopTitlebar />);
        expect(
            container.querySelector('[data-slot="desktop-history"]'),
        ).toHaveClass("hidden");
    });

    it("offers only the directions the history can move in, and follows it", () => {
        const history = stubNavigation({ canGoBack: false, canGoForward: false });
        render(<DesktopTitlebar />);
        const back = screen.getByRole("button", { name: "Back", hidden: true });
        const forward = screen.getByRole("button", { name: "Forward", hidden: true });
        expect(back).toBeDisabled();
        expect(forward).toBeDisabled();

        act(() => {
            history.canGoBack = true;
            history.dispatchEvent(new Event("currententrychange"));
        });
        expect(back).toBeEnabled();
        expect(forward).toBeDisabled();
    });

    it("moves through the page's own history", async () => {
        stubNavigation({ canGoBack: true, canGoForward: true });
        const goBack = vi.spyOn(window.history, "back").mockImplementation(() => {});
        const goForward = vi.spyOn(window.history, "forward").mockImplementation(() => {});
        render(<DesktopTitlebar />);
        await userEvent.click(screen.getByRole("button", { name: "Back", hidden: true }));
        await userEvent.click(screen.getByRole("button", { name: "Forward", hidden: true }));
        expect(goBack).toHaveBeenCalledTimes(1);
        expect(goForward).toHaveBeenCalledTimes(1);
    });
});
