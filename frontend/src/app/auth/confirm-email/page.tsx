"use client";

import { useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import {
    PillButtonUI,
    authGlassCardUIClassName,
    pillButtonUIClassName,
} from "@mike/ui";
import { MfaVerificationPopup } from "@/app/components/popups/MfaVerificationPopup";
import { SiteLogo } from "@/app/components/site-logo";
import { useAuth } from "@/app/contexts/AuthContext";
import { useMailedToken } from "@/app/hooks/useMailedToken";
import { confirmEmailChange } from "@/app/lib/authApi";
import { authMessages } from "@/app/lib/authMessages";
import {
    describeError,
    supportMailtoFor,
    type UserFacingError,
} from "@/app/lib/userFacingError";

const LINK_UNUSABLE =
    "This link is invalid, has expired, or belongs to a change that was replaced or cancelled. Change your email address again in Settings to get a new one.";

const CONFIRM_ERROR_MESSAGES = authMessages({
    otp_expired: LINK_UNUSABLE,
    email_exists:
        "Another account uses this email address now, so yours was not changed.",
});

const heading = "font-serif text-2xl font-medium text-gray-950";
const paragraph = "mt-3 text-sm leading-relaxed text-gray-600";

/**
 * Where the link lands that Mike's own sign-in mailed to an account's new email
 * address (AUTH_DRIVER=builtin). The person confirms here, logged in to that
 * account: opening the page changes nothing, and the link does nothing for
 * anybody else's account.
 */
export default function ConfirmEmailPage() {
    const { user, authLoading, refreshSession } = useAuth();
    const token = useMailedToken();
    const [saving, setSaving] = useState(false);
    const [changedTo, setChangedTo] = useState<string | null>(null);
    const [failure, setFailure] = useState<UserFacingError | null>(null);
    const [mfaRequired, setMfaRequired] = useState(false);

    async function confirm() {
        if (!token) return;
        setSaving(true);
        setFailure(null);
        try {
            const { user: changed } = await confirmEmailChange(token);
            setChangedTo(changed.email);
            void refreshSession().catch(() => {});
        } catch (caught) {
            const described = describeError(caught, {
                action: "change your email address",
                codeMessages: CONFIRM_ERROR_MESSAGES,
                fallback: "Unable to change your email address. Try again.",
            });
            if (
                described.code === "insufficient_aal" ||
                described.code === "mfa_verification_required"
            ) {
                setMfaRequired(true);
                return;
            }
            setFailure(described);
        } finally {
            setSaving(false);
        }
    }

    const action = (href: string, label: string) => (
        <Link
            href={href}
            className={pillButtonUIClassName({
                tone: "black",
                size: "normal",
                className: "mt-6",
            })}
        >
            {label}
        </Link>
    );

    let content;
    if (changedTo) {
        content = (
            <>
                <h1 className={heading}>Email address changed</h1>
                <p className={`${paragraph} break-words`}>
                    Your account now uses {changedTo}. Log in with this address
                    from now on.
                </p>
                {action("/settings", "Go to Settings")}
            </>
        );
    } else if (token === undefined || authLoading) {
        content = (
            <>
                <Loader2 className="h-6 w-6 animate-spin text-gray-500" />
                <h1 className={`mt-4 ${heading}`}>Checking your link...</h1>
                <p className="mt-2 text-sm text-gray-500">
                    This should only take a moment.
                </p>
            </>
        );
    } else if (!user) {
        content = (
            <>
                <h1 className={heading}>Log in to continue</h1>
                <p className={paragraph}>
                    Log in to the account you are changing, with its current
                    email address. Then open the link in the message again.
                </p>
                {action("/login", "Log in")}
            </>
        );
    } else if (!token && user.pendingEmail) {
        content = (
            <>
                <h1 className={heading}>Open the link again</h1>
                <p className={`${paragraph} break-words`}>
                    To finish the change, open the link in the message we sent
                    to {user.pendingEmail}.
                </p>
                {action("/settings", "Go to Settings")}
            </>
        );
    } else if (!user.pendingEmail || failure?.code === "otp_expired") {
        content = (
            <>
                <h1 className={heading}>Unable to confirm</h1>
                <p role="alert" className={paragraph}>
                    {LINK_UNUSABLE}
                </p>
                <p className={`${paragraph} break-words`}>
                    You are logged in as {user.email}. If you asked for this
                    change from another account, log in to that one.
                </p>
                {action("/settings", "Go to Settings")}
            </>
        );
    } else {
        content = (
            <>
                <h1 className={heading}>Confirm your new email address</h1>
                <p className={`${paragraph} break-words`}>
                    Your account {user.email} will use {user.pendingEmail}{" "}
                    instead.
                </p>
                {failure && (
                    <div
                        role="alert"
                        className="mt-4 rounded bg-red-50 p-3 text-sm text-red-600"
                    >
                        {failure.message}
                        {failure.supportable && (
                            <a
                                href={supportMailtoFor(
                                    failure,
                                    "Failed to confirm a new email address.",
                                )}
                                className="ml-2 underline underline-offset-2"
                            >
                                Contact support
                            </a>
                        )}
                    </div>
                )}
                <PillButtonUI
                    type="button"
                    tone="black"
                    size="normal"
                    disabled={saving}
                    onClick={() => void confirm()}
                    className="mt-6"
                >
                    {saving ? "Confirming..." : "Confirm email address"}
                </PillButtonUI>
            </>
        );
    }

    return (
        <div className="relative flex min-h-dvh items-center justify-center bg-gray-50/80 px-6 py-24">
            <div className="absolute top-4 left-1/2 -translate-x-1/2 md:top-8">
                <SiteLogo size="lg" asLink />
            </div>
            <div className="w-full max-w-md">
                <div className={authGlassCardUIClassName}>{content}</div>
            </div>
            <MfaVerificationPopup
                open={mfaRequired}
                onCancel={() => setMfaRequired(false)}
                onVerified={() => {
                    setMfaRequired(false);
                    void confirm();
                }}
            />
        </div>
    );
}
