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

const CLI_PROVIDERS: readonly string[] = ["claude"];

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

    const authLabel =
        status.authType === "subscription"
            ? "Signed in with subscription"
            : status.authType === "api_key"
              ? "Signed in with API key (not subscription)"
              : "Signed in";

    return (
        <div className="space-y-2 rounded-xl border border-gray-200 p-3">
            <p className="text-sm font-medium text-gray-700">Use my CLI account</p>
            <SettingsDescription>
                {status.product}. Mike runs the official CLI tool you signed in to without reading
                or storing your credentials.
            </SettingsDescription>
            <SettingsDescription>
                <strong>Full Mike tools enabled:</strong> chat, document reading &amp; editing,
                tabular reviews, playbooks, trusted-website web search (via Tavily, Brave, DeepSeek,
                or DuckDuckGo), citations, and memory updates. Built-in CLI shell/filesystem tools
                and external MCP servers stay disabled. Token usage is recorded when reported by
                Claude CLI (unavailable otherwise); subscription quota remaining is not estimated.
            </SettingsDescription>
            {status.inheritedApiKeyEnv && (
                <p className="text-xs text-amber-700 dark:text-amber-400">
                    Host environment variable <code>{status.inheritedApiKeyEnv}</code> is ignored in
                    CLI mode so your CLI login is used.
                </p>
            )}
            {!status.installed ? (
                <SettingsDescription>
                    Not installed. Run <code>{status.install}</code>, then reopen this window.
                </SettingsDescription>
            ) : status.loggedIn ? (
                <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-3">
                        <p className="min-w-0 truncate text-xs text-gray-500">
                            {authLabel}
                            {status.account ? `: ${status.account}` : ""}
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
                    {status.detail && (
                        <p className="text-xs text-amber-700 dark:text-amber-400">
                            {status.detail}
                        </p>
                    )}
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
