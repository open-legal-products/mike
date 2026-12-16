import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import SignupPasswordPage from "./page";

const { getAuthSession, updateAuthPassword, replace, refreshSession } = vi.hoisted(() => ({
    refreshSession: vi.fn(),
    getAuthSession: vi.fn(),
    updateAuthPassword: vi.fn(),
    replace: vi.fn(),
}));

vi.mock("next/navigation", () => ({
    useRouter: () => ({ replace }),
}));

vi.mock("@/app/lib/authApi", () => ({ getAuthSession, updateAuthPassword }));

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
});
