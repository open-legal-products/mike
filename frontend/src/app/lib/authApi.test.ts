import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeError } from "@mike/client";
import { isReported } from "@/app/lib/errorReporting";
import {
    AuthApiError,
    challengeAndVerifyMfa,
    challengeMfa,
    clearLegacyBrowserAuthStorage,
    confirmEmailChange,
    confirmPasswordReset,
    confirmSignup,
    enrollMfa,
    exchangeAuthCode,
    getAuthSession,
    getMfaAssurance,
    getSignInOptions,
    listMfaFactors,
    login,
    logout,
    requestPasswordReset,
    setupFirstAccount,
    signup,
    startGoogleOAuth,
    startSso,
    unenrollMfa,
    updateAuthEmail,
    updateAuthPassword,
    verifyMfa,
} from "./authApi";

const reporting = vi.hoisted(() => ({
    reportApiFailure: vi.fn(),
    reportNetworkFailure: vi.fn(),
}));
vi.mock("@/app/lib/errorReporting", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/errorReporting")>()),
    ...reporting,
}));

const fetchMock = vi.fn();
const user = {
    id: "user-1",
    email: "lawyer@example.test",
    pendingEmail: null,
    createdWithGoogle: false,
};

describe("cookie auth client", () => {
    beforeEach(() => {
        fetchMock.mockReset();
        vi.stubGlobal("fetch", fetchMock);
        window.localStorage.clear();
        window.sessionStorage.clear();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    describe("reporting", () => {
        it("reports a 5xx like the API client, with the route, code and request id", async () => {
            fetchMock.mockResolvedValue(
                new Response(
                    JSON.stringify({ code: "internal_error", request_id: "req-1" }),
                    { status: 500, headers: { "Content-Type": "application/json" } },
                ),
            );

            const error = await login(user.email, "nope").catch((e) => e);

            expect(reporting.reportApiFailure).toHaveBeenCalledWith({
                operation: "auth.signin",
                path: "/api/auth/login",
                method: "POST",
                status: 500,
                code: "internal_error",
                requestId: "req-1",
                error,
                reportingOwner: undefined,
            });
        });

        // MIK-125: the backend answers an unreachable GoTrue with 503
        // upstream_unavailable and has already filed the one event for it.
        it("does not report a 503 the backend already reported, and shows its fixed sentence", async () => {
            fetchMock.mockResolvedValue(
                new Response(
                    JSON.stringify({
                        code: "upstream_unavailable",
                        reporting_owner: "backend",
                        detail: "server text",
                        request_id: "req-2",
                    }),
                    { status: 503, headers: { "Content-Type": "application/json" } },
                ),
            );

            const error = await getAuthSession().catch((e) => e);

            expect(error).toMatchObject({
                status: 503,
                code: "upstream_unavailable",
                requestId: "req-2",
                message: "The server is temporarily unreachable. Please try again shortly.",
            });
            // reportApiFailure deduplicates only the explicit protocol owner.
            expect(reporting.reportApiFailure).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ status: 503, code: "upstream_unavailable", reportingOwner: "backend", error }),
            );
        });

        it("does not report a 4xx: it is the auth server's answer", async () => {
            fetchMock.mockResolvedValue(
                new Response(JSON.stringify({ code: "invalid_credentials" }), {
                    status: 400,
                    headers: { "Content-Type": "application/json" },
                }),
            );

            await login(user.email, "nope").catch(() => undefined);

            expect(reporting.reportApiFailure).not.toHaveBeenCalled();
            expect(reporting.reportNetworkFailure).not.toHaveBeenCalled();
        });

        it("reports a request that never got a response as a network failure", async () => {
            const failure = new TypeError("Failed to fetch");
            fetchMock.mockRejectedValue(failure);

            await expect(getMfaAssurance()).rejects.toBe(failure);

            expect(reporting.reportNetworkFailure).toHaveBeenCalledWith(failure, {
                method: "GET",
                url: "/api/auth/mfa/assurance",
            });
        });

        it("only marks a retry that never got a response, so the retry loop files nothing", async () => {
            // AuthContext retries a session check with `report: false`: the
            // first failure of the streak was already reported, and each
            // retry must neither file a new event nor leave the error
            // unmarked for a later notifyError to pick up.
            const failure = new TypeError("Failed to fetch");
            fetchMock.mockRejectedValue(failure);

            await expect(getAuthSession({ report: false })).rejects.toBe(failure);

            expect(reporting.reportNetworkFailure).not.toHaveBeenCalled();
            expect(isReported(failure)).toBe(true);
        });

        it("reports an AbortError without an aborted caller signal", async () => {
            const abort = new DOMException("The operation was aborted.", "AbortError");
            fetchMock.mockRejectedValue(abort);

            await expect(getMfaAssurance()).rejects.toBe(abort);

            expect(reporting.reportNetworkFailure).toHaveBeenCalledWith(abort, { method: "GET", url: "/api/auth/mfa/assurance" });
        });
    });

    it("carries the request id off an auth failure, body first", async () => {
        fetchMock.mockResolvedValue(
            new Response(
                JSON.stringify({
                    code: "invalid_credentials",
                    detail: "The email or password is incorrect.",
                    request_id: "req-body",
                }),
                {
                    status: 400,
                    headers: {
                        "Content-Type": "application/json",
                        "x-request-id": "req-header",
                    },
                },
            ),
        );

        const error = await login(user.email, "nope").catch((e) => e);
        expect(error).toBeInstanceOf(AuthApiError);
        expect((error as AuthApiError).requestId).toBe("req-body");
        // Without this, support has nothing to search the logs for: the
        // auth screens are the one place the API client is not used.
        expect(describeError(error).requestId).toBe("req-body");
    });

    it("falls back to the x-request-id header", async () => {
        fetchMock.mockResolvedValue(
            new Response("gateway exploded", {
                status: 500,
                headers: { "x-request-id": "req-header" },
            }),
        );

        const error = await login(user.email, "nope").catch((e) => e);
        expect((error as AuthApiError).requestId).toBe("req-header");
        expect(describeError(error).requestId).toBe("req-header");
    });

    it("logs in through the same-origin gateway without an Authorization header", async () => {
        fetchMock.mockResolvedValue(
            new Response(JSON.stringify({ user }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            }),
        );

        await expect(login(user.email, "correct horse")).resolves.toEqual({
            user,
        });
        expect(fetchMock).toHaveBeenCalledWith(
            "/api/auth/login",
            expect.objectContaining({
                method: "POST",
                credentials: "include",
                cache: "no-store",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    email: user.email,
                    password: "correct horse",
                }),
            }),
        );
        expect(
            (fetchMock.mock.calls[0][1] as RequestInit).headers,
        ).not.toHaveProperty("Authorization");
    });

    it("reads the sign-in options with a bounded request", async () => {
        const options = { google: false, sso: false, setupRequired: true, signup: false };
        fetchMock.mockResolvedValue(
            new Response(JSON.stringify(options), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            }),
        );

        await expect(getSignInOptions()).resolves.toEqual(options);
        expect(fetchMock).toHaveBeenCalledWith(
            "/api/auth/options",
            expect.objectContaining({ signal: expect.any(AbortSignal) }),
        );
    });

    it("creates the first account through first-run setup", async () => {
        fetchMock.mockResolvedValue(
            new Response(JSON.stringify({ user }), {
                status: 201,
                headers: { "Content-Type": "application/json" },
            }),
        );

        await expect(setupFirstAccount(user.email, "correct horse")).resolves.toEqual({ user });
        expect(fetchMock).toHaveBeenCalledWith(
            "/api/auth/setup",
            expect.objectContaining({
                method: "POST",
                body: JSON.stringify({ email: user.email, password: "correct horse" }),
            }),
        );
    });

    it.each([
        ["a sign-up", () => confirmSignup("a-token", "correct horse"), "/signup/confirm", { token: "a-token", password: "correct horse" }, { user }],
        ["a password reset", () => confirmPasswordReset("a-token", "correct horse"), "/password-reset/confirm", { token: "a-token", password: "correct horse" }, undefined],
        ["an address change", () => confirmEmailChange("a-token"), "/email/confirm", { token: "a-token" }, { user }],
    ])("uses the mailed link of %s", async (_name, confirm, path, sent, answer) => {
        fetchMock.mockResolvedValue(
            answer
                ? new Response(JSON.stringify(answer), { headers: { "Content-Type": "application/json" } })
                : new Response(null, { status: 204 }),
        );

        await expect(confirm()).resolves.toEqual(answer);
        expect(fetchMock).toHaveBeenCalledWith(
            `/api/auth${path}`,
            expect.objectContaining({ method: "POST", body: JSON.stringify(sent) }),
        );
    });

    it("maps an expired cookie session to a signed-out state", async () => {
        fetchMock.mockResolvedValue(
            new Response(JSON.stringify({ detail: "expired" }), {
                status: 401,
                headers: { "Content-Type": "application/json" },
            }),
        );

        await expect(getAuthSession()).resolves.toBeNull();
    });

    it("returns the current cookie-authenticated user", async () => {
        fetchMock.mockResolvedValue(
            new Response(JSON.stringify({ user }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            }),
        );

        await expect(getAuthSession()).resolves.toEqual(user);
    });

    it("does not hide non-401 session errors", async () => {
        fetchMock.mockResolvedValue(
            new Response(JSON.stringify({ detail: "Unavailable" }), {
                status: 503,
                headers: { "Content-Type": "application/json" },
            }),
        );

        await expect(getAuthSession()).rejects.toMatchObject({
            status: 503,
            message: "Authentication could not be completed.",
        });
    });

    it("preserves structured server auth failures", async () => {
        fetchMock.mockResolvedValue(
            new Response(
                JSON.stringify({
                    code: "invalid_credentials",
                    detail: "Invalid login credentials",
                }),
                {
                    status: 400,
                    headers: { "Content-Type": "application/json" },
                },
            ),
        );

        const error = await login(user.email, "wrong").catch(
            (caught) => caught,
        );
        expect(error).toBeInstanceOf(AuthApiError);
        expect(error).toMatchObject({
            status: 400,
            code: "invalid_credentials",
            message: "Invalid login credentials",
        });
    });

    it("handles a bodyless logout response", async () => {
        fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

        await expect(logout()).resolves.toBeUndefined();
    });

    it.each([
        [
            "SSO with company email",
            () => startSso("/onboarding", "lawyer@example.com"),
            "/api/auth/oauth",
            "POST",
            {
                provider: "sso",
                next: "/onboarding",
                email: "lawyer@example.com",
            },
        ],
        [
            "signup",
            () => signup("new@example.test"),
            "/api/auth/signup",
            "POST",
            { email: "new@example.test" },
        ],
        [
            "Google OAuth",
            () => startGoogleOAuth("/onboarding"),
            "/api/auth/oauth",
            "POST",
            { provider: "google", next: "/onboarding" },
        ],
        [
            "code exchange",
            () => exchangeAuthCode("oauth-code"),
            "/api/auth/exchange",
            "POST",
            { code: "oauth-code" },
        ],
        [
            "email update",
            () => updateAuthEmail("next@example.test", "/settings"),
            "/api/auth/email",
            "PATCH",
            { email: "next@example.test", next: "/settings" },
        ],
        [
            "password update",
            () => updateAuthPassword("new-password", true),
            "/api/auth/password",
            "PATCH",
            { password: "new-password", signOut: true },
        ],
        [
            "factor enrollment",
            () => enrollMfa("Work phone"),
            "/api/auth/mfa/enroll",
            "POST",
            { friendlyName: "Work phone" },
        ],
        [
            "factor challenge",
            () => challengeMfa("factor-1"),
            "/api/auth/mfa/challenge",
            "POST",
            { factorId: "factor-1" },
        ],
        [
            "factor verification",
            () => verifyMfa("factor-1", "challenge-1", "123456"),
            "/api/auth/mfa/verify",
            "POST",
            {
                factorId: "factor-1",
                challengeId: "challenge-1",
                code: "123456",
            },
        ],
        [
            "combined factor verification",
            () => challengeAndVerifyMfa("factor-1", "123456"),
            "/api/auth/mfa/challenge-and-verify",
            "POST",
            { factorId: "factor-1", code: "123456" },
        ],
        [
            "factor removal",
            () => unenrollMfa("factor/with slash"),
            "/api/auth/mfa/factors/factor%2Fwith%20slash",
            "DELETE",
            undefined,
        ],
        [
            "factor listing",
            () => listMfaFactors(),
            "/api/auth/mfa/factors",
            undefined,
            undefined,
        ],
        [
            "assurance lookup",
            () => getMfaAssurance(),
            "/api/auth/mfa/assurance",
            undefined,
            undefined,
        ],
    ] as const)(
        "sends the %s request through the auth gateway",
        async (_name, invoke, path, method, body) => {
            fetchMock.mockResolvedValue(
                new Response(JSON.stringify({ user }), {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                }),
            );

            await invoke();

            expect(fetchMock).toHaveBeenCalledWith(
                path,
                expect.objectContaining({
                    ...(method ? { method } : {}),
                    ...(body ? { body: JSON.stringify(body) } : {}),
                    credentials: "include",
                    cache: "no-store",
                }),
            );
        },
    );

    it("requests password reset and global logout without reading a response body", async () => {
        fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

        await requestPasswordReset("lawyer@example.test");
        await logout("global");

        expect(fetchMock).toHaveBeenNthCalledWith(
            1,
            "/api/auth/password-reset",
            expect.objectContaining({
                method: "POST",
                body: JSON.stringify({ email: "lawyer@example.test" }),
            }),
        );
        expect(fetchMock).toHaveBeenNthCalledWith(
            2,
            "/api/auth/logout",
            expect.objectContaining({
                method: "POST",
                body: JSON.stringify({ scope: "global" }),
            }),
        );
    });

    it("uses a safe fallback for malformed auth error responses", async () => {
        fetchMock.mockResolvedValue(new Response("not-json", { status: 500 }));

        await expect(login(user.email, "wrong")).rejects.toMatchObject({
            status: 500,
            code: null,
            message: "Authentication could not be completed.",
        });
    });

    it("removes legacy Supabase sessions without touching unrelated settings", () => {
        window.localStorage.setItem("sb-project-auth-token", "access-token");
        window.sessionStorage.setItem("supabase.auth.session", "refresh-token");
        window.localStorage.setItem("sidebarOpen", "true");

        clearLegacyBrowserAuthStorage();

        expect(window.localStorage.getItem("sb-project-auth-token")).toBeNull();
        expect(
            window.sessionStorage.getItem("supabase.auth.session"),
        ).toBeNull();
        expect(window.localStorage.getItem("sidebarOpen")).toBe("true");
    });

    it("is a no-op during server rendering", () => {
        vi.stubGlobal("window", undefined);
        expect(() => clearLegacyBrowserAuthStorage()).not.toThrow();
    });
});

it("does not expose an unowned auth server's internal 5xx detail", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: "PRIVATE_DATABASE_FAILURE" }), { status: 500 })));
    try {
        await expect(login("test@example.test", "test")).rejects.toMatchObject({ message: "Authentication could not be completed.", reportingOwner: undefined });
    } finally { vi.unstubAllGlobals(); }
});
