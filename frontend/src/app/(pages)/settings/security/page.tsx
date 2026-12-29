"use client";

import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from "react";
import { Copy } from "lucide-react";
import {
  AuthApiError,
  challengeMfa,
  enrollMfa,
  getMfaAssurance,
  listMfaFactors,
  unenrollMfa,
  verifyMfa,
} from "@/app/lib/authApi";
import {
  authInputUIClassName,
  GlassCardUI,
  InputUI,
  PillButtonUI,
  ToggleSwitchUI,
} from "@mike/ui";
import { FieldLabel } from "@/app/components/ui/form-field";
import { PasswordSettingsSection } from "@/app/components/settings/PasswordSettingsSection";
import { SettingsHeading } from "@/app/components/settings/SettingsHeading";
import { SettingsRow } from "@/app/components/settings/SettingsRow";
import {
  SettingsDescription,
  SettingsLabel,
} from "@/app/components/settings/SettingsText";
import { useAuth } from "@/app/contexts/AuthContext";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import { isMfaRequiredError } from "@/app/lib/mikeApi";
import { Modal } from "@/app/components/modals/Modal";
import {
  MfaVerificationPopup,
  needsMfaVerification,
} from "@/app/components/popups/MfaVerificationPopup";
import {
  describeError,
  supportMailtoFor,
  type UserFacingError,
} from "@/app/lib/userFacingError";
import { authMessages } from "@/app/lib/authMessages";

/** The shared auth table with this page's deltas, keyed by the `code` the
 *  `/api/auth/mfa/*` routes return. */
const MFA_ERROR_MESSAGES = authMessages({
  // On this page a one-time code is always an authenticator code, and a
  // step-up is about the setting being changed, not about signing in.
  otp_expired:
    "That code expired. Enter the current six-digit code from your authenticator app.",
  insufficient_aal: "Verify your identity again before changing this setting.",
  reauthentication_needed:
    "Verify your identity again before changing this setting.",
});

type MfaFactor = {
  id: string;
  friendly_name?: string | null;
  factor_type: string;
  status?: string;
};

type Enrollment = {
  factorId: string;
  challengeId: string;
  qrCode: string;
  secret: string;
};

const isDev = process.env.NODE_ENV !== "production";
const traceMfa = (...args: Parameters<typeof console.info>) => {
  if (isDev) console.info(...args);
};

function summarizeFactors(factors: MfaFactor[]) {
  return factors.map((factor) => ({
    type: factor.factor_type,
    status: factor.status ?? "unknown",
    friendlyName: factor.friendly_name ?? null,
  }));
}

/**
 * GoTrue names this conflict, so the code decides — matching English in the
 * message broke as soon as the provider reworded it.
 */
function isDuplicateFriendlyNameError(error: unknown) {
  return (
    error instanceof AuthApiError && error.code === "mfa_factor_name_conflict"
  );
}

function VerificationCodeInput({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const inputsRef = useRef<Array<HTMLInputElement | null>>([]);
  const digits = Array.from({ length: 6 }, (_, index) => value[index] ?? "");

  function updateDigit(index: number, nextValue: string) {
    const digit = nextValue.replace(/\D/g, "").slice(-1);
    const nextDigits = [...digits];
    nextDigits[index] = digit;
    onChange(nextDigits.join(""));
    if (digit && index < inputsRef.current.length - 1) {
      inputsRef.current[index + 1]?.focus();
    }
  }

  function handlePaste(event: ClipboardEvent<HTMLInputElement>) {
    event.preventDefault();
    const pasted = event.clipboardData
      .getData("text")
      .replace(/\D/g, "")
      .slice(0, 6);
    if (!pasted) return;
    onChange(pasted);
    inputsRef.current[Math.min(pasted.length, 6) - 1]?.focus();
  }

  function handleKeyDown(
    event: KeyboardEvent<HTMLInputElement>,
    index: number,
  ) {
    if (event.key === "Backspace" && !digits[index] && index > 0) {
      inputsRef.current[index - 1]?.focus();
    }
    if (event.key === "ArrowLeft" && index > 0) {
      event.preventDefault();
      inputsRef.current[index - 1]?.focus();
    }
    if (event.key === "ArrowRight" && index < digits.length - 1) {
      event.preventDefault();
      inputsRef.current[index + 1]?.focus();
    }
  }

  return (
    <div
      className="flex justify-center gap-2"
      role="group"
      aria-label="Six digit verification code"
    >
      {digits.map((digit, index) => (
        <input
          key={index}
          ref={(element) => {
            inputsRef.current[index] = element;
          }}
          type="text"
          inputMode="numeric"
          autoComplete={index === 0 ? "one-time-code" : "off"}
          value={digit}
          disabled={disabled}
          onChange={(event) => updateDigit(index, event.target.value)}
          onPaste={handlePaste}
          onKeyDown={(event) => handleKeyDown(event, index)}
          className="h-11 w-10 rounded-lg border border-transparent bg-gray-100 text-center text-lg font-medium text-gray-950 shadow-none outline-none transition-colors focus:border-gray-200 focus:ring-2 focus:ring-gray-300/45 disabled:cursor-not-allowed disabled:opacity-45"
          aria-label={`Verification code digit ${index + 1}`}
          maxLength={1}
        />
      ))}
    </div>
  );
}

function MfaSettingsSkeleton() {
  return (
    <div className="flex items-center justify-between gap-3 p-4">
      <div className="min-w-0 flex-1 space-y-1">
        <div>
          <div className="h-4 w-36 animate-pulse rounded bg-gray-100" />
        </div>
        <div className="space-y-1.5 pt-1">
          <div className="h-3 w-full max-w-md animate-pulse rounded bg-gray-100" />
          <div className="h-3 w-3/4 max-w-sm animate-pulse rounded bg-gray-100" />
        </div>
      </div>
      <div className="h-9 w-20 shrink-0 animate-pulse rounded-lg bg-gray-100" />
    </div>
  );
}

export default function SecurityPage() {
  // Where Mike signs people in itself, adding an authenticator takes the
  // account's password too: a copied session is not enough to add one.
  const asksPassword = useAuth().user?.currentPasswordRequired === true;
  const { profile, updateMfaOnLogin } = useUserProfile();
  const [loading, setLoading] = useState(true);
  const [factors, setFactors] = useState<MfaFactor[]>([]);
  const [currentLevel, setCurrentLevel] = useState<string | null>(null);
  const [nextLevel, setNextLevel] = useState<string | null>(null);
  const [setupModalOpen, setSetupModalOpen] = useState(false);
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [currentPassword, setCurrentPassword] = useState("");
  const [verificationCode, setVerificationCode] = useState("");
  const [setupKeyCopied, setSetupKeyCopied] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<UserFacingError | null>(null);

  /** Show one failure in the status line, classified rather than echoed. */
  function failStatus(error: unknown, action: string) {
    const described = describeError(error, {
      action,
      codeMessages: MFA_ERROR_MESSAGES,
      fallback: `Mike couldn't ${action}. Try again.`,
    });
    setStatus(described.message);
    setStatusError(described);
  }
  const [busy, setBusy] = useState(false);
  const [savingLoginPreference, setSavingLoginPreference] = useState(false);
  const [pendingUnenrollFactorId, setPendingUnenrollFactorId] = useState<
    string | null
  >(null);
  const [pendingLoginPreference, setPendingLoginPreference] = useState<
    boolean | null
  >(null);

  async function refreshMfaState() {
    setLoading(true);
    setStatus(null);
    setStatusError(null);
    traceMfa("[security/mfa] refreshing state");
    try {
      const [factorResult, aalResult] = await Promise.all([
        listMfaFactors(),
        getMfaAssurance(),
      ]);
      const verifiedTotp = (factorResult.totp ?? []) as MfaFactor[];
      const allFactors = (factorResult.all ?? []) as MfaFactor[];
      traceMfa("[security/mfa] factors loaded", {
        allCount: allFactors.length,
        verifiedTotpCount: verifiedTotp.length,
        all: summarizeFactors(allFactors),
      });
      setFactors(verifiedTotp);
      traceMfa("[security/mfa] assurance level", {
        currentLevel: aalResult.currentLevel,
        nextLevel: aalResult.nextLevel,
      });
      setCurrentLevel(aalResult.currentLevel);
      setNextLevel(aalResult.nextLevel);
    } catch (error) {
      traceMfa("[security/mfa] state load failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      failStatus(error, "load your security settings");
      setFactors([]);
      setCurrentLevel(null);
      setNextLevel(null);
    }
    setLoading(false);
  }

  useEffect(() => {
    traceMfa("[security/mfa] page mounted");
    void refreshMfaState();
    // Mount-only load; every mutation below calls refreshMfaState itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    traceMfa("[security/mfa] rendered state", {
      loading,
      verifiedFactorCount: factors.length,
      currentLevel,
      nextLevel,
      hasEnrollment: !!enrollment,
    });
  }, [currentLevel, enrollment, factors.length, loading, nextLevel]);

  async function startEnrollment() {
    setBusy(true);
    setStatus(null);
    setStatusError(null);
    try {
      traceMfa("[security/mfa] enrollment requested");

      const enroll = (name: string) =>
        asksPassword ? enrollMfa(name, currentPassword) : enrollMfa(name);
      let data;
      try {
        data = await enroll("Mike");
      } catch (error) {
        if (!isDuplicateFriendlyNameError(error)) throw error;
        traceMfa("[security/mfa] retrying enrollment with unique name", {
          error: error instanceof Error ? error.message : String(error),
        });
        data = await enroll(`Mike ${Date.now()}`);
      }
      traceMfa("[security/mfa] enrollment created", {
        factorId: data.id,
      });

      const challenge = await challengeMfa(data.id);
      traceMfa("[security/mfa] enrollment challenge created", {
        factorId: data.id,
        challengeId: challenge.id,
      });

      setEnrollment({
        factorId: data.id,
        challengeId: challenge.id,
        qrCode: data.totp.qr_code,
        secret: data.totp.secret,
      });
      setCurrentPassword("");
      setVerificationCode("");
      setSetupKeyCopied(false);
    } catch (error) {
      traceMfa("[security/mfa] setup failed", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
      failStatus(error, "start authenticator setup");
    } finally {
      setBusy(false);
    }
  }

  async function closeSetupModal() {
    if (busy) return;
    setSetupModalOpen(false);
    setCurrentPassword("");
    if (enrollment) {
      await cancelEnrollment();
    } else {
      setVerificationCode("");
      setSetupKeyCopied(false);
    }
  }

  async function returnToSetupInstructions() {
    if (busy || !enrollment) return;
    await cancelEnrollment();
  }

  async function verifyEnrollment() {
    if (!enrollment || verificationCode.trim().length !== 6) return;

    setBusy(true);
    setStatus(null);
    setStatusError(null);
    try {
      traceMfa("[security/mfa] verifying enrollment", {
        factorId: enrollment.factorId,
        challengeId: enrollment.challengeId,
      });
      await verifyMfa(
        enrollment.factorId,
        enrollment.challengeId,
        verificationCode.trim(),
      );
      traceMfa("[security/mfa] enrollment verified", {
        factorId: enrollment.factorId,
      });

      setEnrollment(null);
      setSetupModalOpen(false);
      setVerificationCode("");
      setSetupKeyCopied(false);
      setStatus("MFA enabled.");
      await refreshMfaState();
    } catch (error) {
      failStatus(error, "verify that code");
    } finally {
      setBusy(false);
    }
  }

  async function cancelEnrollment() {
    const factorId = enrollment?.factorId;
    setEnrollment(null);
    setVerificationCode("");
    setSetupKeyCopied(false);
    if (factorId) {
      await unenrollMfa(factorId).catch(() => null);
    }
    await refreshMfaState();
  }

  async function copySetupKey() {
    if (!enrollment?.secret) return;
    await navigator.clipboard.writeText(enrollment.secret);
    setSetupKeyCopied(true);
    window.setTimeout(() => setSetupKeyCopied(false), 1600);
  }

  async function requestUnenroll(factorId: string) {
    setStatus(null);
    setStatusError(null);
    let data;
    try {
      data = await getMfaAssurance();
    } catch (error) {
      traceMfa("[security/mfa] state verification failed", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
      failStatus(error, "check your security settings");
      return;
    }

    if (data.nextLevel === "aal2" && data.currentLevel !== "aal2") {
      setPendingUnenrollFactorId(factorId);
      return;
    }

    await unenrollFactor(factorId);
  }

  async function unenrollFactor(factorId: string) {
    setBusy(true);
    setStatus(null);
    setStatusError(null);
    try {
      await unenrollMfa(factorId);
    } catch (error) {
      setBusy(false);
      if (error instanceof AuthApiError && error.code === "insufficient_aal") {
        setPendingUnenrollFactorId(factorId);
        return;
      }
      traceMfa("[security/mfa] disable failed", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
      failStatus(error, "turn off two-factor authentication");
      return;
    }
    setBusy(false);

    setStatus("MFA disabled.");
    if (profile?.mfaOnLogin) {
      void updateMfaOnLogin(false);
    }
    await refreshMfaState();
  }

  async function handleLoginPreferenceToggle() {
    if (!hasVerifiedFactor || savingLoginPreference) return;
    const enabled = !(profile?.mfaOnLogin === true);
    setSavingLoginPreference(true);
    setStatus(null);
    setStatusError(null);
    try {
      if (await needsMfaVerification()) {
        setPendingLoginPreference(enabled);
        return;
      }
      await saveLoginPreference(enabled);
    } catch (error) {
      failStatus(error, "update your login verification setting");
    } finally {
      setSavingLoginPreference(false);
    }
  }

  async function saveLoginPreference(enabled: boolean) {
    setSavingLoginPreference(true);
    setStatus(null);
    setStatusError(null);
    try {
      const success = await updateMfaOnLogin(enabled);
      if (!success) {
        // The profile context classified the failure and raised the toast
        // (message, Retry, support); this line is only the row's status.
        setStatus("Not saved.");
      }
    } catch (error) {
      if (isMfaRequiredError(error)) {
        setPendingLoginPreference(enabled);
      } else {
        failStatus(error, "update your login verification setting");
      }
    } finally {
      setSavingLoginPreference(false);
    }
  }

  const hasVerifiedFactor = factors.length > 0;
  const sessionVerified = currentLevel === "aal2";
  const loginMfaEnabled = profile?.mfaOnLogin === true;

  return (
    <div className="space-y-8">
      <section className="space-y-3">
        <SettingsHeading id="multi-factor-authentication">Multi-Factor Authentication</SettingsHeading>
        <GlassCardUI>
          {loading ? (
            <MfaSettingsSkeleton />
          ) : (
            <>
              <SettingsRow>
                <div className="min-w-0 space-y-1">
                  <SettingsLabel>Verification method</SettingsLabel>
                  <SettingsDescription>
                    {hasVerifiedFactor
                      ? sessionVerified
                        ? "Authenticator app is saved on your account. Sensitive actions are unlocked for this session."
                        : "Authenticator app is saved on your account. Sensitive actions require a verification code."
                      : "Add an authenticator app to protect sensitive actions such as exporting data, deleting data, deleting your account, and changing API keys."}
                  </SettingsDescription>
                </div>
                {hasVerifiedFactor ? (
                  <span className="shrink-0 text-xs font-medium text-green-700">
                    Enabled
                  </span>
                ) : !enrollment ? (
                  <PillButtonUI
                    tone="blue"
                    size="sm"
                    onClick={() => setSetupModalOpen(true)}
                    disabled={busy}
                    loading={busy}
                    className="shrink-0"
                  >
                    {busy ? "Starting..." : "Set up"}
                  </PillButtonUI>
                ) : null}
              </SettingsRow>

              {hasVerifiedFactor && (
                <>
                  <SettingsRow>
                    <div className="space-y-1">
                      <SettingsLabel>Login verification</SettingsLabel>
                      <SettingsDescription>
                        Ask for an authenticator code after each new login,
                        instead of only before sensitive actions.
                      </SettingsDescription>
                    </div>
                    <ToggleSwitchUI
                      checked={loginMfaEnabled}
                      disabled={savingLoginPreference}
                      aria-busy={savingLoginPreference}
                      aria-label="Login verification"
                      onCheckedChange={() => void handleLoginPreferenceToggle()}
                    />
                  </SettingsRow>
                  <div className="flex justify-end px-4 pb-4 pt-1">
                    <button
                      type="button"
                      onClick={() => void requestUnenroll(factors[0]?.id)}
                      disabled={busy || !factors[0]?.id}
                      className="text-xs font-medium text-red-600 transition-colors hover:text-red-700 disabled:cursor-not-allowed disabled:text-red-300"
                    >
                      Remove authenticator app
                    </button>
                  </div>
                </>
              )}
            </>
          )}

          {status && (
            <p className="px-4 py-3 text-xs text-gray-500">
              {status}
              {statusError?.supportable && (
                <a
                  href={supportMailtoFor(
                    statusError,
                    "Failed to change a security setting.",
                  )}
                  className="ml-2 underline underline-offset-2"
                >
                  Contact support
                </a>
              )}
            </p>
          )}
        </GlassCardUI>
      </section>
      <PasswordSettingsSection />
      <Modal
        open={setupModalOpen}
        onClose={() => void closeSetupModal()}
        breadcrumbs={["Security", "Set up authenticator app"]}
        cancelAction={{
          label: enrollment ? "Back" : "Cancel",
          onClick: enrollment
            ? () => void returnToSetupInstructions()
            : () => void closeSetupModal(),
          disabled: busy,
        }}
        primaryAction={
          enrollment
            ? {
                label: busy ? "Verifying..." : "Verify",
                onClick: () => void verifyEnrollment(),
                disabled: busy || verificationCode.trim().length !== 6,
              }
            : {
                label: busy ? "Starting..." : "Continue",
                onClick: () => void startEnrollment(),
                disabled: busy || (asksPassword && !currentPassword),
              }
        }
      >
        <div
          className={
            enrollment
              ? "min-h-0 flex-1 space-y-3 overflow-y-auto pt-2"
              : "min-h-0 flex-1 space-y-5 overflow-y-auto pt-3"
          }
        >
          {!enrollment ? (
            <>
              <p className="text-xs font-medium uppercase tracking-wide text-gray-400">
                Step 1
              </p>
              <div className="space-y-1">
                <p className="text-sm font-medium text-gray-700">
                  Before you start
                </p>
                <p className="text-sm text-gray-500">
                  Download an authenticator app such as Google Authenticator,
                  Microsoft Authenticator, Authy, 1Password, or iCloud
                  Passwords.
                </p>
              </div>
              <ol className="list-decimal space-y-1 pl-4 text-sm text-gray-500">
                <li>Download and open your authenticator app.</li>
                <li>Choose the option to add a new account.</li>
              </ol>
              {asksPassword && (
                <div>
                  <FieldLabel htmlFor="authenticator-current-password">
                    Current password
                  </FieldLabel>
                  <InputUI
                    id="authenticator-current-password"
                    type="password"
                    autoComplete="current-password"
                    value={currentPassword}
                    onChange={(event) => setCurrentPassword(event.target.value)}
                    disabled={busy}
                    className={`w-full ${authInputUIClassName}`}
                  />
                  {statusError && (
                    <p className="mt-2 text-sm text-red-600" role="alert">
                      {statusError.message}
                    </p>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              <p className="text-xs font-medium uppercase tracking-wide text-gray-400">
                Step 2
              </p>
              <div className="space-y-1">
                <p className="text-sm font-medium text-gray-700">
                  Scan this code
                </p>
                <p className="text-sm text-gray-500">
                  In your authenticator app, add a new account and scan the QR
                  code. If you cannot scan it, enter the setup key below
                  manually.
                </p>
              </div>
              <div className="min-w-0">
                <div className="mb-1 flex items-center justify-between gap-3">
                  <p className="text-xs font-medium text-gray-500">Setup key</p>
                  <button
                    type="button"
                    onClick={() => void copySetupKey()}
                    className="inline-flex items-center gap-1 text-xs font-medium text-gray-500 transition-colors hover:text-gray-950"
                  >
                    <Copy className="h-3 w-3" />
                    {setupKeyCopied ? "Copied" : "Copy"}
                  </button>
                </div>
                <p className="break-all text-xs text-gray-700">
                  {enrollment.secret}
                </p>
              </div>
              <div className="flex justify-center">
                <div className="flex h-48 w-48 items-center justify-center rounded-xl bg-white p-2">
                  <img
                    src={enrollment.qrCode}
                    alt="MFA QR code"
                    className="h-full w-full"
                  />
                </div>
              </div>
              <div className="min-w-0 space-y-3">
                <VerificationCodeInput
                  value={verificationCode}
                  onChange={setVerificationCode}
                  disabled={busy}
                />
              </div>
            </>
          )}
        </div>
      </Modal>
      <MfaVerificationPopup
        open={!!pendingUnenrollFactorId}
        onCancel={() => setPendingUnenrollFactorId(null)}
        onVerified={() => {
          const factorId = pendingUnenrollFactorId;
          setPendingUnenrollFactorId(null);
          if (factorId) void unenrollFactor(factorId);
        }}
      />
      <MfaVerificationPopup
        open={pendingLoginPreference !== null}
        onCancel={() => setPendingLoginPreference(null)}
        onVerified={() => {
          const enabled = pendingLoginPreference;
          setPendingLoginPreference(null);
          if (enabled !== null) void saveLoginPreference(enabled);
        }}
        title="Authenticator required"
        message="Enter a code from your authenticator app to change login verification."
      />
    </div>
  );
}
