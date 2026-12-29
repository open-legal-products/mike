"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
    AuthApiError,
    login,
    signup,
    updateAuthPassword,
} from "@/app/lib/authApi";
import { completeUserOnboarding, getUserProfile } from "@/app/lib/mikeApi";
import {
    InputUI,
    PillButtonUI,
    authGlassCardUIClassName,
    authInputUIClassName,
    AuthDividerUI,
    dismissToastsWithKey,
    noticeActionClassName,
} from "@mike/ui";
import { GATEWAY_MISCONFIGURED_MESSAGE } from "@mike/client";
import Link from "next/link";
import { SiteLogo } from "@/app/components/site-logo";
import { SESSION_TOAST_KEY, useAuth } from "@/app/contexts/AuthContext";
import { cn } from "@/app/lib/utils";
import { SsoAuthButton } from "@/app/components/auth/SsoAuthButton";
import { GoogleAuthButton } from "@/app/components/auth/GoogleAuthButton";
import { useSignInOptions } from "@/app/hooks/useSignInOptions";
import { FieldLabel } from "@/app/components/ui/form-field";
import { WarningPopup } from "@/app/components/popups/WarningPopup";
import {
    reportFault,
    supportMailtoFor,
    type UserFacingError,
} from "@/app/lib/userFacingError";
import {
    AUTH_ERROR_MESSAGES,
    TOO_MANY_ATTEMPTS_MESSAGE,
    authMessages,
} from "@/app/lib/authMessages";

/**
 * Every wrong email, wrong password and unknown account reads the same, so
 * the sentence cannot tell anyone which addresses have accounts. Its second
 * half is for people who never finished signing up: an address that was
 * never confirmed, or confirmed without choosing a password, has no password
 * to log in with, and "Forgot password?" sets one in both cases.
 */
const WRONG_CREDENTIALS_MESSAGE =
    `${AUTH_ERROR_MESSAGES.invalid_credentials} If you never finished ` +
    "signing up, choose \u201cForgot password?\u201d to set your password.";

/**
 * The shared auth table (`@/app/lib/authMessages`) with this screen's
 * deltas. Anything not listed falls through to `describeError`, which
 * classifies by status (429, 5xx) or by the failure itself (offline,
 * connection dropped), so no login failure can collapse into "please try
 * again" without saying what happened.
 */
const LOGIN_ERRORS = {
    invalid_credentials: WRONG_CREDENTIALS_MESSAGE,
    // Same text as invalid_credentials: saying "no such account" would let
    // anyone test which addresses are registered.
    user_not_found: WRONG_CREDENTIALS_MESSAGE,
    // Here the account exists; it is this sign-in route that is closed.
    signup_disabled: "This account can't be used to log in.",
    validation_failed: "Enter your email address and password.",
    invalid_request: "Enter your email address and password.",
    request_timeout: "The login request timed out. Try again.",
};
const LOGIN_ERROR_MESSAGES = authMessages(LOGIN_ERRORS);
/** Where no reset link can be sent, the help is a person (see the footer). */
const LOGIN_ERROR_MESSAGES_WITHOUT_EMAIL = authMessages({
    ...LOGIN_ERRORS,
    invalid_credentials: AUTH_ERROR_MESSAGES.invalid_credentials,
    user_not_found: AUTH_ERROR_MESSAGES.invalid_credentials,
});

/** The title `notifyError` gives the same warning away from this page. */
const SESSION_WARNING_TITLE = "Couldn't check your session";

/** Classify a login failure into text a person can act on. */
function describeLoginError(error: unknown, emailLinks: boolean): UserFacingError {
    const described = reportFault(error, {
        action: "log in",
        codeMessages: emailLinks
            ? LOGIN_ERROR_MESSAGES
            : LOGIN_ERROR_MESSAGES_WITHOUT_EMAIL,
        fallback: "Unable to log in right now. Try again.",
        operation: "auth.signin",
    });
    // A 429 without a GoTrue code still means "you tried too often".
    return described.kind === "rate_limited"
        ? { ...described, message: TOO_MANY_ATTEMPTS_MESSAGE }
        : described;
}

// The Mac desktop shell's preload bridge. Only its local ("everything on
// this Mac") mode answers guestCredentials with a value — in a browser the
// bridge doesn't exist, and against a hosted server it returns null — so
// gating the guest button on the answer keeps this page byte-identical in
// behavior everywhere else.
type GuestCredentials = { email: string; password: string };
declare global {
    interface Window {
        mikeDesktop?: {
            guestCredentials?: () => Promise<GuestCredentials | null>;
        };
    }
}

export default function LoginPage() {
    const router = useRouter();
    const {
        isAuthenticated,
        authLoading,
        authError,
        refreshSession,
        retrySession,
    } = useAuth();
    const [email, setEmail] = useState("");
    const [password, setPassword] = useState("");
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<UserFacingError | null>(null);
    const [retryingSession, setRetryingSession] = useState(false);
    // The session warning is not about the form: a failed Retry is reported
    // in its place rather than as a sign-in error.
    const [sessionError, setSessionError] = useState<UserFacingError | null>(null);
    const [sessionWarningDismissed, setSessionWarningDismissed] = useState(false);
    const [shownAuthError, setShownAuthError] = useState(authError);
    if (shownAuthError !== authError) {
        // A new failure is a new warning, even after the last was dismissed.
        setShownAuthError(authError);
        setSessionError(null);
        setSessionWarningDismissed(false);
    }
    const [loginMode, setLoginMode] = useState<"account" | "guest" | null>(null);
    const [guest, setGuest] = useState<GuestCredentials | null>(null);
    const { options: signInOptions, providersKnown } = useSignInOptions();

    useEffect(() => {
        if (!authLoading && isAuthenticated) {
            router.replace("/onboarding/profile");
        }
    }, [authLoading, isAuthenticated, router]);

    // A failed session check on an app page raises a toast and then sends
    // the visitor here, where this page shows the same failure itself.
    useEffect(() => {
        if (authError) dismissToastsWithKey(SESSION_TOAST_KEY);
    }, [authError]);

    // A new deployment has no accounts yet: its first visitor creates one.
    useEffect(() => {
        if (signInOptions.setupRequired) router.replace("/setup");
    }, [router, signInOptions.setupRequired]);

    // Offer only the providers this deployment has configured, and none
    // until it has said which, so a button never appears and then vanishes.
    // The server's hint (login/layout.tsx) normally says so before the first
    // paint, which keeps the card from growing once the browser has asked.
    const showGoogle = providersKnown && signInOptions.google;
    const showSso = providersKnown && signInOptions.sso;
    const emailLinks = signInOptions.emailLinks !== false;

    useEffect(() => {
        let cancelled = false;
        window.mikeDesktop
            ?.guestCredentials?.()
            .then((creds) => {
                if (!cancelled && creds?.email && creds?.password) {
                    setGuest(creds);
                }
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, []);

    const submitLogin = async () => {
        setLoginMode("account");
        setLoading(true);
        setError(null);
        try {
            await login(email, password);
            await refreshSession();
            router.push("/onboarding/profile");
        } catch (caught: unknown) {
            setError(describeLoginError(caught, emailLinks));
        } finally {
            setLoading(false);
        }
    };

    const handleLogin = async (e: React.FormEvent) => {
        e.preventDefault();
        await submitLogin();
    };

    const handleRetrySession = async () => {
        setRetryingSession(true);
        setSessionError(null);
        try {
            await retrySession();
        } catch (caught: unknown) {
            // The Retry button failing silently is what made the original
            // session error look permanent; say so instead.
            setSessionError(
                reportFault(caught, {
                    action: "restore your session",
                    fallback: "Unable to restore your session. Try again.",
                    operation: "auth.session",
                }),
            );
            setSessionWarningDismissed(false);
        } finally {
            setRetryingSession(false);
        }
    };

    const handleGuestLogin = async () => {
        if (!guest) return;
        setLoginMode("guest");
        setLoading(true);
        setError(null);

        try {
            try {
                await login(guest.email, guest.password);
            } catch (loginError) {
                if (
                    !(loginError instanceof AuthApiError) ||
                    loginError.code !== "invalid_credentials"
                ) {
                    throw loginError;
                }
                // First use: the guest account doesn't exist yet. Local mode
                // autoconfirms signups, so /signup returns a session directly
                // and requiresEmailConfirmation is false; if a deployment ever
                // did require confirmation there is no inbox to confirm from,
                // so surface that as an error rather than a dead end.
                const result = await signup(guest.email);
                if (result.requiresEmailConfirmation) {
                    throw new Error(
                        "Guest sign-in needs an auto-confirming local stack.",
                    );
                }
                // Sign-up takes no password; the session it just returned
                // sets the guest's, so the next click can log in with it.
                await updateAuthPassword(guest.password);
            }
            // A local workspace needs no cloud account or practice questionnaire.
            // These optional details remain editable in Settings.
            const profile = await getUserProfile();
            if (!profile.onboardingComplete) await completeUserOnboarding();
            // Session lives in the httpOnly cookie the auth routes set, so the
            // context has to re-read it before any gated route will let us in.
            await refreshSession();
            router.push("/assistant");
        } catch (error: unknown) {
            setError(
                reportFault(error, {
                    action: "open your local workspace",
                    codeMessages: LOGIN_ERROR_MESSAGES,
                    fallback: "Unable to continue as guest right now. Please try again.",
                    operation: "auth.signin",
                }),
            );
        } finally {
            setLoading(false);
        }
    };

    // One warning at a time: the form's own failure first, then the session's.
    const sessionWarningOpen =
        !error && !!authError && !sessionWarningDismissed;
    const shownError = error ?? (sessionWarningOpen ? sessionError : null);
    const retryAction = error
        ? error.retryable && loginMode
            ? {
                  label: "Retry",
                  onClick: () =>
                      void (loginMode === "guest"
                          ? handleGuestLogin()
                          : submitLogin()),
                  disabled: loading,
              }
            : undefined
        : sessionWarningOpen && authError !== GATEWAY_MISCONFIGURED_MESSAGE
          ? {
                label: retryingSession ? "Retrying..." : "Retry",
                onClick: () => void handleRetrySession(),
                disabled: retryingSession,
            }
          : undefined;

    return (
        <div className="relative flex min-h-dvh items-center justify-center bg-gray-50/80 px-6 py-10">
            <div className="absolute top-4 md:top-8 left-1/2 -translate-x-1/2">
                <SiteLogo size="lg" asLink />
            </div>
            <div className="w-full max-w-md">
                {/* Login Form */}
                <div className={cn(authGlassCardUIClassName, "mb-4")}>
                    <h2 className="mb-6 text-left text-2xl font-medium font-serif text-gray-950">
                        {guest ? "Your workspace on this Mac" : "Log In"}
                    </h2>
                    {guest && (
                        <div className="mb-6 space-y-3">
                            <p className="text-sm text-muted-foreground">
                                Start without an account. Your work is saved on
                                this Mac. You can add your practice details
                                later in Settings.
                            </p>
                            <PillButtonUI
                                type="button"
                                tone="black"
                                size="normal"
                                className="w-full"
                                onClick={handleGuestLogin}
                                disabled={loading}
                            >
                                {loading
                                    ? "Opening workspace…"
                                    : "Continue on this Mac"}
                            </PillButtonUI>
                        </div>
                    )}
                    <details open={!guest}>
                        <summary
                            hidden={!guest}
                            className="mb-4 cursor-pointer text-sm text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
                        >
                            Use a separate local account
                        </summary>
                        <form onSubmit={handleLogin} className="space-y-4">
                            <div>
                                <FieldLabel htmlFor="email">Email</FieldLabel>
                                <InputUI
                                    id="email"
                                    type="email"
                                    value={email}
                                    onChange={(e) => setEmail(e.target.value)}
                                    required
                                    className={`w-full ${authInputUIClassName}`}
                                />
                            </div>

                            <div>
                                <div className="flex items-start justify-between gap-3">
                                    <FieldLabel htmlFor="password">
                                        Password
                                    </FieldLabel>
                                    {emailLinks && (
                                        <Link
                                            href="/forgot-password"
                                            className="text-xs font-medium text-gray-500 transition-colors hover:text-gray-950"
                                        >
                                            Forgot password?
                                        </Link>
                                    )}
                                </div>
                                <InputUI
                                    id="password"
                                    type="password"
                                    value={password}
                                    onChange={(e) =>
                                        setPassword(e.target.value)
                                    }
                                    required
                                    className={`w-full ${authInputUIClassName}`}
                                />
                            </div>

                            <div className="pt-2">
                                <PillButtonUI
                                    type="submit"
                                    tone="black"
                                    size="normal"
                                    disabled={loading}
                                    className="w-full"
                                >
                                    {loading ? "Logging in..." : "Log in"}
                                </PillButtonUI>
                            </div>
                            {!guest && (showGoogle || showSso) && (
                                <>
                                    <AuthDividerUI />
                                    {showGoogle && (
                                        <GoogleAuthButton
                                            onError={(nextError) => {
                                                setLoginMode(null);
                                                setError(nextError);
                                            }}
                                            disabled={loading}
                                            onLoadingChange={setLoading}
                                        />
                                    )}
                                    {showSso && (
                                        <SsoAuthButton disabled={loading} />
                                    )}
                                </>
                            )}
                        </form>
                    </details>
                </div>
                {emailLinks ? (
                    <div className="text-center text-sm text-gray-500">
                        Don&apos;t have an account?{" "}
                        <Link
                            href="/signup"
                            className="font-medium transition-colors hover:text-gray-950"
                        >
                            Sign up
                        </Link>
                    </div>
                ) : (
                    <p className="text-center text-sm text-gray-500">
                        No account, or forgot your password? Ask the person who
                        runs this Mike deployment.
                    </p>
                )}
            </div>
            <WarningPopup
                open={!!error || sessionWarningOpen}
                onClose={() => {
                    if (error) setError(null);
                    else setSessionWarningDismissed(true);
                }}
                title={shownError ? shownError.title : SESSION_WARNING_TITLE}
                message={shownError ? shownError.message : authError}
                actions={
                    shownError?.supportable ? (
                        <a
                            href={supportMailtoFor(
                                shownError,
                                "Failed to log in.",
                            )}
                            className={noticeActionClassName(
                                retryAction ? "secondary" : "primary",
                            )}
                        >
                            Contact support
                        </a>
                    ) : undefined
                }
                primaryAction={retryAction}
            />
        </div>
    );
}
