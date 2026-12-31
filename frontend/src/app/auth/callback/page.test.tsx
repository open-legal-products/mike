import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import AuthCallbackPage from "./page.web";

const { exchangeAuthCode, getAuthSession, refreshSession, router, params } =
    vi.hoisted(() => ({
        exchangeAuthCode: vi.fn(),
        getAuthSession: vi.fn(),
        refreshSession: vi.fn(),
        router: { replace: vi.fn() },
        params: new URLSearchParams("code=abc123"),
    }));

vi.mock("next/navigation", () => ({
    useRouter: () => router,
    useSearchParams: () => params,
}));

vi.mock("@/app/lib/authApi", () => ({ exchangeAuthCode, getAuthSession }));

vi.mock("@/app/contexts/AuthContext", () => ({
    useAuth: () => ({ refreshSession }),
}));

vi.mock("@/app/lib/authRedirects", () => ({
    authErrorDescription: () => null,
    safeAuthNext: () => "/assistant",
}));

vi.mock("@/app/components/site-logo", () => ({
    SiteLogo: () => <div>Mike</div>,
}));

describe("AuthCallbackPage", () => {
    beforeEach(() => {
        exchangeAuthCode.mockReset();
        getAuthSession.mockReset();
        refreshSession.mockReset();
        refreshSession.mockResolvedValue(null);
        router.replace.mockReset();
    });

    it("calls a spent link spent", async () => {
        exchangeAuthCode.mockRejectedValue(
            Object.assign(new Error("Flow state expired"), {
                status: 401,
                code: "flow_state_expired",
            }),
        );

        render(<AuthCallbackPage />);

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "This confirmation link is invalid or has expired. Request a new one.",
        );
    });

    it.each([
        // No sign-in in this browser: the link was opened somewhere else.
        ["pkce_code_verifier_not_found", "Authentication could not be completed."],
        // This browser holds a later one, e.g. a second sign-up made here.
        ["bad_code_verifier", "This sign-in attempt is no longer valid. Start again."],
    ])("tells someone whose link does not match this browser's sign-in (%s) how to set a password", async (code, detail) => {
        exchangeAuthCode.mockRejectedValue(
            Object.assign(new Error(detail), { status: 400, code }),
        );

        render(<AuthCallbackPage />);

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(
            "This link was requested in a different browser, or a newer request was started in this one. " +
                "If you were signing up, your email address is confirmed: choose \u201cForgot password\u201d to set your password.",
        );
        expect(
            screen.getByRole("link", { name: "Forgot password" }),
        ).toHaveAttribute("href", "/forgot-password");
        expect(
            screen.getByRole("link", { name: "Return to login" }),
        ).toHaveAttribute("href", "/login");
    });

    it("offers Forgot password only for a link that does not match this browser", async () => {
        exchangeAuthCode.mockRejectedValue(
            Object.assign(new Error("Flow state expired"), {
                status: 401,
                code: "flow_state_expired",
            }),
        );

        render(<AuthCallbackPage />);

        await screen.findByRole("alert");
        expect(
            screen.queryByRole("link", { name: "Forgot password" }),
        ).not.toBeInTheDocument();
    });

    it("does not send the user chasing a new link when Mike is down", async () => {
        exchangeAuthCode.mockRejectedValue(
            Object.assign(new Error("boom"), { status: 503 }),
        );

        render(<AuthCallbackPage />);

        expect(await screen.findByRole("alert")).toHaveTextContent(
            "Mike is temporarily unavailable. Try again in a moment.",
        );
        expect(
            screen.getByRole("link", { name: "Contact support" }),
        ).toHaveAttribute("href", expect.stringContaining("support@mikeoss.com"));
    });
});
