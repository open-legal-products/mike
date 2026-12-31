import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ConfirmEmailPage from "./page.web";

const mocks = vi.hoisted(() => ({
    confirmEmailChange: vi.fn(),
    refreshSession: vi.fn(),
    auth: {
        user: null as { email: string; pendingEmail: string | null } | null,
        authLoading: false,
    },
}));

vi.mock("@/app/lib/authApi", () => ({
    confirmEmailChange: mocks.confirmEmailChange,
}));
vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ ...mocks.auth, refreshSession: mocks.refreshSession }),
}));
vi.mock("@/app/components/site-logo", () => ({
    SiteLogo: () => <div>Mike</div>,
}));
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

const rejected = (status: number, code: string) =>
    Object.assign(new Error("Refused"), { status, code });
const press = async () =>
    userEvent
        .setup()
        .click(
            await screen.findByRole("button", {
                name: "Confirm email address",
            }),
        );

describe("ConfirmEmailPage", () => {
    beforeEach(() => {
        mocks.confirmEmailChange
            .mockReset()
            .mockResolvedValue({ user: { email: "new@example.com" } });
        mocks.refreshSession.mockReset().mockResolvedValue(null);
        mocks.auth = {
            user: { email: "old@example.com", pendingEmail: "new@example.com" },
            authLoading: false,
        };
        window.history.replaceState(null, "", "/auth/confirm-email#token=the-token");
    });
    afterEach(() => window.history.replaceState(null, "", "/"));

    it("changes nothing until the person says so, and says which account", async () => {
        render(<ConfirmEmailPage />);
        expect(
            await screen.findByText(
                "Your account old@example.com will use new@example.com instead.",
            ),
        ).toBeVisible();
        expect(window.location.hash).toBe("");
        expect(mocks.confirmEmailChange).not.toHaveBeenCalled();

        await press();
        expect(
            await screen.findByRole("heading", {
                name: "Email address changed",
            }),
        ).toBeVisible();
        expect(mocks.confirmEmailChange).toHaveBeenCalledExactlyOnceWith("the-token");
        expect(mocks.refreshSession).toHaveBeenCalledOnce();
    });

    it("asks a visitor who is logged out to log in first", async () => {
        mocks.auth = { user: null, authLoading: false };
        render(<ConfirmEmailPage />);
        expect(
            await screen.findByRole("heading", { name: "Log in to continue" }),
        ).toBeVisible();
        expect(screen.getByRole("link", { name: "Log in" })).toHaveAttribute(
            "href",
            "/login",
        );
    });

    it("offers nothing to an account that asked for no change", async () => {
        mocks.auth = {
            user: { email: "somebody@example.com", pendingEmail: null },
            authLoading: false,
        };
        render(<ConfirmEmailPage />);
        expect(await screen.findByRole("alert")).toHaveTextContent(
            "This link is invalid, has expired, or belongs to a change that was replaced or cancelled.",
        );
        expect(
            screen.getByText(/You are logged in as somebody@example.com/),
        ).toBeVisible();
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("sends someone who reloaded the page back to the message", async () => {
        // As after a reload: no token in the address bar, nor kept for this page.
        window.history.replaceState(null, "", "/reloaded");
        render(<ConfirmEmailPage />);
        expect(
            await screen.findByText(/open the link in the message we sent to new@example.com/),
        ).toBeVisible();
    });

    it("says so when the link is spent, or the address was taken meanwhile", async () => {
        mocks.confirmEmailChange.mockRejectedValueOnce(rejected(422, "email_exists"));
        render(<ConfirmEmailPage />);
        await press();
        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Another account uses this email address now, so yours was not changed.",
        );
        mocks.confirmEmailChange.mockRejectedValueOnce(rejected(403, "otp_expired"));
        await press();
        expect(
            await screen.findByRole("heading", { name: "Unable to confirm" }),
        ).toBeVisible();
    });

    it("asks for the authenticator's code when the account has one", async () => {
        mocks.confirmEmailChange.mockRejectedValueOnce(rejected(403, "insufficient_aal"));
        render(<ConfirmEmailPage />);
        await press();
        await userEvent
            .setup()
            .click(await screen.findByRole("button", { name: "Verify code" }));
        expect(
            await screen.findByRole("heading", {
                name: "Email address changed",
            }),
        ).toBeVisible();
        expect(mocks.confirmEmailChange).toHaveBeenCalledTimes(2);
    });
});
