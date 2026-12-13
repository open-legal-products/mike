import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDesktopBackend } from "../desktop";
import type { TokenUsage } from "../llm/types";
import {
    CLI_ACCOUNT_CAPABILITIES,
    CLI_ACCOUNT_INFO,
    CLI_ACCOUNT_PROVIDERS,
    type CliAccountProvider,
    type CliAccountStatus,
    type CliAuthType,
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

/**
 * API-key environment variables stripped from CLI child processes so an
 * inherited shell key cannot silently switch a subscription CLI into
 * pay-per-token API billing.
 */
const PROVIDER_API_KEY_ENVS: Record<CliAccountProvider, readonly string[]> = {
    claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_API_KEY"],
    openai: ["OPENAI_API_KEY"],
    gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
};

const ALL_STRIPPED_API_KEY_ENVS: readonly string[] = [
    ...PROVIDER_API_KEY_ENVS.claude,
    ...PROVIDER_API_KEY_ENVS.openai,
    ...PROVIDER_API_KEY_ENVS.gemini,
];

export function inheritedApiKeyEnvFor(
    provider: CliAccountProvider,
    env: NodeJS.ProcessEnv = process.env,
): string | null {
    return (
        PROVIDER_API_KEY_ENVS[provider].find((name) => !!env[name]?.trim()) ??
        null
    );
}

export function sanitizedCliEnv(
    extra: Record<string, string> = {},
    baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...baseEnv };
    for (const key of ALL_STRIPPED_API_KEY_ENVS) {
        delete env[key];
    }
    return {
        ...env,
        NO_COLOR: "1",
        FORCE_COLOR: "0",
        CI: "1",
        ...extra,
    };
}

/**
 * Quotes one constant or validated argument for cmd.exe, which only receives a
 * single command line. Empty strings MUST become `""` so flags like
 * `--tools ""` and `--setting-sources ""` pass an empty value instead of
 * consuming the next flag as their argument.
 */
export function quoteWinArg(arg: string): string {
    if (arg === "") return '""';
    return /^[A-Za-z0-9_\-.:=/\\{}]+$/.test(arg)
        ? arg
        : `"${arg.replace(/"/g, '\\"')}"`;
}

type Captured = {
    code: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    aborted: boolean;
    missing: boolean;
};

/**
 * Runs `command` with fixed arguments. On Windows the npm shims are .cmd/.ps1
 * files, which only start through a shell; every argument is a constant or a
 * validated model id, and the prompt goes in on stdin, never on the command line.
 */
function spawnCli(
    command: string,
    args: string[],
    options: {
        cwd?: string;
        signal?: AbortSignal;
        timeoutMs: number;
        stdin?: string;
        extraEnv?: Record<string, string>;
    },
): Promise<Captured> {
    return new Promise((resolve) => {
        if (options.signal?.aborted) {
            resolve({
                code: null,
                stdout: "",
                stderr: "",
                timedOut: false,
                aborted: true,
                missing: false,
            });
            return;
        }
        const env = sanitizedCliEnv(options.extraEnv);
        let child: ChildProcess;
        try {
            child = IS_WINDOWS
                ? spawn([quoteWinArg(command), ...args.map(quoteWinArg)].join(" "), {
                      cwd: options.cwd,
                      shell: true,
                      windowsHide: true,
                      stdio: ["pipe", "pipe", "pipe"],
                      env,
                  })
                : spawn(command, args, {
                      cwd: options.cwd,
                      windowsHide: true,
                      detached: true,
                      stdio: ["pipe", "pipe", "pipe"],
                      env,
                  });
        } catch {
            resolve({
                code: null,
                stdout: "",
                stderr: "",
                timedOut: false,
                aborted: false,
                missing: true,
            });
            return;
        }
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let aborted = false;
        let missing = false;
        let settled = false;
        let killTimer: ReturnType<typeof setTimeout> | null = null;
        const finish = (code: number | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (killTimer) clearTimeout(killTimer);
            options.signal?.removeEventListener("abort", onAbort);
            resolve({ code, stdout, stderr, timedOut, aborted, missing });
        };
        const kill = () => {
            if (child.pid === undefined) return;
            try {
                if (IS_WINDOWS) {
                    const killer = spawn(
                        "taskkill",
                        ["/pid", String(child.pid), "/t", "/f"],
                        { windowsHide: true, stdio: "ignore" },
                    );
                    killer.unref();
                } else {
                    try {
                        process.kill(-child.pid, "SIGTERM");
                    } catch {
                        child.kill("SIGTERM");
                    }
                    killTimer = setTimeout(() => {
                        try {
                            process.kill(-child.pid!, "SIGKILL");
                        } catch {
                            child.kill("SIGKILL");
                        }
                    }, 1_500);
                    killTimer.unref?.();
                }
            } catch {
                // Already gone.
            }
        };
        const onAbort = () => {
            aborted = true;
            kill();
        };
        const timer = setTimeout(() => {
            timedOut = true;
            kill();
        }, options.timeoutMs);
        timer.unref?.();
        options.signal?.addEventListener("abort", onAbort, { once: true });

        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
            if (stdout.length < OUTPUT_LIMIT_BYTES) stdout += chunk;
        });
        child.stderr?.on("data", (chunk: string) => {
            if (stderr.length < OUTPUT_LIMIT_BYTES) stderr += chunk;
        });
        child.on("error", (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") missing = true;
            finish(null);
        });
        child.on("close", (code) => {
            if (
                IS_WINDOWS &&
                code === 1 &&
                /is not recognized as an internal or external command/i.test(stderr)
            ) {
                missing = true;
            }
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

export function classifyClaudeAuthStatus(rawStdout: string): {
    loggedIn: boolean;
    authType: CliAuthType;
    account: string | null;
    detail: string | null;
} {
    try {
        const parsed = JSON.parse(rawStdout) as {
            loggedIn?: unknown;
            authMethod?: unknown;
            email?: unknown;
            subscriptionType?: unknown;
        };
        const loggedIn = parsed.loggedIn === true;
        const method =
            typeof parsed.authMethod === "string"
                ? parsed.authMethod.trim().toLowerCase()
                : "";
        let authType: CliAuthType = "unknown";
        if (loggedIn) {
            if (method === "claude.ai" || method === "oauth") {
                authType = "subscription";
            } else if (method.includes("api") || method === "apikey") {
                authType = "api_key";
            }
        }
        const parts = [parsed.email, parsed.subscriptionType, parsed.authMethod].filter(
            (v): v is string => typeof v === "string" && !!v.trim(),
        );
        return {
            loggedIn,
            authType,
            account: parts.length ? parts.join(" · ") : null,
            detail:
                loggedIn && authType === "api_key"
                    ? "Claude CLI is authenticated with an API key, not a Claude subscription."
                    : null,
        };
    } catch {
        return {
            loggedIn: false,
            authType: "unknown",
            account: null,
            detail: plain(rawStdout).slice(0, 200) || null,
        };
    }
}

export function classifyCodexAuthStatus(
    code: number | null,
    stdout: string,
    stderr: string,
): {
    loggedIn: boolean;
    authType: CliAuthType;
    account: string | null;
    detail: string | null;
} {
    const text = plain(`${stdout}\n${stderr}`);
    const loggedIn = code === 0 && /logged in/i.test(text);
    if (!loggedIn) {
        return {
            loggedIn: false,
            authType: "unknown",
            account: null,
            detail: text.slice(0, 200) || null,
        };
    }
    const line = text.split("\n")[0]?.trim() ?? "";
    const isApiKey = /api\s*key/i.test(text);
    const isChatGpt = /chatgpt/i.test(text);
    const authType: CliAuthType = isApiKey
        ? "api_key"
        : isChatGpt
          ? "subscription"
          : "unknown";
    const account = line.replace(/^logged in (using )?/i, "").trim() || null;
    return {
        loggedIn: true,
        authType,
        account,
        detail:
            authType === "api_key"
                ? "Codex CLI is authenticated with an OpenAI API key, not a ChatGPT subscription."
                : null,
    };
}

export function classifyGeminiAuthFiles(geminiDir: string): {
    loggedIn: boolean;
    authType: CliAuthType;
    account: string | null;
    detail: string | null;
} {
    // Only inspect existence of oauth_creds.json and non-secret selectedType in
    // settings.json; never read OAuth tokens or treat GEMINI_API_KEY as a subscription.
    let selectedType = "";
    try {
        const raw = fs.readFileSync(path.join(geminiDir, "settings.json"), "utf8");
        const parsed = JSON.parse(raw) as {
            security?: { auth?: { selectedType?: unknown } };
            selectedAuthType?: unknown;
        };
        const candidate =
            parsed?.security?.auth?.selectedType ?? parsed?.selectedAuthType;
        if (typeof candidate === "string") selectedType = candidate.trim().toLowerCase();
    } catch {
        // settings.json optional.
    }
    if (selectedType === "gemini-api-key" || selectedType === "vertex-ai") {
        return {
            loggedIn: true,
            authType: "api_key",
            account: selectedType,
            detail: "Gemini CLI is configured with an API key, not a Google account login.",
        };
    }
    const hasOauth = fs.existsSync(path.join(geminiDir, "oauth_creds.json"));
    if (hasOauth) {
        return {
            loggedIn: true,
            authType: "subscription",
            account: "Google account",
            detail: null,
        };
    }
    return {
        loggedIn: false,
        authType: "unknown",
        account: null,
        detail: null,
    };
}

async function claudeStatus(command: string): Promise<
    Pick<CliAccountStatus, "installed" | "loggedIn" | "authType" | "account" | "detail">
> {
    const result = await spawnCli(command, ["auth", "status"], {
        timeoutMs: STATUS_TIMEOUT_MS,
    });
    if (result.missing) {
        return { installed: false, loggedIn: false, authType: "unknown", account: null, detail: null };
    }
    return { installed: true, ...classifyClaudeAuthStatus(result.stdout || result.stderr) };
}

async function codexStatus(command: string): Promise<
    Pick<CliAccountStatus, "installed" | "loggedIn" | "authType" | "account" | "detail">
> {
    const result = await spawnCli(command, ["login", "status"], {
        timeoutMs: STATUS_TIMEOUT_MS,
    });
    if (result.missing) {
        return { installed: false, loggedIn: false, authType: "unknown", account: null, detail: null };
    }
    return { installed: true, ...classifyCodexAuthStatus(result.code, result.stdout, result.stderr) };
}

async function geminiStatus(command: string): Promise<
    Pick<CliAccountStatus, "installed" | "loggedIn" | "authType" | "account" | "detail">
> {
    const version = await spawnCli(command, ["--version"], {
        timeoutMs: STATUS_TIMEOUT_MS,
    });
    if (version.missing) {
        return { installed: false, loggedIn: false, authType: "unknown", account: null, detail: null };
    }
    const dir = path.join(
        process.env.MIKE_CLI_HOME_DIR?.trim() || os.homedir(),
        ".gemini",
    );
    return { installed: true, ...classifyGeminiAuthFiles(dir) };
}

export async function getCliAccountStatus(
    provider: CliAccountProvider,
    options?: { commandOverride?: string },
): Promise<CliAccountStatus> {
    const info = CLI_ACCOUNT_INFO[provider];
    const command = options?.commandOverride ?? info.command;
    const base = {
        provider,
        command: info.command,
        product: info.product,
        install: info.install,
        loginHint: info.loginHint,
        canStartLogin: provider !== "gemini",
        inheritedApiKeyEnv: inheritedApiKeyEnvFor(provider),
        capabilities: CLI_ACCOUNT_CAPABILITIES,
    };
    if (!cliAccountsAllowed()) {
        return {
            ...base,
            installed: false,
            loggedIn: false,
            authType: "unknown",
            account: null,
            detail: "CLI accounts are turned off on this server.",
        };
    }
    const probe =
        provider === "claude"
            ? claudeStatus
            : provider === "openai"
              ? codexStatus
              : geminiStatus;
    return { ...base, ...(await probe(command)) };
}

export async function getAllCliAccountStatuses(): Promise<{
    allowed: boolean;
    accounts: CliAccountStatus[];
}> {
    return {
        allowed: cliAccountsAllowed(),
        accounts: await Promise.all(
            CLI_ACCOUNT_PROVIDERS.map((provider) => getCliAccountStatus(provider)),
        ),
    };
}

/**
 * Opens the CLI's own sign-in (it launches the browser itself) and waits for
 * it to finish. The Gemini CLI can only sign in from its interactive screen.
 */
export async function startCliLogin(
    provider: CliAccountProvider,
    signal?: AbortSignal,
): Promise<{ ok: boolean; detail: string }> {
    if (!cliAccountsAllowed()) {
        return { ok: false, detail: "CLI accounts are turned off on this server." };
    }
    if (provider === "gemini") {
        return {
            ok: false,
            detail: "Open a terminal, run `gemini`, choose “Login with Google”, then come back and press Connect.",
        };
    }
    const args = provider === "claude" ? ["auth", "login"] : ["login"];
    const result = await spawnCli(CLI_ACCOUNT_INFO[provider].command, args, {
        timeoutMs: 5 * 60_000,
        signal,
    });
    if (result.missing) {
        return {
            ok: false,
            detail: `${CLI_ACCOUNT_INFO[provider].command} is not installed. Install it with: ${CLI_ACCOUNT_INFO[provider].install}`,
        };
    }
    if (result.timedOut) return { ok: false, detail: "Sign-in timed out. Try again." };
    return result.code === 0
        ? { ok: true, detail: "Signed in." }
        : {
              ok: false,
              detail:
                  plain(result.stderr || result.stdout).slice(0, 300) ||
                  "Sign-in did not complete.",
          };
}

export type CliRunParams = {
    provider: CliAccountProvider;
    model: string;
    prompt: string;
    signal?: AbortSignal;
    onText?: (chunk: string) => void;
    /** Optional per-call timeout override (primarily for tests). */
    timeoutMs?: number;
    /** Optional executable override (primarily for mock CLI tests). */
    commandOverride?: string;
};

export type CliRunResult = {
    text: string;
    /** Structured token usage reported by the CLI, or null when unavailable. */
    usage: TokenUsage | null;
};

export class CliAccountError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "CliAccountError";
    }
}

export function buildCliArgs(params: {
    provider: CliAccountProvider;
    model: string;
    emptyMcpPath: string;
    outputFile: string;
}): string[] {
    const withModel = SAFE_MODEL.test(params.model);
    if (params.provider === "claude") {
        // Explicitly disable all built-in tools, all MCP servers, all user/project
        // settings/hooks, slash commands, and session persistence while keeping
        // official ~/.claude auth intact.
        return [
            "-p",
            "--output-format",
            "json",
            "--tools",
            "",
            "--strict-mcp-config",
            "--mcp-config",
            params.emptyMcpPath,
            "--setting-sources",
            "",
            "--disable-slash-commands",
            "--no-session-persistence",
            ...(withModel ? ["--model", params.model] : []),
        ];
    }
    if (params.provider === "openai") {
        // Explicitly disable shell, patch, web search, multi-agent, and all MCP
        // servers, and emit structured JSONL so token usage can be extracted.
        return [
            "exec",
            "--skip-git-repo-check",
            "--sandbox",
            "read-only",
            "--ephemeral",
            "--json",
            "--color",
            "never",
            "-c",
            'approval_policy="never"',
            "-c",
            'web_search="disabled"',
            "-c",
            "mcp_servers={}",
            "-c",
            "features.shell_tool=false",
            "-c",
            "features.unified_exec=false",
            "-c",
            "features.apply_patch_freeform=false",
            "-c",
            "features.web_search_request=false",
            "-c",
            "features.multi_agent=false",
            "--output-last-message",
            params.outputFile,
            ...(withModel ? ["-m", params.model] : []),
            "-",
        ];
    }
    // Gemini: lock down tools & MCP via system settings + empty extensions/MCP
    // lists, and emit structured JSON for response text + token stats.
    return [
        "-p",
        "Respond to the message provided on stdin.",
        "-o",
        "json",
        "--approval-mode",
        "plan",
        "--skip-trust",
        "--extensions",
        "",
        "--allowed-mcp-server-names",
        "",
        ...(withModel ? ["-m", params.model] : []),
    ];
}

function finiteNumber(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? value
        : null;
}

export function parseCliStructuredOutput(
    provider: CliAccountProvider,
    stdout: string,
    fallbackText = "",
): CliRunResult {
    const trimmed = stdout.trim();
    if (provider === "claude") {
        try {
            const parsed = JSON.parse(trimmed) as {
                result?: unknown;
                usage?: Record<string, unknown>;
            };
            const text =
                typeof parsed.result === "string"
                    ? parsed.result.trim()
                    : fallbackText.trim();
            const u = parsed.usage;
            const input = finiteNumber(u?.input_tokens);
            const output = finiteNumber(u?.output_tokens);
            const cacheRead = finiteNumber(u?.cache_read_input_tokens) ?? 0;
            const cacheWrite = finiteNumber(u?.cache_creation_input_tokens) ?? 0;
            const usage: TokenUsage | null =
                input !== null && output !== null
                    ? {
                          inputTokens: input + cacheRead + cacheWrite,
                          outputTokens: output,
                          ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
                          ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
                      }
                    : null;
            return { text, usage };
        } catch {
            return { text: trimmed || fallbackText.trim(), usage: null };
        }
    }

    if (provider === "openai") {
        let lastText = fallbackText.trim();
        let usage: TokenUsage | null = null;
        for (const rawLine of trimmed.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line.startsWith("{")) continue;
            try {
                const event = JSON.parse(line) as {
                    type?: unknown;
                    item?: { type?: unknown; text?: unknown };
                    usage?: Record<string, unknown>;
                };
                if (
                    event.type === "item.completed" &&
                    event.item?.type === "agent_message" &&
                    typeof event.item.text === "string" &&
                    event.item.text.trim()
                ) {
                    lastText = event.item.text.trim();
                }
                if (event.type === "turn.completed" && event.usage) {
                    const input = finiteNumber(event.usage.input_tokens);
                    const output = finiteNumber(event.usage.output_tokens);
                    const cached = finiteNumber(event.usage.cached_input_tokens) ?? 0;
                    if (input !== null && output !== null) {
                        usage = {
                            inputTokens: input,
                            outputTokens: output,
                            ...(cached > 0 ? { cacheReadTokens: cached } : {}),
                        };
                    }
                }
            } catch {
                // Ignore non-JSON log lines.
            }
        }
        return { text: lastText, usage };
    }

    // Gemini `-o json`
    try {
        const parsed = JSON.parse(trimmed) as {
            response?: unknown;
            stats?: { models?: Record<string, { tokens?: Record<string, unknown> }> };
        };
        const text =
            typeof parsed.response === "string"
                ? parsed.response.trim()
                : fallbackText.trim();
        let inputTotal = 0;
        let outputTotal = 0;
        let cachedTotal = 0;
        let foundTokens = false;
        const models = parsed.stats?.models;
        if (models && typeof models === "object") {
            for (const entry of Object.values(models)) {
                const t = entry?.tokens;
                const prompt = finiteNumber(t?.prompt ?? t?.input);
                const candidates = finiteNumber(t?.candidates ?? t?.output);
                const cached = finiteNumber(t?.cached) ?? 0;
                if (prompt !== null && candidates !== null) {
                    foundTokens = true;
                    inputTotal += prompt;
                    outputTotal += candidates;
                    cachedTotal += cached;
                }
            }
        }
        return {
            text,
            usage: foundTokens
                ? {
                      inputTokens: inputTotal,
                      outputTokens: outputTotal,
                      ...(cachedTotal > 0 ? { cacheReadTokens: cachedTotal } : {}),
                  }
                : null,
        };
    } catch {
        return { text: trimmed || fallbackText.trim(), usage: null };
    }
}

/**
 * One reply from the signed-in CLI in chat-only mode. Tools, MCP servers,
 * extensions, and inherited API-key environment variables are explicitly
 * disabled per provider.
 */
export async function runCliAccount(params: CliRunParams): Promise<CliRunResult> {
    if (!cliAccountsAllowed()) {
        throw new CliAccountError(
            "CLI accounts are turned off on this server. Add an API key in Settings → API Keys instead.",
        );
    }
    const info = CLI_ACCOUNT_INFO[params.provider];
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mike-cli-"));
    const emptyMcpPath = path.join(workDir, "empty-mcp.json");
    const geminiSettingsPath = path.join(workDir, "gemini-system-settings.json");
    const outputFile = path.join(workDir, "last-message.txt");

    try {
        await Promise.all([
            fsp.writeFile(emptyMcpPath, JSON.stringify({ mcpServers: {} }), "utf8"),
            fsp.writeFile(
                geminiSettingsPath,
                JSON.stringify({
                    tools: { exclude: ["*"] },
                    mcp: { allowed: [] },
                }),
                "utf8",
            ),
        ]);

        const args = buildCliArgs({
            provider: params.provider,
            model: params.model,
            emptyMcpPath,
            outputFile,
        });
        const extraEnv: Record<string, string> =
            params.provider === "gemini"
                ? { GEMINI_CLI_SYSTEM_SETTINGS_PATH: geminiSettingsPath }
                : {};

        const result = await spawnCli(
            params.commandOverride ?? info.command,
            args,
            {
                cwd: workDir,
                signal: params.signal,
                timeoutMs: params.timeoutMs ?? RUN_TIMEOUT_MS,
                stdin: params.prompt,
                extraEnv,
            },
        );
        if (result.aborted || params.signal?.aborted) {
            throw new CliAccountError("The request was stopped.");
        }
        if (result.missing) {
            throw new CliAccountError(
                `${info.command} is not installed. Install it with: ${info.install}`,
            );
        }
        if (result.timedOut) {
            throw new CliAccountError(`${info.product} took too long to answer.`);
        }
        if (result.code !== 0) {
            const raw = plain(result.stderr || result.stdout);
            if (/IneligibleTierError|no longer supported for Gemini Code Assist/i.test(raw)) {
                throw new CliAccountError(
                    "Google no longer allows the Gemini CLI for personal accounts, so this account cannot be used here. Add a Gemini API key in Settings → API Keys instead.",
                );
            }
            const reason = raw.split("\n").slice(-4).join(" ").slice(0, 300);
            throw new CliAccountError(
                `${info.product} could not answer${reason ? `: ${reason}` : "."} If you are signed out, sign in again in Settings → API Keys.`,
            );
        }

        const fileFallback =
            params.provider === "openai"
                ? await fsp.readFile(outputFile, "utf8").catch(() => "")
                : "";
        const parsed = parseCliStructuredOutput(
            params.provider,
            result.stdout,
            fileFallback,
        );
        if (parsed.text) params.onText?.(parsed.text);
        return parsed;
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
                params.messages
                    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
                    .join("\n\n") +
                "\n\nReply as the Assistant to the last User message.",
        );
    }
    return parts.join("\n\n");
}
