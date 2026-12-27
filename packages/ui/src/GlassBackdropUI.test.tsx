import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GlassBackdropUI } from "./GlassBackdropUI";
import { HeaderButtonUI, HeaderButtonsUI } from "./HeaderButtonsUI";

const layer = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[data-slot="glass-backdrop"]');

function stubBrowser(brand: string) {
    vi.stubGlobal("navigator", { userAgentData: { brands: [{ brand }] } });
}

describe("GlassBackdropUI", () => {
    let resize: () => void = () => {};

    beforeEach(() => {
        vi.stubGlobal(
            "ResizeObserver",
            class {
                constructor(callback: () => void) {
                    resize = callback;
                }
                observe() {
                    resize();
                }
                disconnect() {}
            },
        );
        vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(74);
        vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(38);
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("draws a lens the size of the surface where the browser can", () => {
        stubBrowser("Chromium");
        const { container } = render(<GlassBackdropUI lens />);
        const filter = container.querySelector("filter")!;
        expect(filter).toHaveAttribute("width", "74");
        expect(filter).toHaveAttribute("height", "38");
        expect(filter.id).toMatch(/^[\w-]+$/);

        vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(120);
        act(() => resize());
        expect(container.querySelector("filter")).toHaveAttribute("width", "120");
    });

    it("leaves the stylesheet's blur alone where a lens would drop it", () => {
        stubBrowser("Firefox");
        const { container } = render(<GlassBackdropUI lens />);
        expect(container.querySelector("filter")).toBeNull();
        expect(layer(container)).not.toHaveAttribute("style");
    });

    it("draws no lens unless asked", () => {
        stubBrowser("Chromium");
        const { container } = render(<GlassBackdropUI density="panel" />);
        expect(container.querySelector("filter")).toBeNull();
        expect(layer(container)).toHaveAttribute("data-density", "panel");
    });

    it("backs a header group, hidden from assistive technology, but not a plain one", () => {
        const group = (surface: "subtle" | "plain") =>
            render(
                <HeaderButtonsUI surface={surface}>
                    <HeaderButtonUI iconOnly aria-label="New" />
                </HeaderButtonsUI>,
            ).container;
        const glass = group("subtle");
        expect(glass.firstElementChild).toHaveClass("liquid-glass-clear");
        expect(layer(glass)).toHaveAttribute("aria-hidden", "true");
        const plain = group("plain");
        expect(plain.firstElementChild).not.toHaveClass("liquid-glass-clear");
        expect(layer(plain)).toBeNull();
    });
});
