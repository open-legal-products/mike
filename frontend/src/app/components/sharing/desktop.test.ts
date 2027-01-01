import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useInvitationsStep } from "./desktop";

describe("the desktop app's onboarding steps", () => {
    it("has three steps and goes on to the one it is given", async () => {
        const { result } = renderHook(() => useInvitationsStep("user-1"));
        expect(result.current.stepCount).toBe(3);
        await expect(
            result.current.invitationsStepOr("/onboarding/models"),
        ).resolves.toBe("/onboarding/models");
    });

    // A save that ends after the person went back with the window's own
    // Back button must not carry them forward again.
    it("has nowhere to go on to once the step has been left", async () => {
        const { result, unmount } = renderHook(() =>
            useInvitationsStep("user-1"),
        );
        const { invitationsStepOr } = result.current;
        unmount();
        await expect(invitationsStepOr("/onboarding/models")).resolves.toBeNull();
    });
});
