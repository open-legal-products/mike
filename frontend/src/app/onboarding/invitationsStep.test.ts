import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    INVITATIONS_STEP_PATH,
    onboardingStepLabel,
    rememberInvitationsStep,
    resetInvitationsStepForTests,
    useInvitationsStep,
} from "./invitationsStep";

const { listMyOrgInvitations } = vi.hoisted(() => ({
    listMyOrgInvitations: vi.fn(),
}));

vi.mock("@/app/lib/mikeApi", () => ({ listMyOrgInvitations }));

describe("useInvitationsStep", () => {
    beforeEach(() => {
        listMyOrgInvitations.mockReset().mockResolvedValue([]);
        resetInvitationsStepForTests();
    });

    it("counts four steps and leads to invitations when there are some", async () => {
        listMyOrgInvitations.mockResolvedValue([{ id: "invite-1" }]);
        const { result } = renderHook(() => useInvitationsStep("user-1"));
        expect(result.current.stepCount).toBeNull();
        await waitFor(() => expect(result.current.stepCount).toBe(4));
        await expect(result.current.invitationsStepOr("/onboarding/models")).resolves.toBe(
            INVITATIONS_STEP_PATH,
        );
    });

    it("counts three steps and skips invitations when there are none", async () => {
        const { result } = renderHook(() => useInvitationsStep("user-1"));
        await waitFor(() => expect(result.current.stepCount).toBe(3));
        await expect(result.current.invitationsStepOr("/onboarding/models")).resolves.toBe(
            "/onboarding/models",
        );
    });

    it("asks once per person and keeps the first answer", async () => {
        const first = renderHook(() => useInvitationsStep("user-1"));
        await waitFor(() => expect(first.result.current.stepCount).toBe(3));
        first.unmount();

        listMyOrgInvitations.mockResolvedValue([{ id: "invite-1" }]);
        const again = renderHook(() => useInvitationsStep("user-1"));
        // Known at once, with no empty line while it is asked again.
        expect(again.result.current.stepCount).toBe(3);
        expect(listMyOrgInvitations).toHaveBeenCalledTimes(1);

        const other = renderHook(() => useInvitationsStep("user-2"));
        await waitFor(() => expect(other.result.current.stepCount).toBe(4));
        expect(listMyOrgInvitations).toHaveBeenCalledTimes(2);
    });

    it("answers nothing to a step that was left while it asked", async () => {
        let finish!: (invitations: unknown[]) => void;
        listMyOrgInvitations.mockReturnValue(
            new Promise((resolve) => {
                finish = resolve;
            }),
        );
        const left = renderHook(() => useInvitationsStep("user-1"));
        const late = left.result.current.invitationsStepOr("/onboarding/models");
        left.unmount();
        // The same step, opened again: the first visit's question stays dropped.
        const back = renderHook(() => useInvitationsStep("user-1"));
        const asked = back.result.current.invitationsStepOr("/onboarding/models");
        await act(async () => {
            finish([]);
        });

        await expect(late).resolves.toBeNull();
        await expect(asked).resolves.toBe("/onboarding/models");
    });

    it("shares one lookup between steps asking at the same time", async () => {
        let finish!: (invitations: unknown[]) => void;
        listMyOrgInvitations.mockReturnValue(
            new Promise((resolve) => {
                finish = resolve;
            }),
        );
        const a = renderHook(() => useInvitationsStep("user-1"));
        const b = renderHook(() => useInvitationsStep("user-1"));
        await act(async () => finish([]));
        expect(a.result.current.stepCount).toBe(3);
        expect(b.result.current.stepCount).toBe(3);
        expect(listMyOrgInvitations).toHaveBeenCalledTimes(1);
    });

    it("shows the step when the lookup fails, and asks again next time", async () => {
        listMyOrgInvitations.mockRejectedValue(new Error("offline"));
        const first = renderHook(() => useInvitationsStep("user-1"));
        await waitFor(() => expect(first.result.current.stepCount).toBe(4));
        await expect(first.result.current.invitationsStepOr("/onboarding/models")).resolves.toBe(
            INVITATIONS_STEP_PATH,
        );
        first.unmount();

        listMyOrgInvitations.mockResolvedValue([]);
        const again = renderHook(() => useInvitationsStep("user-1"));
        expect(again.result.current.stepCount).toBeNull();
        await waitFor(() => expect(again.result.current.stepCount).toBe(3));
    });

    it("keeps the step once it has been reached", async () => {
        const first = renderHook(() => useInvitationsStep("user-1"));
        await waitFor(() => expect(first.result.current.stepCount).toBe(3));
        first.unmount();

        rememberInvitationsStep("user-1");
        const again = renderHook(() => useInvitationsStep("user-1"));
        expect(again.result.current.stepCount).toBe(4);
    });
});

describe("onboardingStepLabel", () => {
    it("names the step, or nothing while the count is unknown", () => {
        expect(onboardingStepLabel(2, 3)).toBe("Step 2 of 3");
        expect(onboardingStepLabel(2, null)).toBeNull();
    });
});
