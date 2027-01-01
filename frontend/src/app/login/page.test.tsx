import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import LoginPage from "./page.web";
import { AuthApiError, type SignInOptions } from "@/app/lib/authApi";
import { GATEWAY_MISCONFIGURED_MESSAGE } from "@mike/client";

/** Also the help for people who never finished signing up. */
const WRONG_CREDENTIALS =
    "The email or password is incorrect. If you never finished signing up, " +
    "choose \u201cForgot password?\u201d to set your password.";

const {
    login,
    startGoogleOAuth,
    refreshSession,
    retrySession,
    authState,
    replace,
    push,
} = vi.hoisted(() => ({
    login: vi.fn(),
    startGoogleOAuth: vi.fn(),
    refreshSession: vi.fn(),
    retrySession: vi.fn(),
    authState: { error: null as string | null },
    replace: vi.fn(),
    push: vi.fn(),
}));

vi.mock("next/navigation", () => ({
    useRouter: () => ({ replace, push }),
}));

vi.mock("@/app/lib/authApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/authApi")>()),
    login,
    startGoogleOAuth,
}));

vi.mock("@/app/contexts/AuthContext", () => ({
    SESSION_TOAST_KEY: "auth-session",
    useAuth: () => ({
        isAuthenticated: false,
        authLoading: false,
        refreshSession,
        retrySession,
        authError: authState.error,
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

describe("LoginPage", () => {
    beforeEach(() => {
        signInOptions.current = {
            options: { google: true, sso: true, setupRequired: false, signup: true },
            loaded: true,
            providersKnown: true,
        };
        authState.error = null;
        retrySession.mockReset();
        login.mockReset();
        startGoogleOAuth.mockReset();
        refreshSession.mockReset();
        refreshSession.mockResolvedValue(null);
        replace.mockReset();
        push.mockReset();
    });

    it("allows an existing account to submit a password shorter than the new minimum", async () => {
        login.mockResolvedValue({ user: { id: "user-1" } });
        const user = userEvent.setup();
        render(<LoginPage />);

        expect(screen.getByLabelText("Password")).not.toHaveAttribute(
            "placeholder",
        );

        await user.type(
            screen.getByRole("textbox", { name: "Email" }),
            "existing@example.com",
        );
        await user.type(screen.getByLabelText("Password"), "oldpass");
        await user.click(screen.getByRole("button", { name: "Log in" }));

        expect(login).toHaveBeenCalledWith("existing@example.com", "oldpass");
        expect(push).toHaveBeenCalledWith("/onboarding/profile");
    });

    it.each([
        [
            "a specific GoTrue code",
            Object.assign(new Error("Invalid login credentials"), {
                status: 400,
                code: "invalid_credentials",
            }),
            WRONG_CREDENTIALS,
        ],
        [
            // Must read exactly like a wrong password: anything else would
            // tell which addresses have accounts.
            "an unknown account",
            Object.assign(new Error("User not found"), {
                status: 404,
                code: "user_not_found",
            }),
            WRONG_CREDENTIALS,
        ],
        [
            "too many attempts",
            Object.assign(new Error("Request rate limit reached"), {
                status: 429,
            }),
            "Too many attempts. Wait a moment and try again.",
        ],
        [
            "a dropped connection",
            new TypeError("Failed to fetch"),
            "Mike couldn't reach the server. Check your connection and try again.",
        ],
    ])("explains %s instead of a generic line", async (_label, thrown, shown) => {
        login.mockRejectedValue(thrown);
        const user = userEvent.setup();
        render(<LoginPage />);

        await user.type(
            screen.getByRole("textbox", { name: "Email" }),
            "person@example.com",
        );
        await user.type(screen.getByLabelText("Password"), "correct-horse");
        await user.click(screen.getByRole("button", { name: "Log in" }));

        expect(await screen.findByRole("alert")).toHaveTextContent(shown);
    });

    it("offers Retry for a failure that may pass on a second attempt", async () => {
        login.mockRejectedValueOnce(new TypeError("Failed to fetch"));
        login.mockResolvedValueOnce({ user: { id: "user-1" } });
        const user = userEvent.setup();
        render(<LoginPage />);

        await user.type(
            screen.getByRole("textbox", { name: "Email" }),
            "person@example.com",
        );
        await user.type(screen.getByLabelText("Password"), "correct-horse");
        await user.click(screen.getByRole("button", { name: "Log in" }));

        await user.click(await screen.findByRole("button", { name: "Retry" }));

        expect(login).toHaveBeenCalledTimes(2);
        expect(push).toHaveBeenCalledWith("/onboarding/profile");
    });

    it("places Google and SSO after the primary login action", () => {
        render(<LoginPage />);

        const login = screen.getByRole("button", { name: "Log in" });
        const google = screen.getByRole("button", {
            name: "Continue with Google",
        });
        const sso = screen.getByRole("button", { name: "Continue with SSO" });
        expect(
            login.compareDocumentPosition(google) &
                Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        expect(
            google.compareDocumentPosition(sso) &
                Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
    });
    it("offers only the providers the deployment has configured", () => {
        signInOptions.current = {
            options: { google: false, sso: false, setupRequired: false, signup: true },
            loaded: true,
            providersKnown: true,
        };
        render(<LoginPage />);
        expect(screen.getByRole("button", { name: "Log in" })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Continue with SSO" })).toBeNull();
    });

    it("shows no provider buttons until the deployment has said which it offers", () => {
        signInOptions.current = {
            options: { google: true, sso: true, setupRequired: false, signup: true },
            loaded: false,
            providersKnown: false,
        };
        render(<LoginPage />);
        expect(screen.queryByRole("button", { name: "Continue with Google" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Continue with SSO" })).toBeNull();
    });

    it("draws the hinted provider buttons before the deployment's own answer arrives", () => {
        // The server rendered the page with a provider hint: the buttons
        // are in the first paint, so the card does not grow afterwards.
        signInOptions.current = {
            options: { google: true, sso: false, setupRequired: false, signup: true },
            loaded: false,
            providersKnown: true,
        };
        render(<LoginPage />);
        expect(screen.getByRole("button", { name: "Continue with Google" })).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Continue with SSO" })).toBeNull();
    });

    it("points to the operator where no email can be sent", async () => {
        signInOptions.current = {
            options: { google: false, sso: false, setupRequired: false, signup: false, emailLinks: false },
            loaded: true,
            providersKnown: true,
        };
        login.mockRejectedValueOnce(new AuthApiError(400, "invalid_credentials", "Invalid"));
        const user = userEvent.setup();
        render(<LoginPage />);
        expect(screen.queryByRole("link", { name: "Forgot password?" })).toBeNull();
        expect(screen.queryByRole("link", { name: "Sign up" })).toBeNull();
        expect(screen.getByText(/Ask the person who runs this Mike deployment/)).toBeVisible();

        await user.type(screen.getByLabelText("Email"), "ada@example.com");
        await user.type(screen.getByLabelText("Password"), "a wrong password");
        await user.click(screen.getByRole("button", { name: "Log in" }));
        expect(await screen.findByText("The email or password is incorrect.")).toBeVisible();
    });

    it("sends the first visitor of a new deployment to setup", () => {
        signInOptions.current = {
            options: { google: false, sso: false, setupRequired: true, signup: true },
            loaded: true,
            providersKnown: true,
        };
        render(<LoginPage />);
        expect(replace).toHaveBeenCalledWith("/setup");
    });
});


it("retries a failed session refresh without submitting the empty login form", async () => {
    authState.error = "Unable to check your session.";
    retrySession.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(null);
    render(<LoginPage />);
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Mike couldn't reach the server");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retrySession).toHaveBeenCalledTimes(2);
    expect(login).not.toHaveBeenCalled();
});

it("does not offer Retry when the server has no usable API_BASE_URL", () => {
    authState.error = GATEWAY_MISCONFIGURED_MESSAGE;
    render(<LoginPage />);
    expect(screen.getByRole("alert")).toHaveTextContent(GATEWAY_MISCONFIGURED_MESSAGE);
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
});

it("shows the session warning as a popup that can be dismissed", async () => {
    authState.error = "We could not check your session. Please try again.";
    render(<LoginPage />);
    expect(screen.getByRole("alert")).toHaveTextContent(
        "Couldn't check your session",
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
        "We could not check your session. Please try again.",
    );
    await userEvent.click(
        screen.getByRole("button", { name: "Dismiss warning" }),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("shows a sign-in failure in the popup ahead of the session warning", async () => {
    authState.error = "We could not check your session. Please try again.";
    login.mockRejectedValue(
        new AuthApiError(401, "invalid_credentials", "Invalid credentials"),
    );
    const user = userEvent.setup();
    render(<LoginPage />);
    await user.type(
        screen.getByRole("textbox", { name: "Email" }),
        "person@example.com",
    );
    await user.type(screen.getByLabelText("Password"), "wrong-password");
    await user.click(screen.getByRole("button", { name: "Log in" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't log in");
    expect(alert).toHaveTextContent("The email or password is incorrect.");
    expect(screen.getAllByRole("alert")).toHaveLength(1);

    // Dismissing it brings back the warning it was covering.
    await user.click(screen.getByRole("button", { name: "Dismiss warning" }));
    expect(screen.getByRole("alert")).toHaveTextContent(
        "We could not check your session",
    );
});
