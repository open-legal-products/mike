import { describe, expect, it } from "vitest";
import { toolNeedsApproval } from "./connectorOwner";

describe("toolNeedsApproval", () => {
    it.each([
        ["allow", true, false],
        ["allow", false, false],
        ["ask", true, true],
        ["ask", false, true],
        [null, true, true],
        [null, false, false],
    ] as const)("permission %s, write %s: asks %s", (permission, write, asks) => {
        expect(toolNeedsApproval({ write, permission })).toBe(asks);
    });
});
