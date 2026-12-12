import { describe, expect, it } from "vitest";
import { isWordQuickActionSkill } from "../../../word-addin/src/taskpane/lib/quickActions";

describe("Word quick-action skills", () => {
    it("excludes Compare Documents by its stable default key after a rename", () => {
        expect(
            isWordQuickActionSkill({
                default_key: "compare-documents",
                metadata: { title: "My comparison" },
            }),
        ).toBe(false);
    });

    it("uses the title as a fallback and allows other skills", () => {
        expect(
            isWordQuickActionSkill({
                metadata: { title: "Compare Documents" },
            }),
        ).toBe(false);
        expect(
            isWordQuickActionSkill({
                default_key: "proofread",
                metadata: { title: "Review drafting" },
            }),
        ).toBe(true);
    });
});
