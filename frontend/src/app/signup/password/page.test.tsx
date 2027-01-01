import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SignupPasswordPage from "./page.web";

const { confirmSignup, getAuthSession, updateAuthPassword, replace, refreshSession } = vi.hoisted(() => ({
    confirmSignup: vi.fn(),
    refreshSession: vi.fn(),
    getAuthSession: vi.fn(),
    updateAuthPassword: vi.fn(),
    replace: vi.fn(),
}));

vi.mock("next/navigation", () => ({
    useRouter: () => ({ replace }),
}));

vi.mock("@/app/lib/authApi", () => ({ confirmSignup, getAuthSession, updateAuthPassword }));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ refreshSession }),
}));

vi.mock("@/app/components/site-logo", () => ({
    SiteLogo: () => <div>Mike</div>,
}));

async function submitPassword(password: string, confirmation = password) {
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Password"), password);
    await user.type(screen.getByLabelText("Confirm password"), confirmation);
    await user.click(screen.getByRole("button", { name: "Set password" }));
}

describe("SignupPasswordPage", () => {
    beforeEach(() => {
        getAuthSession.mockReset().mockResolvedValue({ id: "user-1" });
        updateAuthPassword.mockReset().mockResolvedValue({ user: { id: "user-1" } });
        replace.mockReset();
        refreshSession.mockReset().mockResolvedValue(null);
    });

    it("sets the password for the confirmed session and continues to onboarding", async () => {
        render(<SignupPasswordPage />);

        await submitPassword("correct-horse-battery");

        // No sign-out: the person who confirmed stays signed in.
        expect(updateAuthPassword).toHaveBeenCalledExactlyOnceWith(
            "correct-horse-battery",
        );
        // Re-read first, or the gate still sees "no password yet".
        expect(refreshSession.mock.invocationCallOrder[0]).toBeLessThan(
            replace.mock.invocationCallOrder[0],
        );
        expect(replace).toHaveBeenCalledExactlyOnceWith("/onboarding/profile");
    });

    it("offers a new sign-up instead of the form when the link gave no session", async () => {
        getAuthSession.mockResolvedValue(null);
        render(<SignupPasswordPage />);

        expect(
            await screen.findByRole("heading", {
                name: "Confirmation link unavailable",
            }),
        ).toBeVisible();
        expect(screen.getByRole("link", { name: "Sign up again" })).toHaveAttribute(
            "href",
            "/signup",
        );
        expect(screen.queryByLabelText("Password")).toBeNull();
    });

    it("says the server is unreachable rather than blaming the link", async () => {
        getAuthSession.mockRejectedValue(new TypeError("Failed to fetch"));
        render(<SignupPasswordPage />);

        expect(
            await screen.findByText(/couldn't reach the server/),
        ).toBeVisible();
    });

    it.each([
        ["short", "short", "Password must be at least 10 characters."],
        [
            "x".repeat(73),
            "x".repeat(73),
            "Password must be at most 72 UTF-8 bytes. Accented characters and emoji can use more than one byte.",
        ],
        ["correct-horse-battery", "correct-horse-battery!", "Passwords do not match."],
    ])("refuses an unusable password before calling the API", async (password, confirmation, shown) => {
        render(<SignupPasswordPage />);

        await submitPassword(password, confirmation);

        expect(await screen.findByRole("alert")).toHaveTextContent(shown);
        expect(updateAuthPassword).not.toHaveBeenCalled();
        expect(replace).not.toHaveBeenCalled();
    });

    it("explains a password the server rejects and lets the person try again", async () => {
        updateAuthPassword.mockRejectedValueOnce(
            Object.assign(new Error("Password is too weak"), {
                status: 422,
                code: "weak_password",
            }),
        );
        render(<SignupPasswordPage />);

        await submitPassword("correct-horse-battery");

        expect(await screen.findByRole("alert")).toHaveTextContent(
            /Choose a stronger password/,
        );
        expect(replace).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Set password" })).toBeEnabled();
    });

    describe("with the link of Mike's own sign-in", () => {
        beforeEach(() => {
            confirmSignup.mockReset().mockResolvedValue({ user: { id: "user-1" } });
            window.history.replaceState(null, "", "/signup/password#token=the-token");
        });
        afterEach(() => window.history.replaceState(null, "", "/"));

        it("uses the link with the password, and not before", async () => {
            render(<SignupPasswordPage />);

            expect(await screen.findByText(/This confirms your email address/)).toBeVisible();
            // Out of the address bar, and nothing was asked of the server.
            expect(window.location.hash).toBe("");
            expect(confirmSignup).not.toHaveBeenCalled();
            await submitPassword("correct-horse-battery");

            expect(confirmSignup).toHaveBeenCalledExactlyOnceWith("the-token", "correct-horse-battery");
            expect([getAuthSession, updateAuthPassword].map((call) => call.mock.calls)).toEqual([[], []]);
            expect(refreshSession.mock.invocationCallOrder[0]).toBeLessThan(replace.mock.invocationCallOrder[0]);
            expect(replace).toHaveBeenCalledExactlyOnceWith("/onboarding/profile");
        });

        it("offers a new sign-up once the server says the link is spent", async () => {
            confirmSignup.mockRejectedValue(Object.assign(new Error("Invalid"), { status: 403, code: "otp_expired" }));
            render(<SignupPasswordPage />);
            await submitPassword("correct-horse-battery");

            expect(await screen.findByRole("heading", { name: "Confirmation link unavailable" })).toBeVisible();
            expect(screen.getByRole("link", { name: "Sign up again" })).toBeVisible();
            expect(replace).not.toHaveBeenCalled();
        });

        it("sends somebody whose account is made to log in when only their session could not be read", async () => {
            refreshSession.mockRejectedValue(new TypeError("Failed to fetch"));
            render(<SignupPasswordPage />);
            await submitPassword("correct-horse-battery");

            await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith("/login"));
            // Trying again would only find the link used.
            expect(screen.queryByRole("alert")).toBeNull();
            expect(screen.getByRole("button", { name: "Setting password..." })).toBeDisabled();
            expect(confirmSignup).toHaveBeenCalledOnce();
        });

        it("keeps the link for another try when the server could not be reached", async () => {
            confirmSignup.mockRejectedValueOnce(new TypeError("Failed to fetch"));
            render(<SignupPasswordPage />);
            await submitPassword("correct-horse-battery");
            expect(await screen.findByRole("alert")).toHaveTextContent("couldn't reach the server");

            await userEvent.setup().click(screen.getByRole("button", { name: "Set password" }));
            expect(confirmSignup.mock.calls).toEqual(Array(2).fill(["the-token", "correct-horse-battery"]));
        });
    });
});
