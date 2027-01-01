"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import {
    InputUI,
    PillButtonUI,
    pillButtonUIClassName,
    authGlassCardUIClassName,
    authInputUIClassName,
} from "@mike/ui";
import { SiteLogo } from "@/app/components/site-logo";
import {
    MIN_PASSWORD_LENGTH,
    isPasswordTooLong,
    maximumPasswordMessage,
    minimumPasswordMessage,
} from "@/app/components/auth/passwordPolicy";
import {
    PASSWORD_LENGTH_MESSAGE,
    authMessages,
} from "@/app/lib/authMessages";
import {
    confirmSignup,
    getAuthSession,
    updateAuthPassword,
} from "@/app/lib/authApi";
import { useAuth } from "@/app/contexts/AuthContext";
import { useMailedToken } from "@/app/hooks/useMailedToken";
import { FieldLabel } from "@/app/components/ui/form-field";
import {
    describeError,
    supportMailtoFor,
    type UserFacingError,
} from "@/app/lib/userFacingError";

const LINK_UNUSABLE =
    "This confirmation link is invalid or has expired. Sign up again to get a new one.";

/** The shared auth table with this screen's deltas: a session-shaped
 *  failure here means the confirmation link can no longer be used. */
const SET_PASSWORD_ERROR_MESSAGES = authMessages({
    validation_failed: PASSWORD_LENGTH_MESSAGE,
    invalid_request: PASSWORD_LENGTH_MESSAGE,
    otp_expired: LINK_UNUSABLE,
    session_expired: LINK_UNUSABLE,
    session_not_found: LINK_UNUSABLE,
    cookie_session_required: LINK_UNUSABLE,
});

/**
 * Where a sign-up's confirmation link lands. Sign-up takes no password, so
 * the person who opened the link from their mailbox chooses it here, and then
 * continues to onboarding. Supabase Auth's link has signed them in by now. Where
 * Mike signs people in itself the link is used with the password: a token in it
 * confirms the address, and either both happen or neither does.
 */
export default function SignupPasswordPage() {
    const router = useRouter();
    const { refreshSession } = useAuth();
    const token = useMailedToken();
    const [sessionChecked, setSessionChecked] = useState(false);
    const ready = Boolean(token) || sessionChecked;
    const [linkError, setLinkError] = useState<string | null>(null);
    const [password, setPassword] = useState("");
    const [confirmPassword, setConfirmPassword] = useState("");
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [failure, setFailure] = useState<UserFacingError | null>(null);

    useEffect(() => {
        if (token !== null) return;
        let cancelled = false;
        void getAuthSession()
            .then((session) => {
                if (cancelled) return;
                if (!session) setLinkError(LINK_UNUSABLE);
                setSessionChecked(true);
            })
            .catch((caught: unknown) => {
                if (cancelled) return;
                // A 401 means the link is spent; a dropped connection does
                // not, so it keeps its own message.
                const described = describeError(caught, {
                    action: "check your confirmation link",
                    fallback: LINK_UNUSABLE,
                });
                setLinkError(
                    described.kind === "unauthenticated" ||
                        described.kind === "not_found" ||
                        described.kind === "validation"
                        ? LINK_UNUSABLE
                        : described.message,
                );
                setSessionChecked(true);
            });
        return () => {
            cancelled = true;
        };
    }, [token]);

    async function handleSubmit(event: React.FormEvent) {
        event.preventDefault();
        setError(null);
        setFailure(null);
        if (password.length < MIN_PASSWORD_LENGTH) {
            setError(`${minimumPasswordMessage}.`);
            return;
        }
        if (isPasswordTooLong(password)) {
            setError(maximumPasswordMessage);
            return;
        }
        if (password !== confirmPassword) {
            setError("Passwords do not match.");
            return;
        }

        setLoading(true);
        try {
            if (token) await confirmSignup(token, password);
            else await updateAuthPassword(password);
        } catch (caught) {
            const described = describeError(caught, {
                action: "set your password",
                codeMessages: SET_PASSWORD_ERROR_MESSAGES,
                fallback: "Unable to set your password. Try again.",
            });
            // Nothing entered here can make a spent link work.
            if (token && described.code === "otp_expired") {
                setLinkError(LINK_UNUSABLE);
            }
            setFailure(described);
            setError(described.message);
            setLoading(false);
            return;
        }
        try {
            // The session still says "no password yet" until re-read, and
            // the gate would send the next page straight back here.
            await refreshSession();
            router.replace("/onboarding/profile");
        } catch {
            // The password is set and the link is used, so there is nothing
            // to submit again. The login page offers to check the session
            // once more, and takes the new password.
            router.replace("/login");
        }
    }

    return (
        <div className="relative flex min-h-dvh items-center justify-center bg-gray-50/80 px-6 py-24">
            <div className="absolute top-4 left-1/2 -translate-x-1/2 md:top-8">
                <SiteLogo size="lg" asLink />
            </div>
            <div className="w-full max-w-md">
                <div className={authGlassCardUIClassName}>
                    {!ready ? (
                        <div>
                            <Loader2 className="h-6 w-6 animate-spin text-gray-500" />
                            <h1 className="mt-4 font-serif text-2xl font-medium text-gray-950">
                                Confirming your email...
                            </h1>
                            <p className="mt-2 text-sm text-gray-500">
                                This should only take a moment.
                            </p>
                        </div>
                    ) : linkError ? (
                        <div>
                            <h1 className="font-serif text-2xl font-medium text-gray-950">
                                Confirmation link unavailable
                            </h1>
                            <p className="mt-3 text-sm leading-relaxed text-gray-600">
                                {linkError}
                            </p>
                            <Link
                                href="/signup"
                                className={pillButtonUIClassName({
                                    tone: "black",
                                    size: "normal",
                                    className: "mt-6",
                                })}
                            >
                                Sign up again
                            </Link>
                        </div>
                    ) : (
                        <>
                            <h1 className="font-serif text-2xl font-medium text-gray-950">
                                Choose a password
                            </h1>
                            <p className="mt-2 text-sm text-gray-500">
                                {token
                                    ? "This confirms your email address."
                                    : "Your email address is confirmed."}{" "}
                                Use at least {MIN_PASSWORD_LENGTH} characters.
                            </p>
                            <form
                                onSubmit={handleSubmit}
                                className="mt-6 space-y-4"
                            >
                                <div>
                                    <FieldLabel htmlFor="password">
                                        Password
                                    </FieldLabel>
                                    <InputUI
                                        id="password"
                                        type="password"
                                        autoComplete="new-password"
                                        value={password}
                                        onChange={(event) =>
                                            setPassword(event.target.value)
                                        }
                                        required
                                        className={`w-full ${authInputUIClassName}`}
                                    />
                                </div>
                                <div>
                                    <FieldLabel htmlFor="confirmPassword">
                                        Confirm password
                                    </FieldLabel>
                                    <InputUI
                                        id="confirmPassword"
                                        type="password"
                                        autoComplete="new-password"
                                        value={confirmPassword}
                                        onChange={(event) =>
                                            setConfirmPassword(
                                                event.target.value,
                                            )
                                        }
                                        required
                                        className={`w-full ${authInputUIClassName}`}
                                    />
                                </div>
                                {error && (
                                    <div
                                        role="alert"
                                        className="rounded bg-red-50 p-3 text-sm text-red-600"
                                    >
                                        {error}
                                        {failure?.supportable && (
                                            <a
                                                href={supportMailtoFor(
                                                    failure,
                                                    "Failed to set a password after confirming an email address.",
                                                )}
                                                className="ml-2 underline underline-offset-2"
                                            >
                                                Contact support
                                            </a>
                                        )}
                                    </div>
                                )}
                                <PillButtonUI
                                    type="submit"
                                    tone="black"
                                    size="normal"
                                    disabled={
                                        loading || !password || !confirmPassword
                                    }
                                    className="w-full"
                                >
                                    {loading
                                        ? "Setting password..."
                                        : "Set password"}
                                </PillButtonUI>
                            </form>
                        </>
                    )}
                </div>
            </div>
        </div>
    );
}
