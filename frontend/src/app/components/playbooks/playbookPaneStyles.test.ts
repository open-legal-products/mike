import { describe, expect, it } from "vitest";
import { EDITOR_SURFACE_CLASS } from "@/app/components/ui/liquid-surface";
import { PLAYBOOK_PANE_SURFACE_CLASS } from "./playbookPaneStyles";

describe("playbook pane surface", () => {
    it("is the editor card", () => {
        expect(PLAYBOOK_PANE_SURFACE_CLASS.split(" ")).toEqual(
            expect.arrayContaining([
                ...EDITOR_SURFACE_CLASS.split(" "),
            ]),
        );
    });

    it("is marked for joining two panes side by side", () => {
        expect(PLAYBOOK_PANE_SURFACE_CLASS.split(" ")).toContain(
            "playbook-pane",
        );
    });
});
