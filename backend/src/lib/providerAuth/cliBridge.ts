import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDesktopBackend } from "../desktop";
import {
    CLI_ACCOUNT_INFO,
    CLI_ACCOUNT_PROVIDERS,
    type CliAccountProvider,
    type CliAccountStatus,
} from "./types";

/**
 * The CLI bridge runs programs on the machine the backend runs on, as the user
 * running the backend. That is right for the desktop app and for someone
 * running Mike for themselves, and wrong for a shared server: there it would
 * let every user spend the operator's subscription. So it is on for the
 * desktop and for development, and off in production unless the operator
 * opts in with ALLOW_LOCAL_CLI_ACCOUNTS=true.
 */
export function cliAccountsAllowed(): boolean {
    const flag = process.env.ALLOW_LOCAL_CLI_ACCOUNTS?.trim().toLowerCase();
    if (flag === "false") return false;
    if (flag === "true") return true;
    return isDesktopBackend() || process.env.NODE_ENV !== "production";
}

const IS_WINDOWS = process.platform === "win32";
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const STATUS_TIMEOUT_MS = 15_000;
const RUN_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024;

type Captured = { code: number | null; stdout: string; stderr: string; timedOut: boolean; missing: boolean };

/** Quotes one constant or validated argument for cmd.exe, which only gets a single command line. */
function quoteArg(arg: string): string {
    return /^[A-Za-z0-9_\-.:=/\\]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`;
}

/**
 * Runs `command` with fixed arguments. On Windows the npm shims are .cmd/.ps1
 * files, which only start through a shell; every argument is a constant or a
 * validated model id, and the prompt goes in on stdin, never on the command line.
 */
function spawnCli(
    command: string,
    args: string[],
    options: { cwd?: string; signal?: AbortSignal; timeoutMs: number; onStdout?: (chunk: string) => void; stdin?: string },
): Promise<Captured> {
    return new Promise((resolve) => {
        let child: ChildProcess;
        try {
            child = IS_WINDOWS
                ? spawn([command, ...args.map(quoteArg)].join(" "), {
                      cwd: options.cwd,
                      shell: true,
                      windowsHide: true,
                      stdio: ["pipe", "pipe", "pipe"],
                      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "1" },
                  })
                : spawn(command, args, {
                      cwd: options.cwd,
                      windowsHide: true,
                      stdio: ["pipe", "pipe", "pipe"],
                      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "1" },
                  });
        } catch {
            resolve({ code: null, stdout: "", stderr: "", timedOut: false, missing: true });
            return;
        }
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let missing = false;
        let settled = false;
        const finish = (code: number | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener("abort", onAbort);
            resolve({ code, stdout, stderr, timedOut, missing });
        };
        const kill = () => {
            if (child.pid === undefined) return;
            try {
                if (IS_WINDOWS) spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true });
                else child.kill("SIGTERM");
            } catch {
                // Already gone.
            }
        };
        const onAbort = () => kill();
        const timer = setTimeout(() => {
            timedOut = true;
            kill();
        }, options.timeoutMs);
        options.signal?.addEventListener("abort", onAbort, { once: true });
        if (options.signal?.aborted) kill();

        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
            if (stdout.length < OUTPUT_LIMIT_BYTES) stdout += chunk;
            options.onStdout?.(chunk);
        });
        child.stderr?.on("data", (chunk: string) => {
            if (stderr.length < OUTPUT_LIMIT_BYTES) stderr += chunk;
        });
        child.on("error", (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") missing = true;
            finish(null);
        });
        child.on("close", (code) => {
            // `cmd.exe` answers 1 and prints this when the program is not installed.
            if (IS_WINDOWS && code === 1 && /is not recognized as an internal or external command/i.test(stderr)) missing = true;
            finish(code);
        });
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(options.stdin ?? "");
    });
}

function plain(text: string): string {
    // eslint-disable-next-line no-control-regex
    return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").trim();
}

async function claudeStatus(): Promise<Pick<CliAccountStatus, "installed" | "loggedIn" | "account" | "detail">> {
    const result = await spawnCli("claude", ["auth", "status"], { timeoutMs: STATUS_TIMEOUT_MS });
    if (result.missing) return { installed: false, loggedIn: false, account: null, detail: null };
    try {
        const parsed = JSON.parse(result.stdout) as { loggedIn?: unknown; authMethod?: unknown; email?: unknown; subscriptionType?: unknown };
        const loggedIn = parsed.loggedIn === true;
        const parts = [parsed.email, parsed.subscriptionType, parsed.authMethod].filter((v): v is string => typeof v === "string" && !!v);
        return { installed: true, loggedIn, account: parts.length ? parts.join(" · ") : null, detail: null };
    } catch {
        return { installed: true, loggedIn: false, account: null, detail: plain(result.stdout || result.stderr).slice(0, 200) || null };
    }
}

async function codexStatus(): Promise<Pick<CliAccountStatus, "installed" | "loggedIn" | "account" | "detail">> {
    const result = await spawnCli("codex", ["login", "status"], { timeoutMs: STATUS_TIMEOUT_MS });
    if (result.missing) return { installed: false, loggedIn: false, account: null, detail: null };
    // Codex prints its answer on stderr.
    const text = plain(`${result.stdout}\n${result.stderr}`);
    const loggedIn = result.code === 0 && /logged in/i.test(text);
    return { installed: true, loggedIn, account: loggedIn ? text.replace(/^logged in (using )?/i, "").split("\n")[0].trim() || null : null, detail: loggedIn ? null : text.slice(0, 200) || null };
}

async function geminiStatus(): Promise<Pick<CliAccountStatus, "installed" | "loggedIn" | "account" | "detail">> {
    const version = await spawnCli("gemini", ["--version"], { timeoutMs: STATUS_TIMEOUT_MS });
    if (version.missing) return { installed: false, loggedIn: false, account: null, detail: null };
    // The Gemini CLI has no status command. Whether it has a saved Google
    // login is read from the existence of its own login file; the file is
    // never opened, so no token is ever read by Mike.
    const dir = path.join(process.env.MIKE_CLI_HOME_DIR?.trim() || os.homedir(), ".gemini");
    const loggedIn = fs.existsSync(path.join(dir, "oauth_creds.json")) || !!process.env.GEMINI_API_KEY;
    return { installed: true, loggedIn, account: loggedIn ? "Google account" : null, detail: null };
}

export async function getCliAccountStatus(provider: CliAccountProvider): Promise<CliAccountStatus> {
    const info = CLI_ACCOUNT_INFO[provider];
    const base = {
        provider,
        command: info.command,
        product: info.product,
        install: info.install,
        loginHint: info.loginHint,
        canStartLogin: provider !== "gemini",
    };
    if (!cliAccountsAllowed()) {
        return { ...base, installed: false, loggedIn: false, account: null, detail: "CLI accounts are turned off on this server." };
    }
    const probe = provider === "claude" ? claudeStatus : provider === "openai" ? codexStatus : geminiStatus;
    return { ...base, ...(await probe()) };
}

export async function getAllCliAccountStatuses(): Promise<{ allowed: boolean; accounts: CliAccountStatus[] }> {
    return {
        allowed: cliAccountsAllowed(),
        accounts: await Promise.all(CLI_ACCOUNT_PROVIDERS.map((provider) => getCliAccountStatus(provider))),
    };
}

/**
 * Opens the CLI's own sign-in (it launches the browser itself) and waits for
 * it to finish. The Gemini CLI can only sign in from its interactive screen.
 */
export async function startCliLogin(provider: CliAccountProvider, signal?: AbortSignal): Promise<{ ok: boolean; detail: string }> {
    if (!cliAccountsAllowed()) return { ok: false, detail: "CLI accounts are turned off on this server." };
    if (provider === "gemini") {
        return { ok: false, detail: "Open a terminal, run `gemini`, choose “Login with Google”, then come back and press Connect." };
    }
    const args = provider === "claude" ? ["auth", "login"] : ["login"];
    const result = await spawnCli(CLI_ACCOUNT_INFO[provider].command, args, { timeoutMs: 5 * 60_000, signal });
    if (result.missing) return { ok: false, detail: `${CLI_ACCOUNT_INFO[provider].command} is not installed. Install it with: ${CLI_ACCOUNT_INFO[provider].install}` };
    if (result.timedOut) return { ok: false, detail: "Sign-in timed out. Try again." };
    return result.code === 0
        ? { ok: true, detail: "Signed in." }
        : { ok: false, detail: plain(result.stderr || result.stdout).slice(0, 300) || "Sign-in did not complete." };
}

export type CliRunParams = {
    provider: CliAccountProvider;
    model: string;
    prompt: string;
    signal?: AbortSignal;
    onText?: (chunk: string) => void;
};

export class CliAccountError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "CliAccountError";
    }
}

function argsFor(provider: CliAccountProvider, model: string, outputFile: string): string[] {
    const withModel = SAFE_MODEL.test(model);
    if (provider === "claude") {
        // Print mode denies every tool that needs permission, and none is allowed.
        return ["-p", "--output-format", "text", ...(withModel ? ["--model", model] : [])];
    }
    if (provider === "openai") {
        return [
            "exec", "--skip-git-repo-check", "--sandbox", "read-only", "--ephemeral",
            "--color", "never", "--output-last-message", outputFile,
            ...(withModel ? ["-m", model] : []), "-",
        ];
    }
    return ["-p", "Respond to the message provided on stdin.", "-o", "text", "--approval-mode", "plan", "--skip-trust", ...(withModel ? ["-m", model] : [])];
}

/**
 * One reply from the signed-in CLI. The prompt goes in on stdin, the CLI runs
 * in an empty temporary folder with no write access, and Mike's own tools are
 * not offered to it.
 */
export async function runCliAccount(params: CliRunParams): Promise<string> {
    if (!cliAccountsAllowed()) throw new CliAccountError("CLI accounts are turned off on this server. Add an API key in Settings → API Keys instead.");
    const info = CLI_ACCOUNT_INFO[params.provider];
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mike-cli-"));
    const outputFile = path.join(workDir, "last-message.txt");
    try {
        const streamed: string[] = [];
        const result = await spawnCli(info.command, argsFor(params.provider, params.model, outputFile), {
            cwd: workDir,
            signal: params.signal,
            timeoutMs: RUN_TIMEOUT_MS,
            stdin: params.prompt,
            onStdout: params.provider === "openai" ? undefined : (chunk) => {
                streamed.push(chunk);
                params.onText?.(chunk);
            },
        });
        if (params.signal?.aborted) throw new CliAccountError("The request was stopped.");
        if (result.missing) throw new CliAccountError(`${info.command} is not installed. Install it with: ${info.install}`);
        if (result.timedOut) throw new CliAccountError(`${info.product} took too long to answer.`);
        if (result.code !== 0) {
            const raw = plain(result.stderr || result.stdout);
            if (/IneligibleTierError|no longer supported for Gemini Code Assist/i.test(raw)) {
                throw new CliAccountError(
                    "Google no longer allows the Gemini CLI for personal accounts, so this account cannot be used here. Add a Gemini API key in Settings → API Keys instead.",
                );
            }
            const reason = raw.split("\n").slice(-4).join(" ").slice(0, 300);
            throw new CliAccountError(`${info.product} could not answer${reason ? `: ${reason}` : "."} If you are signed out, sign in again in Settings → API Keys.`);
        }
        if (params.provider === "openai") {
            const text = (await fsp.readFile(outputFile, "utf8").catch(() => result.stdout)).trim();
            if (text) params.onText?.(text);
            return text;
        }
        return streamed.join("").trim();
    } finally {
        void fsp.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
}

/** The conversation as one prompt: the CLI takes a single message, not a message list. */
export function cliPrompt(params: {
    systemPrompt?: string;
    messages: Array<{ role: "user" | "assistant"; content: string }>;
}): string {
    const parts: string[] = [];
    if (params.systemPrompt?.trim()) parts.push(`# Instructions\n${params.systemPrompt.trim()}`);
    parts.push(
        "# Note\nTools, file access and web search are not available in this mode. Answer from the conversation and any text provided in it.",
    );
    if (params.messages.length === 1 && params.messages[0].role === "user") {
        parts.push(`# Message\n${params.messages[0].content}`);
    } else {
        parts.push(
            "# Conversation\n" +
                params.messages.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n\n") +
                "\n\nReply as the Assistant to the last User message.",
        );
    }
    return parts.join("\n\n");
}
