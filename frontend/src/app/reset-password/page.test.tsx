import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ResetPasswordPage from "./page.web";

const { confirmPasswordReset, getAuthSession, refreshSession, updateAuthPassword, searchParams } = vi.hoisted(() => ({
    confirmPasswordReset: vi.fn(),
    refreshSession: vi.fn(),
    getAuthSession: vi.fn(),
    updateAuthPassword: vi.fn(),
    searchParams: new URLSearchParams(),
}));

vi.mock("next/navigation", () => ({
    useSearchParams: () => searchParams,
}));

vi.mock("@/app/lib/authApi", () => ({ confirmPasswordReset, getAuthSession, updateAuthPassword }));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ refreshSession }),
}));

vi.mock("@/app/components/site-logo", () => ({
    SiteLogo: () => <div>Mike</div>,
}));

// The real popup lists factors and verifies a code against the auth API;
// here it is the hand-off point: open, then "verified".
vi.mock("@/app/components/popups/MfaVerificationPopup", () => ({
    MfaVerificationPopup: ({
        open,
        onVerified,
    }: {
        open: boolean;
        onVerified: () => void;
    }) =>
        open ? (
            <button type="button" onClick={onVerified}>
                Verify code
            </button>
        ) : null,
}));

async function submitPassword(password: string) {
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("New password"), password);
    await user.type(screen.getByLabelText("Confirm new password"), password);
    await user.click(screen.getByRole("button", { name: "Update password" }));
    return user;
}

describe("ResetPasswordPage", () => {
    beforeEach(() => {
        getAuthSession.mockReset();
        updateAuthPassword.mockReset();
        getAuthSession.mockResolvedValue({ id: "user-1" });
    });

    it("says what is wrong with a password the server rejects", async () => {
        updateAuthPassword.mockRejectedValue(
            Object.assign(new Error("Password is too weak"), {
                status: 422,
                code: "weak_password",
            }),
        );
        render(<ResetPasswordPage />);

        await submitPassword("correct-horse-battery");

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Choose a stronger password: at least 10 characters, mixing letters, numbers, and symbols.",
        );
    });

    it.each([
        [401, "insufficient_aal"],
        [403, "mfa_verification_required"],
    ])(
        "verifies and retries a password reset after %s %s",
        async (status, code) => {
            updateAuthPassword
                .mockRejectedValueOnce(
                    Object.assign(new Error("MFA verification required"), {
                        status,
                        code,
                    }),
                )
                .mockResolvedValueOnce({ user: { id: "user-1" } });
            render(<ResetPasswordPage />);

            const user = await submitPassword("correct-horse-battery");
            expect(screen.queryByRole("alert")).not.toBeInTheDocument();
            await user.click(await screen.findByRole("button", { name: "Verify code" }));

            expect(await screen.findByText("Password updated")).toBeInTheDocument();
            expect(updateAuthPassword).toHaveBeenCalledTimes(2);
        },
    );

    it("says so when the other devices could not be signed out", async () => {
        updateAuthPassword.mockResolvedValue({
            user: { id: "user-1" },
            sessionsRevoked: false,
        });
        render(<ResetPasswordPage />);

        await submitPassword("correct-horse-battery");

        expect(await screen.findByText("Password updated")).toBeInTheDocument();
        expect(screen.getByRole("status")).toHaveTextContent(
            "We could not sign out your other devices, so they may still be signed in.",
        );
        expect(updateAuthPassword).toHaveBeenCalledWith(
            "correct-horse-battery",
            true,
        );
    });

    it("says nothing more when the other devices were signed out", async () => {
        updateAuthPassword.mockResolvedValue({
            user: { id: "user-1" },
            sessionsRevoked: true,
        });
        render(<ResetPasswordPage />);

        await submitPassword("correct-horse-battery");

        expect(await screen.findByText("Password updated")).toBeInTheDocument();
        expect(screen.queryByRole("status")).not.toBeInTheDocument();
    });

    it("retries with the password that was confirmed, not a later edit", async () => {
        let rejectFirst!: (reason: unknown) => void;
        updateAuthPassword
            .mockReturnValueOnce(
                new Promise((_resolve, reject) => {
                    rejectFirst = reject;
                }),
            )
            .mockResolvedValueOnce({ user: { id: "user-1" } });
        render(<ResetPasswordPage />);

        const user = await submitPassword("correct-horse-battery");
        // Typed while the first request is out: never confirmed.
        await user.type(screen.getByLabelText("New password"), "-edited");
        rejectFirst(
            Object.assign(new Error("MFA verification required"), {
                status: 401,
                code: "insufficient_aal",
            }),
        );
        await user.click(await screen.findByRole("button", { name: "Verify code" }));

        expect(await screen.findByText("Password updated")).toBeInTheDocument();
        expect(updateAuthPassword).toHaveBeenCalledTimes(2);
        expect(updateAuthPassword).toHaveBeenLastCalledWith(
            "correct-horse-battery",
            true,
        );
    });

    it("refuses a password past bcrypt's limit before calling the API", async () => {
        render(<ResetPasswordPage />);

        await submitPassword("x".repeat(73));

        expect(updateAuthPassword).not.toHaveBeenCalled();
        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Password must be at most 72 UTF-8 bytes. Accented characters and emoji can use more than one byte.",
        );
    });

    it("blames the connection, not the link, when the request never lands", async () => {
        getAuthSession.mockRejectedValue(new TypeError("Failed to fetch"));
        render(<ResetPasswordPage />);

        expect(
            await screen.findByText(
                "Mike couldn't reach the server. Check your connection and try again.",
            ),
        ).toBeInTheDocument();
    });

    it("still calls a spent link spent", async () => {
        getAuthSession.mockRejectedValue(
            Object.assign(new Error("Session not found"), { status: 401 }),
        );
        render(<ResetPasswordPage />);

        expect(
            await screen.findByText(
                "This password-reset link is invalid or has expired.",
            ),
        ).toBeInTheDocument();
    });

    describe("with the link of Mike's own sign-in", () => {
        beforeEach(() => {
            confirmPasswordReset.mockReset().mockResolvedValue(undefined);
            refreshSession.mockReset().mockResolvedValue(null);
            window.history.replaceState(null, "", "/reset-password#token=the-token");
        });
        afterEach(() => window.history.replaceState(null, "", "/"));

        it("uses the link with the new password, and logs this browser out", async () => {
            render(<ResetPasswordPage />);
            await screen.findByLabelText("New password");
            expect(window.location.hash).toBe("");
            expect(confirmPasswordReset).not.toHaveBeenCalled();
            await submitPassword("correct-horse-battery");

            expect(await screen.findByText("Password updated")).toBeVisible();
            expect(confirmPasswordReset).toHaveBeenCalledExactlyOnceWith("the-token", "correct-horse-battery");
            expect([getAuthSession, updateAuthPassword].map((call) => call.mock.calls)).toEqual([[], []]);
            expect(refreshSession).toHaveBeenCalledOnce();
        });

        it("asks for another link once the server says this one is spent", async () => {
            confirmPasswordReset.mockRejectedValue(Object.assign(new Error("Invalid"), { status: 403, code: "otp_expired" }));
            render(<ResetPasswordPage />);
            await submitPassword("correct-horse-battery");

            expect(await screen.findByRole("heading", { name: "Reset link unavailable" })).toBeVisible();
            expect(screen.getByRole("link", { name: "Request another link" })).toHaveAttribute("href", "/forgot-password");
        });
    });
});
