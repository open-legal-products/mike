"use client";

import { useCallback, useEffect, useState } from "react";
import { PillButtonUI } from "@mike/ui";
import { SettingsDescription } from "@/app/components/settings/SettingsText";
import { useUserProfile } from "@/app/contexts/UserProfileContext";
import {
    connectCliAccount,
    getCliAccounts,
    loginCliAccount,
    type ApiKeyProvider,
    type CliAccountProvider,
    type CliAccountStatus,
} from "@/app/lib/mikeApi";
import { notifyError, notifySuccess } from "@/app/lib/userFacingError";

const CLI_PROVIDERS: readonly string[] = ["claude", "gemini", "openai"];

export function supportsCliAccount(provider: ApiKeyProvider): provider is CliAccountProvider {
    return CLI_PROVIDERS.includes(provider);
}

/**
 * "Use my CLI account": run a provider on the Claude Code, Codex or Gemini
 * command-line tool the person is already signed in to, instead of an API key.
 * Mike never receives their login; the tool keeps it. Shown only where the
 * server allows it (the desktop app and local installs).
 */
export function CliAccountSection({ provider }: { provider: CliAccountProvider }) {
    const { reloadProfile } = useUserProfile();
    const [status, setStatus] = useState<CliAccountStatus | null>(null);
    const [allowed, setAllowed] = useState<boolean | null>(null);
    const [busy, setBusy] = useState<"login" | "connect" | null>(null);
    const [message, setMessage] = useState<string | null>(null);

    const load = useCallback(async () => {
        try {
            const response = await getCliAccounts();
            setAllowed(response.allowed);
            setStatus(response.accounts.find((a) => a.provider === provider) ?? null);
        } catch {
            setAllowed(false);
        }
    }, [provider]);

    useEffect(() => {
        void load();
    }, [load]);

    if (allowed !== true || !status) return null;

    const connect = async () => {
        setBusy("connect");
        setMessage(null);
        try {
            await connectCliAccount(provider);
            await reloadProfile();
            notifySuccess(`${status.product} connected`);
        } catch (error) {
            notifyError(error, { action: `connect ${status.product}` });
        } finally {
            setBusy(null);
        }
    };

    const login = async () => {
        setBusy("login");
        setMessage("Finish signing in in the browser window that opened…");
        try {
            const result = await loginCliAccount(provider);
            setStatus(result.status);
            setMessage(result.ok ? null : result.detail);
            if (result.ok && result.status.loggedIn) await connect();
        } catch (error) {
            setMessage(null);
            notifyError(error, { action: `sign in to ${status.product}` });
        } finally {
            setBusy((current) => (current === "login" ? null : current));
        }
    };

    return (
        <div className="space-y-2 rounded-xl border border-gray-200 p-3">
            <p className="text-sm font-medium text-gray-700">Use my CLI account</p>
            <SettingsDescription>
                {status.product}. Mike runs the tool you already signed in to, so you use your
                subscription instead of an API key. Mike never sees your login. Chat only: document
                tools and web search are not available in this mode.
            </SettingsDescription>
            {!status.installed ? (
                <SettingsDescription>
                    Not installed. Run <code>{status.install}</code>, then reopen this window.
                </SettingsDescription>
            ) : status.loggedIn ? (
                <div className="flex items-center justify-between gap-3">
                    <p className="min-w-0 truncate text-xs text-gray-500">
                        Signed in{status.account ? `: ${status.account}` : ""}
                    </p>
                    <PillButtonUI
                        tone="blue"
                        size="sm"
                        disabled={busy !== null}
                        onClick={() => void connect()}
                    >
                        {busy === "connect" ? "Connecting…" : "Use this account"}
                    </PillButtonUI>
                </div>
            ) : status.canStartLogin ? (
                <div className="flex items-center justify-between gap-3">
                    <p className="min-w-0 text-xs text-gray-500">Not signed in.</p>
                    <PillButtonUI
                        tone="blue"
                        size="sm"
                        disabled={busy !== null}
                        onClick={() => void login()}
                    >
                        {busy === "login" ? "Waiting…" : "Sign in"}
                    </PillButtonUI>
                </div>
            ) : (
                <div className="flex items-center justify-between gap-3">
                    <p className="min-w-0 text-xs text-gray-500">
                        Not signed in. In a terminal run <code>{status.loginHint}</code>, then press Check.
                    </p>
                    <PillButtonUI tone="blue" size="sm" disabled={busy !== null} onClick={() => void load()}>
                        Check
                    </PillButtonUI>
                </div>
            )}
            {message && <p className="text-xs text-gray-500">{message}</p>}
        </div>
    );
}
