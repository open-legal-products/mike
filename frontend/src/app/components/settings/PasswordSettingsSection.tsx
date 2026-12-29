"use client";

import { useState } from "react";
import { authInputUIClassName, InputUI, PillButtonUI, GlassCardUI } from "@mike/ui";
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
import { Modal } from "@/app/components/modals/Modal";
import { useAuth } from "@/app/contexts/AuthContext";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { requestPasswordReset } from "@/app/lib/authApi";
import {
  UserVisibleError,
  describeError,
  supportMailtoFor,
  type UserFacingError,
} from "@/app/lib/userFacingError";
import { SettingsHeading } from "./SettingsHeading";
import { SettingsRow } from "./SettingsRow";
import { SettingsDescription, SettingsLabel } from "./SettingsText";
import { FieldLabel } from "@/app/components/ui/form-field";
import { MfaVerificationPopup } from "@/app/components/popups/MfaVerificationPopup";

/** The shared auth table with this section's deltas, keyed by the `code`
 *  GoTrue returns from `PATCH /api/auth/password`. */
const PASSWORD_ERROR_MESSAGES = authMessages({
  validation_failed: PASSWORD_LENGTH_MESSAGE,
  invalid_request: PASSWORD_LENGTH_MESSAGE,
  reauthentication_needed: "Log in again before setting a password.",
});

export function PasswordSettingsSection() {
  const { user, setPassword } = useAuth();
  const { profile, syncPasswordSet } = useUserProfile();
  const [setPasswordOpen, setSetPasswordOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [password, setPasswordValue] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordSaving, setPasswordSaving] = useState(false);
  const [passwordSetError, setPasswordSetError] =
    useState<UserFacingError | null>(null);
  const [passwordStatus, setPasswordStatus] = useState<string | null>(null);
  const [passwordResetSending, setPasswordResetSending] = useState(false);
  const [mfaRequired, setMfaRequired] = useState(false);

  // Mike's own sign-in says for itself that there is a password to ask for,
  // also when it was set by a mailed link, which the profile does not hear of.
  const needsInitialPassword =
    user?.createdWithGoogle === true &&
    profile?.passwordSet !== true &&
    user.currentPasswordRequired !== true;
  // Where Mike signs people in itself the new password is entered here, with
  // the current one, and needs no email.
  const changesInPlace =
    !needsInitialPassword && user?.currentPasswordRequired === true;
  const setLabel = changesInPlace ? "Change password" : "Set password";

  async function addPassword() {
    setPasswordSetError(null);
    if (password.length < MIN_PASSWORD_LENGTH) {
      setPasswordSetError(localPasswordError(`${minimumPasswordMessage}.`));
      return;
    }
    if (isPasswordTooLong(password)) {
      setPasswordSetError(localPasswordError(maximumPasswordMessage));
      return;
    }
    if (password !== confirmPassword) {
      setPasswordSetError(localPasswordError("The two passwords don't match."));
      return;
    }

    setPasswordSaving(true);
    try {
      if (changesInPlace) await setPassword(password, currentPassword);
      else await setPassword(password);
      const synced = await syncPasswordSet();
      if (!synced) {
        throw new UserVisibleError(
          "Your password was set, but its account status could not be refreshed. Reload the page and try again.",
        );
      }
      clearPasswords();
      setSetPasswordOpen(false);
      setPasswordStatus(
        changesInPlace
          ? "Password changed. Your other sessions were logged out."
          : "Password added to your account.",
      );
    } catch (error) {
      // An account with an authenticator proves it before a password is
      // added. As elsewhere in Settings, the form gives way to the existing
      // verification popup, which steps the session up and retries.
      const code = (error as { code?: unknown })?.code;
      if (code === "insufficient_aal" || code === "mfa_verification_required") {
        setSetPasswordOpen(false);
        setMfaRequired(true);
        return;
      }
      // GoTrue's own wording ("Password should be at least 6 characters")
      // contradicts Mike's policy, so the code decides the text instead.
      setPasswordSetError(
        describeError(error, {
          action: "set your password",
          codeMessages: PASSWORD_ERROR_MESSAGES,
          fallback: "Unable to set your password. Try again.",
        }),
      );
    } finally {
      setPasswordSaving(false);
    }
  }

  async function sendPasswordReset() {
    if (!user?.email || passwordResetSending) return;
    setPasswordResetSending(true);
    setPasswordStatus(null);
    try {
      await requestPasswordReset(user.email);
      setPasswordStatus(`Password-reset instructions sent to ${user.email}.`);
    } catch (error) {
      setPasswordStatus(
        describeError(error, {
          action: "send the reset email",
          codeMessages: PASSWORD_ERROR_MESSAGES,
          fallback:
            "Unable to send a password-reset email right now. Try again.",
        }).message,
      );
    } finally {
      setPasswordResetSending(false);
    }
  }

  /** A failure the form found itself; the text is already user-facing. */
  function localPasswordError(message: string): UserFacingError {
    return describeError(new UserVisibleError(message, { kind: "validation" }), {
      action: "set your password",
    });
  }

  function clearPasswords() {
    setCurrentPassword("");
    setPasswordValue("");
    setConfirmPassword("");
  }

  function closeSetPassword() {
    if (passwordSaving) return;
    setSetPasswordOpen(false);
    setPasswordSetError(null);
    clearPasswords();
  }

  return (
    <section className="space-y-3">
      <SettingsHeading id="password">Password</SettingsHeading>
      <GlassCardUI>
        <SettingsRow>
          <div className="min-w-0 space-y-1">
            <SettingsLabel>
              {needsInitialPassword || changesInPlace ? setLabel : "Reset password"}
            </SettingsLabel>
            <SettingsDescription>
              {needsInitialPassword
                ? "Add a password to sign in with your email and change your account email."
                : changesInPlace
                  ? "Choose a new password. Your other sessions are logged out."
                  : `Send a secure password-reset link to ${user?.email}.`}
            </SettingsDescription>
            {passwordStatus && (
              <p className="text-xs text-gray-500">{passwordStatus}</p>
            )}
          </div>
          <PillButtonUI
            tone="black"
            size="sm"
            onClick={() =>
              needsInitialPassword || changesInPlace
                ? setSetPasswordOpen(true)
                : void sendPasswordReset()
            }
            disabled={passwordResetSending || !user?.email || passwordSaving}
            className="shrink-0"
          >
            {needsInitialPassword || changesInPlace
              ? setLabel
              : passwordResetSending
                ? "Sending..."
                : "Send reset email"}
          </PillButtonUI>
        </SettingsRow>
      </GlassCardUI>

      <Modal
        open={setPasswordOpen}
        onClose={closeSetPassword}
        breadcrumbs={["Security", setLabel]}
        size="sm"
        className="h-auto"
        cancelAction={{
          label: "Cancel",
          onClick: closeSetPassword,
          disabled: passwordSaving,
        }}
        primaryAction={{
          label: passwordSaving ? "Setting..." : setLabel,
          onClick: () => void addPassword(),
          disabled:
            passwordSaving ||
            !password ||
            !confirmPassword ||
            (changesInPlace && !currentPassword),
        }}
      >
        <div className="space-y-4 pb-5">
          <p className="text-sm text-gray-500">
            Use at least {MIN_PASSWORD_LENGTH} characters.
          </p>
          {changesInPlace && (
            <div>
              <FieldLabel htmlFor="current-account-password">
                Current password
              </FieldLabel>
              <InputUI
                id="current-account-password"
                type="password"
                autoComplete="current-password"
                value={currentPassword}
                onChange={(event) => setCurrentPassword(event.target.value)}
                className={`w-full ${authInputUIClassName}`}
              />
            </div>
          )}
          <div>
            <FieldLabel htmlFor="new-account-password">
              {changesInPlace ? "New password" : "Password"}
            </FieldLabel>
            <InputUI
              id="new-account-password"
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(event) => setPasswordValue(event.target.value)}
              className={`w-full ${authInputUIClassName}`}
            />
          </div>
          <div>
            <FieldLabel htmlFor="confirm-account-password">
              {changesInPlace ? "Confirm new password" : "Confirm password"}
            </FieldLabel>
            <InputUI
              id="confirm-account-password"
              type="password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              className={`w-full ${authInputUIClassName}`}
            />
          </div>
          {passwordSetError && (
            <p className="text-sm text-red-600" role="alert">
              {passwordSetError.message}
              {passwordSetError.supportable && (
                <a
                  href={supportMailtoFor(
                    passwordSetError,
                    "Failed to set an account password.",
                  )}
                  className="ml-2 underline underline-offset-2"
                >
                  Contact support
                </a>
              )}
            </p>
          )}
        </div>
      </Modal>
      <MfaVerificationPopup
        open={mfaRequired}
        onCancel={() => {
          setMfaRequired(false);
          clearPasswords();
        }}
        onVerified={() => {
          // Back in the form, so a failure of the retry is shown where the
          // password was typed.
          setMfaRequired(false);
          setSetPasswordOpen(true);
          void addPassword();
        }}
      />
    </section>
  );
}
