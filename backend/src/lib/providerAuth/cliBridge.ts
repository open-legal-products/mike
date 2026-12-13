import { spawn, type ChildProcess } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDesktopBackend } from "../desktop";
import { streamChunkTimeouts, streamRunDeadlines } from "../runtimeConfig";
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
 * The CLI bridge runs `claude` on the machine the backend runs on, as the user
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
 * API-key environment variables stripped from Claude CLI child processes so an
 * inherited shell key cannot silently switch a Claude subscription into
 * pay-per-token API billing.
 */
const CLAUDE_API_KEY_ENVS: readonly string[] = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_API_KEY",
];

export function inheritedApiKeyEnvFor(
    _provider: CliAccountProvider,
    env: NodeJS.ProcessEnv = process.env,
): string | null {
    return CLAUDE_API_KEY_ENVS.find((name) => !!env[name]?.trim()) ?? null;
}

export function sanitizedCliEnv(
    extra: Record<string, string> = {},
    baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...baseEnv };
    for (const key of CLAUDE_API_KEY_ENVS) {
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
    if (/^[A-Za-z0-9_\-.:=/\\]+$/.test(arg)) return arg;
    // Escape backslashes before double quotes per Windows CommandLineToArgvW rules.
    const escaped = arg
        .replace(/(\\*)"/g, '$1$1\\"')
        .replace(/(\\+)$/, "$1$1");
    return `"${escaped}"`;
}

type Captured = {
    code: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    aborted: boolean;
    missing: boolean;
};

function resolveCliDeadlines(timeoutMsOverride?: number): {
    idleTimeoutMs: number;
    wallTimeoutMs: number;
} {
    if (timeoutMsOverride !== undefined) {
        return {
            idleTimeoutMs: timeoutMsOverride,
            wallTimeoutMs: timeoutMsOverride,
        };
    }
    const chunkMs = streamChunkTimeouts().chunkMs;
    const runIdleMs = streamRunDeadlines().idleMs;
    // Stay strictly below streamRuns' idle deadline so a truly silent CLI is
    // terminated cleanly by this bridge, while real progress events re-arm both.
    const idleTimeoutMs = Math.max(
        10_000,
        Math.min(chunkMs, Math.max(10_000, runIdleMs - 15_000)),
    );
    return {
        idleTimeoutMs,
        wallTimeoutMs: Math.max(idleTimeoutMs, RUN_TIMEOUT_MS),
    };
}

function isProgressJsonEvent(line: string): boolean {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return false;
    try {
        const parsed = JSON.parse(trimmed) as { type?: unknown };
        return (
            parsed.type === "stream_event" ||
            parsed.type === "assistant" ||
            parsed.type === "result" ||
            parsed.type === "content_block_delta"
        );
    } catch {
        return false;
    }
}

/**
 * Runs `command` with fixed arguments. On Windows the npm shims are .cmd/.ps1
 * files, which only start through a shell; every argument is a constant, a
 * validated model id, or our static JSON schema, and the prompt goes in on
 * stdin, never on the command line.
 */
function spawnCli(
    command: string,
    args: string[],
    options: {
        cwd?: string;
        signal?: AbortSignal;
        timeoutMs: number;
        idleTimeoutMs?: number;
        stdin?: string;
        extraEnv?: Record<string, string>;
        onActivity?: () => void;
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
        let lineBuffer = "";
        let timedOut = false;
        let aborted = false;
        let missing = false;
        let settled = false;
        let killTimer: ReturnType<typeof setTimeout> | null = null;
        let idleTimer: ReturnType<typeof setTimeout> | null = null;
        const finish = (code: number | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(wallTimer);
            if (idleTimer) clearTimeout(idleTimer);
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
        const wallTimer = setTimeout(() => {
            timedOut = true;
            kill();
        }, options.timeoutMs);
        wallTimer.unref?.();

        const idleMs = options.idleTimeoutMs ?? options.timeoutMs;
        const armIdleTimer = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
                timedOut = true;
                kill();
            }, idleMs);
            idleTimer.unref?.();
        };
        armIdleTimer();

        options.signal?.addEventListener("abort", onAbort, { once: true });

        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
            if (stdout.length < OUTPUT_LIMIT_BYTES) stdout += chunk;
            lineBuffer += chunk;
            const lines = lineBuffer.split(/\r?\n/);
            lineBuffer = lines.pop() ?? "";
            for (const line of lines) {
                if (isProgressJsonEvent(line)) {
                    armIdleTimer();
                    options.onActivity?.();
                }
            }
        });
        child.stderr?.on("data", (chunk: string) => {
            if (stderr.length < OUTPUT_LIMIT_BYTES) stderr += chunk;
        });
        child.on("error", (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") missing = true;
            finish(null);
        });
        child.on("close", (code) => {
            if (lineBuffer && isProgressJsonEvent(lineBuffer)) {
                options.onActivity?.();
            }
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
        canStartLogin: true,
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
    return { ...base, ...(await claudeStatus(command)) };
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

/** Opens Claude Code's own browser sign-in (`claude auth login`) and waits for it to finish. */
export async function startCliLogin(
    provider: CliAccountProvider,
    signal?: AbortSignal,
): Promise<{ ok: boolean; detail: string }> {
    if (!cliAccountsAllowed()) {
        return { ok: false, detail: "CLI accounts are turned off on this server." };
    }
    const result = await spawnCli(CLI_ACCOUNT_INFO[provider].command, ["auth", "login"], {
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
    /** Optional JSON Schema enforced via `--json-schema` for structured Mike tool turns. */
    jsonSchema?: Record<string, unknown>;
    signal?: AbortSignal;
    onText?: (chunk: string) => void;
    /** Called whenever a real progress event arrives from Claude CLI's stream-json output. */
    onActivity?: () => void;
    /** Optional per-call timeout override (primarily for tests). */
    timeoutMs?: number;
    /** Optional idle-timeout override (primarily for tests). */
    idleTimeoutMs?: number;
    /** Optional executable override (primarily for mock CLI tests). */
    commandOverride?: string;
};

export type CliRunResult = {
    text: string;
    /** Parsed structured JSON object when `--json-schema` was used. */
    structuredOutput: unknown;
    /** Structured token usage reported by Claude CLI, or null when unavailable. */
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
    jsonSchema?: Record<string, unknown>;
}): string[] {
    const withModel = SAFE_MODEL.test(params.model);
    // Explicitly disable all built-in CLI tools, all external MCP servers, all
    // user/project settings/hooks, slash commands, and session persistence
    // while keeping official ~/.claude auth intact.
    return [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--tools",
        "",
        "--strict-mcp-config",
        "--mcp-config",
        params.emptyMcpPath,
        "--setting-sources",
        "",
        "--disable-slash-commands",
        "--no-session-persistence",
        ...(params.jsonSchema
            ? ["--json-schema", JSON.stringify(params.jsonSchema)]
            : []),
        ...(withModel ? ["--model", params.model] : []),
    ];
}

function finiteNumber(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? value
        : null;
}

function extractResultObject(parsed: Record<string, unknown>): CliRunResult {
    const text = typeof parsed.result === "string" ? parsed.result.trim() : "";
    let structuredOutput: unknown = parsed.structured_output;
    if (structuredOutput === undefined && text.startsWith("{")) {
        try {
            structuredOutput = JSON.parse(text);
        } catch {
            structuredOutput = undefined;
        }
    }
    const u = parsed.usage as Record<string, unknown> | undefined;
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
    return { text, structuredOutput, usage };
}

export function parseCliStructuredOutput(stdout: string): CliRunResult {
    const trimmed = stdout.trim();
    // Handle NDJSON from `--output-format stream-json`: locate the final `result`
    // event (or fall back to parsing a single JSON object).
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let lastResultEvent: Record<string, unknown> | null = null;
    for (const line of lines) {
        if (!line.startsWith("{")) continue;
        try {
            const obj = JSON.parse(line) as Record<string, unknown>;
            if (obj.type === "result") {
                lastResultEvent = obj;
            }
        } catch {
            // Ignore non-JSON lines.
        }
    }
    if (lastResultEvent) {
        return extractResultObject(lastResultEvent);
    }
    try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        return extractResultObject(parsed);
    } catch {
        return { text: trimmed, structuredOutput: undefined, usage: null };
    }
}

/**
 * One model call through the signed-in `claude` CLI. Built-in CLI tools,
 * external MCP servers, user settings/hooks, and inherited API-key environment
 * variables are explicitly disabled.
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

    try {
        await fsp.writeFile(emptyMcpPath, JSON.stringify({ mcpServers: {} }), "utf8");
        const args = buildCliArgs({
            provider: params.provider,
            model: params.model,
            emptyMcpPath,
            jsonSchema: params.jsonSchema,
        });

        const deadlines = resolveCliDeadlines(params.timeoutMs);
        const result = await spawnCli(
            params.commandOverride ?? info.command,
            args,
            {
                cwd: workDir,
                signal: params.signal,
                timeoutMs: deadlines.wallTimeoutMs,
                idleTimeoutMs: params.idleTimeoutMs ?? deadlines.idleTimeoutMs,
                stdin: params.prompt,
                onActivity: params.onActivity,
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
            const reason = raw.split("\n").slice(-4).join(" ").slice(0, 300);
            throw new CliAccountError(
                `${info.product} could not answer${reason ? `: ${reason}` : "."} If you are signed out, sign in again in Settings → API Keys.`,
            );
        }

        const parsed = parseCliStructuredOutput(result.stdout);
        if (parsed.text && !params.jsonSchema) params.onText?.(parsed.text);
        return parsed;
    } finally {
        void fsp.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
}

/** One-shot plain prompt when no Mike tools are declared for a turn. */
export function cliPrompt(params: {
    systemPrompt?: string;
    messages: Array<{ role: "user" | "assistant"; content: string }>;
}): string {
    const parts: string[] = [];
    if (params.systemPrompt?.trim()) parts.push(`# Instructions\n${params.systemPrompt.trim()}`);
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
