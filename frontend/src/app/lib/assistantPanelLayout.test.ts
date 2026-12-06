import { describe, expect, it } from "vitest";
import {
    ASSISTANT_PANEL_DEFAULT_WIDTH,
    ASSISTANT_PANEL_MAX_WIDTH,
    ASSISTANT_PANEL_MIN_WIDTH,
    assistantPanelDocks,
    assistantPanelMaxWidth,
    clampAssistantPanelWidth,
} from "./assistantPanelLayout";

describe("assistant panel width", () => {
    it("keeps a requested width between the minimum and the maximum", () => {
        expect(clampAssistantPanelWidth(100, 1920)).toBe(ASSISTANT_PANEL_MIN_WIDTH);
        expect(clampAssistantPanelWidth(5000, 1920)).toBe(ASSISTANT_PANEL_MAX_WIDTH);
        expect(clampAssistantPanelWidth(456.4, 1920)).toBe(456);
    });

    it("leaves the sidebar and the page their room on a smaller window", () => {
        // 1280 wide: 640 for the sidebar and the page, the rest at most.
        expect(assistantPanelMaxWidth(1280)).toBe(640);
        expect(clampAssistantPanelWidth(700, 1280)).toBe(640);
        // The default still fits the narrowest window the panel docks in.
        expect(clampAssistantPanelWidth(ASSISTANT_PANEL_DEFAULT_WIDTH, 1024)).toBe(
            ASSISTANT_PANEL_DEFAULT_WIDTH,
        );
    });

    it("never goes below the minimum, however narrow the window", () => {
        expect(assistantPanelMaxWidth(700)).toBe(ASSISTANT_PANEL_MIN_WIDTH);
        expect(clampAssistantPanelWidth(500, 700)).toBe(ASSISTANT_PANEL_MIN_WIDTH);
    });

    it("falls back to the default for a width that is not a number", () => {
        expect(clampAssistantPanelWidth(Number.NaN, 1440)).toBe(
            ASSISTANT_PANEL_DEFAULT_WIDTH,
        );
    });

    it("docks from 1024px up and floats below it", () => {
        expect(assistantPanelDocks(1024)).toBe(true);
        expect(assistantPanelDocks(1023)).toBe(false);
    });
});
