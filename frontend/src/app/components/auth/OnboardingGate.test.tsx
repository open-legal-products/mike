import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OnboardingGate } from "./OnboardingGate";

const state = vi.hoisted(() => ({
    pathname: "/assistant",
    profile: {
        displayName: "Alex",
        onboardingComplete: false,
    } as { displayName: string | null; onboardingComplete: boolean },
    replace: vi.fn(),
    user: { id: "user-1" } as { id: string; passwordPending?: boolean },
}));

vi.mock("next/navigation", () => ({
    usePathname: () => state.pathname,
    useRouter: () => ({ replace: state.replace }),
}));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ user: state.user }),
}));

vi.mock("@/app/contexts/UserProfileContext", () => ({
    useUserProfile: () => ({ profile: state.profile, loading: false }),
}));

vi.mock("@/app/components/shared/FullScreenLoader", () => ({
    FullScreenLoader: () => <div>Loading</div>,
}));

describe("OnboardingGate", () => {
    beforeEach(() => {
        state.pathname = "/assistant";
        state.profile = {
            displayName: "Alex",
            onboardingComplete: false,
        };
        state.replace.mockReset();
        state.user = { id: "user-1" };
    });

    it.each(["/assistant", "/onboarding/profile"])("sends an account with no password yet from %s to choose one", async (path) => {
        state.user = { id: "user-1", passwordPending: true };
        state.pathname = path;
        render(
            <OnboardingGate>
                <div>Main app</div>
            </OnboardingGate>,
        );

        expect(screen.queryByText("Main app")).not.toBeInTheDocument();
        await waitFor(() =>
            expect(state.replace).toHaveBeenCalledExactlyOnceWith("/signup/password"),
        );
    });

    it("lets an account with no password yet stay on the page that sets it", () => {
        state.user = { id: "user-1", passwordPending: true };
        state.pathname = "/signup/password";
        render(
            <OnboardingGate>
                <div>Choose a password</div>
            </OnboardingGate>,
        );

        expect(screen.getByText("Choose a password")).toBeInTheDocument();
        expect(state.replace).not.toHaveBeenCalled();
    });

    it("keeps incomplete users out of the main app", async () => {
        render(
            <OnboardingGate>
                <div>Main app</div>
            </OnboardingGate>,
        );

        expect(screen.queryByText("Main app")).not.toBeInTheDocument();
        await waitFor(() =>
            expect(state.replace).toHaveBeenCalledWith("/onboarding/profile"),
        );
    });

    it.each(["/onboarding/profile", "/onboarding/practice", "/onboarding/invitations", "/onboarding/models"])("allows incomplete users to use %s", (path) => {
        state.pathname = path;
        render(
            <OnboardingGate>
                <div>Profile step</div>
            </OnboardingGate>,
        );

        expect(screen.getByText("Profile step")).toBeInTheDocument();
        expect(state.replace).not.toHaveBeenCalled();
    });

    it("allows users without a display name to continue to practice onboarding", () => {
        state.pathname = "/onboarding/practice";
        state.profile = {
            displayName: null,
            onboardingComplete: false,
        };
        render(
            <OnboardingGate>
                <div>Practice step</div>
            </OnboardingGate>,
        );

        expect(screen.getByText("Practice step")).toBeInTheDocument();
        expect(state.replace).not.toHaveBeenCalled();
    });

    it.each([
        "/login/sso",
        "/reset-password",
        "/forgot-password",
        "/verify-mfa",
    ])(
        "lets incomplete users reach the credential-recovery page %s",
        (path) => {
            state.pathname = path;
            render(
                <OnboardingGate>
                    <div>Recovery page</div>
                </OnboardingGate>,
            );

            expect(screen.getByText("Recovery page")).toBeInTheDocument();
            expect(state.replace).not.toHaveBeenCalled();
        },
    );

    it.each(["/onboarding/practice", "/onboarding/invitations"])("redirects completed users away from %s", async (path) => {
        state.pathname = path;
        state.profile = {
            displayName: "Alex",
            onboardingComplete: true,
        };
        render(
            <OnboardingGate>
                <div>Practice step</div>
            </OnboardingGate>,
        );

        expect(screen.queryByText("Practice step")).not.toBeInTheDocument();
        await waitFor(() =>
            expect(state.replace).toHaveBeenCalledWith("/assistant"),
        );
    });
});
