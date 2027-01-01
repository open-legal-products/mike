import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SignupPage from "./page.web";
import type { SignInOptions } from "@/app/lib/authApi";

const { signup, startGoogleOAuth, refreshSession, replace, push, authState } = vi.hoisted(() => ({
    signup: vi.fn(),
    startGoogleOAuth: vi.fn(),
    refreshSession: vi.fn(),
    replace: vi.fn(),
    push: vi.fn(),
    authState: { isAuthenticated: false },
}));

vi.mock("next/navigation", () => ({
    useRouter: () => ({ replace, push }),
}));

vi.mock("@/app/lib/authApi", () => ({
    signup,
    startGoogleOAuth,
}));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({
        isAuthenticated: authState.isAuthenticated,
        authLoading: false,
        refreshSession,
    }),
}));

vi.mock("@/app/components/site-logo", () => ({
    SiteLogo: () => <div>Mike</div>,
}));

const signInOptions = vi.hoisted(() => ({
    current: {
        options: { google: true, sso: true, setupRequired: false, signup: true } as SignInOptions,
        loaded: true,
        providersKnown: true,
    },
}));

vi.mock("@/app/hooks/useSignInOptions", () => ({
    useSignInOptions: () => signInOptions.current,
}));

describe("SignupPage", () => {
    beforeEach(() => {
        signInOptions.current = {
            options: { google: true, sso: true, setupRequired: false, signup: true },
            loaded: true,
            providersKnown: true,
        };
        signup.mockReset();
        startGoogleOAuth.mockReset();
        refreshSession.mockReset();
        replace.mockReset();
        push.mockReset();
        authState.isAuthenticated = false;
    });

    afterEach(() => {
        cleanup();
    });

    it("goes to the password page, not onboarding, when no confirmation is needed", async () => {
        signup.mockResolvedValue({ requiresEmailConfirmation: false });
        let finishRefresh!: () => void;
        refreshSession.mockImplementation(() => new Promise<void>((resolve) => {
            finishRefresh = resolve;
        }));
        const view = render(<SignupPage />);
        fireEvent.change(screen.getByRole("textbox", { name: "Email" }), {
            target: { value: "alex@example.com" },
        });
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Sign up" }));
        });

        // AuthContext publishes the user before refreshSession resolves.
        // The existing-session redirect must not race the signup handoff.
        authState.isAuthenticated = true;
        view.rerender(<SignupPage />);
        expect(replace).not.toHaveBeenCalled();
        await act(async () => finishRefresh());
        view.rerender(<SignupPage />);

        expect(replace).toHaveBeenCalledExactlyOnceWith("/signup/password");
    });

    it("asks for an email address only and waits for email confirmation", async () => {
        signup.mockResolvedValue({
            user: { id: "user-1" },
            requiresEmailConfirmation: true,
        });
        const user = userEvent.setup();
        render(<SignupPage />);

        // The password is chosen after the mailed link, never here.
        expect(document.querySelector('input[type="password"]')).toBeNull();

        await user.type(
            screen.getByRole("textbox", { name: "Email" }),
            " alex@example.com ",
        );
        await user.click(screen.getByRole("button", { name: "Sign up" }));

        expect(signup).toHaveBeenCalledExactlyOnceWith("alex@example.com");
        expect(push).toHaveBeenCalledWith("/signup/check-email");
    });

    async function fillAndSubmit() {
        const user = userEvent.setup();
        render(<SignupPage />);
        await user.type(
            screen.getByRole("textbox", { name: "Email" }),
            "alex@example.com",
        );
        await user.click(screen.getByRole("button", { name: "Sign up" }));
        return user;
    }

    it.each([
        [
            "an address that is already registered",
            Object.assign(new Error("User already registered"), {
                status: 422,
                code: "user_already_exists",
            }),
            "An account with this email already exists. Log in instead.",
        ],
        [
            "too many attempts",
            Object.assign(new Error("Request rate limit reached"), {
                status: 429,
            }),
            "Too many attempts. Wait a moment and try again.",
        ],
        [
            // The per-mailbox limit lasts up to an hour; "a moment" would
            // be wrong, so the backend's own sentence is shown.
            "the limit on mail to one address",
            Object.assign(
                new Error(
                    "Too many emails have been requested for this address. Use the newest one, or try again later.",
                ),
                { status: 429, code: "rate_limited" },
            ),
            "Too many emails have been requested for this address. Use the newest one, or try again later.",
        ],
        [
            "a dropped connection",
            new TypeError("Failed to fetch"),
            "Mike couldn't reach the server. Check your connection and try again.",
        ],
    ])("explains %s", async (_label, thrown, shown) => {
        signup.mockRejectedValue(thrown);

        await fillAndSubmit();

        expect(await screen.findByRole("alert")).toHaveTextContent(shown);
    });

    it("shows a failure as a popup that can be dismissed", async () => {
        signup.mockRejectedValue(new TypeError("Failed to fetch"));
        await fillAndSubmit();

        expect(await screen.findByRole("alert")).toBeVisible();
        await userEvent.click(
            screen.getByRole("button", { name: "Dismiss warning" }),
        );
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("hides Google when the deployment has not configured it", () => {
        signInOptions.current = {
            options: { google: false, sso: false, setupRequired: false, signup: true },
            loaded: true,
            providersKnown: true,
        };
        render(<SignupPage />);
        expect(screen.getByRole("button", { name: "Sign up" })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
    });

    it("explains that sign-up is closed instead of showing a form that cannot work", () => {
        signInOptions.current = {
            options: { google: false, sso: false, setupRequired: false, signup: false },
            loaded: true,
            providersKnown: true,
        };
        render(<SignupPage />);
        expect(
            screen.getByRole("heading", { name: "Sign-up isn't open yet" }),
        ).toBeInTheDocument();
        expect(screen.getByText(/can't send confirmation emails/)).toBeInTheDocument();
        expect(screen.getByRole("link", { name: "Log in" })).toHaveAttribute("href", "/login");
        expect(screen.queryByRole("button", { name: "Sign up" })).toBeNull();
    });

    it("says who creates accounts where nobody can sign up", () => {
        signInOptions.current = {
            options: { google: false, sso: false, setupRequired: false, signup: false, emailLinks: false },
            loaded: true,
            providersKnown: true,
        };
        render(<SignupPage />);
        expect(screen.getByRole("heading", { name: "Accounts are created for you" })).toBeInTheDocument();
        expect(screen.queryByText(/configure email/)).toBeNull();
        expect(screen.getByRole("link", { name: "Log in" })).toHaveAttribute("href", "/login");
        expect(screen.queryByRole("button", { name: "Sign up" })).toBeNull();
    });

    it("sends the first visitor of a new deployment to setup", () => {
        signInOptions.current = {
            options: { google: false, sso: false, setupRequired: true, signup: true },
            loaded: true,
            providersKnown: true,
        };
        render(<SignupPage />);
        expect(replace).toHaveBeenCalledWith("/setup");
    });

    it("places Google after the primary signup action without offering SSO", () => {
        render(<SignupPage />);

        const signup = screen.getByRole("button", { name: "Sign up" });
        const google = screen.getByRole("button", {
            name: "Continue with Google",
        });
        expect(
            signup.compareDocumentPosition(google) &
                Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(
            screen.queryByRole("button", { name: "Continue with SSO" }),
        ).not.toBeInTheDocument();
    });
});
