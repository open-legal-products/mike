import { spawn, type ChildProcess } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDesktopBackend } from "../desktop";
import { streamChunkTimeouts, streamRunDeadlines } from "../runtimeConfig";
import { UserFacingError } from "../userFacingError";
import type { ReasoningLevel, TokenUsage } from "../llm/types";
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
 * let every user spend the operator's subscription. So it is on by default
 * only on the desktop backend, and off on non-desktop backends (regardless of
 * NODE_ENV) unless the operator opts in with ALLOW_LOCAL_CLI_ACCOUNTS=true.
 */
export function cliAccountsAllowed(): boolean {
    const flag = process.env.ALLOW_LOCAL_CLI_ACCOUNTS?.trim().toLowerCase();
    if (flag === "false") return false;
    if (flag === "true") return true;
    return isDesktopBackend();
}

const IS_WINDOWS = process.platform === "win32";
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const STATUS_TIMEOUT_MS = 15_000;
const RUN_TIMEOUT_MS = 10 * 60_000;
const OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024;
const GROUP_KILL_GRACE_MS = 1_500;
const GROUP_KILL_POLL_MS = 250;
const GROUP_KILL_DEADLINE_MS = 5_000;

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

export function resolveCliDeadlines(timeoutMsOverride?: number): {
    firstOutputTimeoutMs: number;
    idleTimeoutMs: number;
    wallTimeoutMs: number;
} {
    if (timeoutMsOverride !== undefined) {
        return {
            firstOutputTimeoutMs: timeoutMsOverride,
            idleTimeoutMs: timeoutMsOverride,
            wallTimeoutMs: timeoutMsOverride,
        };
    }
    const { firstChunkMs, chunkMs } = streamChunkTimeouts();
    const runIdleMs = streamRunDeadlines().idleMs;
    const maxBelowRunIdle = Math.max(10_000, runIdleMs - 15_000);
    // Stay strictly below streamRuns' idle deadline so a truly silent CLI is
    // terminated cleanly by this bridge, while real progress events re-arm both.
    const firstOutputTimeoutMs = Math.max(
        10_000,
        Math.min(firstChunkMs, maxBelowRunIdle),
    );
    const idleTimeoutMs = Math.max(
        5_000,
        Math.min(chunkMs, maxBelowRunIdle),
    );
    return {
        firstOutputTimeoutMs,
        idleTimeoutMs,
        wallTimeoutMs: Math.max(firstOutputTimeoutMs, idleTimeoutMs, RUN_TIMEOUT_MS),
    };
}

const CLI_EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

export type CliEffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export function reasoningToCliEffort(
    reasoning: ReasoningLevel | undefined,
): CliEffortLevel | undefined {
    if (!reasoning || reasoning === "none") return undefined;
    return CLI_EFFORT_LEVELS.has(reasoning)
        ? (reasoning as CliEffortLevel)
        : undefined;
}

/**
 * Incrementally extracts and streams the decoded root-level `"answer"` string
 * from a Claude CLI `StructuredOutput` `input_json_delta` stream only after
 * root-level `"action":"final"` is confirmed, so tool-enabled CLI chats stream
 * live token by token without leaking nested keys from `tool_calls` inputs.
 */
export class StructuredAnswerStreamer {
    private raw = "";
    private answerValueStart: number | null = null;
    private cursor = 0;
    private done = false;
    private emitted = "";
    private isFinalConfirmed = false;

    // Incremental root-object scanner state.
    private scanPos = 0;
    private depth = 0;
    private rootPhase: "before_root" | "key" | "colon" | "value" | "comma" = "before_root";
    private currentRootKey: string | null = null;
    private inNestedString = false;
    private nestedEscape = false;

    private skipWhitespace(): void {
        while (this.scanPos < this.raw.length) {
            const ch = this.raw[this.scanPos];
            if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
                this.scanPos += 1;
            } else {
                break;
            }
        }
    }

    /**
     * Finds the end index (inclusive of closing `"`) of the JSON string
     * starting at `start`, or returns -1 if the string is not yet complete.
     */
    private findStringEnd(start: number): number {
        let i = start + 1;
        while (i < this.raw.length) {
            const ch = this.raw[i];
            if (ch === "\\") {
                i += 2;
                continue;
            }
            if (ch === '"') return i;
            i += 1;
        }
        return -1;
    }

    private scanRootStructure(): void {
        while (!this.done && this.scanPos < this.raw.length) {
            if (this.isFinalConfirmed && this.answerValueStart !== null) {
                return;
            }

            if (this.depth >= 2) {
                const ch = this.raw[this.scanPos];
                this.scanPos += 1;
                if (this.inNestedString) {
                    if (this.nestedEscape) {
                        this.nestedEscape = false;
                    } else if (ch === "\\") {
                        this.nestedEscape = true;
                    } else if (ch === '"') {
                        this.inNestedString = false;
                    }
                    continue;
                }
                if (ch === '"') {
                    this.inNestedString = true;
                } else if (ch === "{" || ch === "[") {
                    this.depth += 1;
                } else if (ch === "}" || ch === "]") {
                    this.depth -= 1;
                    if (this.depth === 1) {
                        this.rootPhase = "comma";
                    }
                }
                continue;
            }

            this.skipWhitespace();
            if (this.scanPos >= this.raw.length) return;
            const ch = this.raw[this.scanPos];

            if (this.rootPhase === "before_root") {
                if (ch === "{") {
                    this.depth = 1;
                    this.scanPos += 1;
                    this.rootPhase = "key";
                } else {
                    this.done = true;
                    return;
                }
                continue;
            }

            if (this.rootPhase === "key") {
                if (ch === "}") {
                    this.depth = 0;
                    this.scanPos += 1;
                    this.done = true;
                    return;
                }
                if (ch !== '"') {
                    this.done = true;
                    return;
                }
                const end = this.findStringEnd(this.scanPos);
                if (end === -1) return; // wait for complete key
                try {
                    this.currentRootKey = JSON.parse(this.raw.slice(this.scanPos, end + 1)) as string;
                } catch {
                    this.done = true;
                    return;
                }
                this.scanPos = end + 1;
                this.rootPhase = "colon";
                continue;
            }

            if (this.rootPhase === "colon") {
                if (ch !== ":") {
                    this.done = true;
                    return;
                }
                this.scanPos += 1;
                this.rootPhase = "value";
                continue;
            }

            if (this.rootPhase === "value") {
                if (this.currentRootKey === "answer" && ch === '"') {
                    if (this.answerValueStart === null) {
                        this.answerValueStart = this.scanPos + 1;
                        this.cursor = this.answerValueStart;
                    }
                    if (this.isFinalConfirmed) {
                        return;
                    }
                    // Root "answer" appeared before root "action"; skip past it
                    // so we can still scan for root "action" before emitting.
                    const end = this.findStringEnd(this.scanPos);
                    if (end === -1) return;
                    this.scanPos = end + 1;
                    this.rootPhase = "comma";
                    continue;
                }

                if (this.currentRootKey === "action" && ch === '"') {
                    const end = this.findStringEnd(this.scanPos);
                    if (end === -1) return;
                    let actionValue: unknown;
                    try {
                        actionValue = JSON.parse(this.raw.slice(this.scanPos, end + 1));
                    } catch {
                        this.done = true;
                        return;
                    }
                    this.scanPos = end + 1;
                    if (actionValue === "final") {
                        this.isFinalConfirmed = true;
                        this.rootPhase = "comma";
                        if (this.answerValueStart !== null) return;
                    } else {
                        this.done = true;
                        return;
                    }
                    continue;
                }

                if (ch === '"') {
                    const end = this.findStringEnd(this.scanPos);
                    if (end === -1) return;
                    this.scanPos = end + 1;
                    this.rootPhase = "comma";
                    continue;
                }

                if (ch === "{" || ch === "[") {
                    this.depth = 2;
                    this.scanPos += 1;
                    continue;
                }

                // Primitive value (number, boolean, null): scan until delimiter.
                let i = this.scanPos;
                while (i < this.raw.length) {
                    const c = this.raw[i];
                    if (c === "," || c === "}" || c === " " || c === "\t" || c === "\r" || c === "\n") {
                        break;
                    }
                    i += 1;
                }
                if (i >= this.raw.length) return; // wait for delimiter
                this.scanPos = i;
                this.rootPhase = "comma";
                continue;
            }

            if (this.rootPhase === "comma") {
                if (ch === ",") {
                    this.scanPos += 1;
                    this.currentRootKey = null;
                    this.rootPhase = "key";
                    continue;
                }
                if (ch === "}") {
                    this.scanPos += 1;
                    this.depth = 0;
                    this.done = true;
                    return;
                }
                this.done = true;
                return;
            }
        }
    }

    push(partialJson: string, onDelta: (chunk: string) => void): void {
        if (this.done || !partialJson) return;
        this.raw += partialJson;

        if (!this.isFinalConfirmed || this.answerValueStart === null) {
            this.scanRootStructure();
        }
        if (this.done || !this.isFinalConfirmed || this.answerValueStart === null) {
            return;
        }

        let out = "";
        while (this.cursor < this.raw.length) {
            const ch = this.raw[this.cursor];
            if (ch === '"') {
                this.done = true;
                this.cursor += 1;
                break;
            }
            if (ch === "\\") {
                if (this.cursor + 1 >= this.raw.length) break; // wait for next chunk
                const next = this.raw[this.cursor + 1];
                if (next === "u") {
                    if (this.cursor + 5 >= this.raw.length) break; // wait for \uXXXX
                    const hex = this.raw.slice(this.cursor + 2, this.cursor + 6);
                    if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                        out += String.fromCharCode(parseInt(hex, 16));
                        this.cursor += 6;
                        continue;
                    }
                }
                const unescaped: Record<string, string> = {
                    '"': '"',
                    "\\": "\\",
                    "/": "/",
                    b: "\b",
                    f: "\f",
                    n: "\n",
                    r: "\r",
                    t: "\t",
                };
                out += unescaped[next] ?? next;
                this.cursor += 2;
                continue;
            }
            out += ch;
            this.cursor += 1;
        }

        if (out) {
            this.emitted += out;
            onDelta(out);
        }
    }

    get streamedText(): string {
        return this.emitted;
    }
}

type StreamCallbacksInternal = {
    onActivity?: () => void;
    onTextDelta?: (chunk: string) => void;
    onReasoningDelta?: (chunk: string) => void;
    onReasoningBlockEnd?: () => void;
    structuredMode?: boolean;
};

type StreamEventState = {
    openBlockTypes: Map<number, string>;
    hasOpenThinking: boolean;
    streamedText: string;
    structuredStreamer: StructuredAnswerStreamer;
    stopReason?: string;
    lastResultEvent?: Record<string, unknown>;
    sawStreamJsonEvent: boolean;
};

function handleStreamJsonLine(
    line: string,
    state: StreamEventState,
    callbacks: StreamCallbacksInternal,
): boolean {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return false;
    let parsed: Record<string, unknown>;
    try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
        return false;
    }
    const type = parsed.type;
    if (
        type === "stream_event" ||
        type === "assistant" ||
        type === "result" ||
        type === "system" ||
        type === "content_block_delta"
    ) {
        state.sawStreamJsonEvent = true;
    }
    const isProgress =
        type === "stream_event" ||
        type === "assistant" ||
        type === "result" ||
        type === "content_block_delta";

    if (type === "stream_event" && parsed.event && typeof parsed.event === "object") {
        const ev = parsed.event as Record<string, unknown>;
        const evType = ev.type;
        const index = typeof ev.index === "number" ? ev.index : 0;

        if (evType === "content_block_start" && ev.content_block && typeof ev.content_block === "object") {
            const block = ev.content_block as Record<string, unknown>;
            if (typeof block.type === "string") {
                state.openBlockTypes.set(index, block.type);
                if (block.type === "thinking") {
                    state.hasOpenThinking = true;
                }
            }
        } else if (evType === "content_block_delta" && ev.delta && typeof ev.delta === "object") {
            const delta = ev.delta as Record<string, unknown>;
            if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
                state.hasOpenThinking = true;
                callbacks.onReasoningDelta?.(delta.thinking);
            } else if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
                if (!callbacks.structuredMode) {
                    state.streamedText += delta.text;
                    callbacks.onTextDelta?.(delta.text);
                }
            } else if (
                delta.type === "input_json_delta" &&
                typeof delta.partial_json === "string" &&
                delta.partial_json &&
                callbacks.structuredMode &&
                callbacks.onTextDelta
            ) {
                state.structuredStreamer.push(delta.partial_json, (chunk) => {
                    state.streamedText += chunk;
                    callbacks.onTextDelta?.(chunk);
                });
            }
        } else if (evType === "content_block_stop") {
            const blockType = state.openBlockTypes.get(index);
            state.openBlockTypes.delete(index);
            if (blockType === "thinking" && state.hasOpenThinking) {
                state.hasOpenThinking = false;
                callbacks.onReasoningBlockEnd?.();
            }
        } else if (evType === "message_delta" && ev.delta && typeof ev.delta === "object") {
            const delta = ev.delta as Record<string, unknown>;
            if (typeof delta.stop_reason === "string") {
                state.stopReason = delta.stop_reason;
            }
        }
    } else if (type === "result") {
        state.lastResultEvent = parsed;
        if (typeof parsed.stop_reason === "string") {
            state.stopReason = parsed.stop_reason;
        }
    }

    return isProgress;
}

function isProcessGroupAlive(pgid: number): boolean {
    try {
        process.kill(-pgid, 0);
        return true;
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
        firstOutputTimeoutMs?: number;
        idleTimeoutMs?: number;
        stdin?: string;
        extraEnv?: Record<string, string>;
        onActivity?: () => void;
        onTextDelta?: (chunk: string) => void;
        onReasoningDelta?: (chunk: string) => void;
        onReasoningBlockEnd?: () => void;
        structuredMode?: boolean;
    },
): Promise<
    Captured & {
        streamedText: string;
        streamStopReason?: string;
        lastResultEvent?: Record<string, unknown>;
        sawStreamJsonEvent: boolean;
    }
> {
    return new Promise((resolve) => {
        if (options.signal?.aborted) {
            resolve({
                code: null,
                stdout: "",
                stderr: "",
                timedOut: false,
                aborted: true,
                missing: false,
                streamedText: "",
                sawStreamJsonEvent: false,
            });
            return;
        }
        const env = sanitizedCliEnv(options.extraEnv);
        const streamState: StreamEventState = {
            openBlockTypes: new Map(),
            hasOpenThinking: false,
            streamedText: "",
            structuredStreamer: new StructuredAnswerStreamer(),
            sawStreamJsonEvent: false,
        };
        const streamCallbacks: StreamCallbacksInternal = {
            onActivity: options.onActivity,
            onTextDelta: options.onTextDelta,
            onReasoningDelta: options.onReasoningDelta,
            onReasoningBlockEnd: options.onReasoningBlockEnd,
            structuredMode: options.structuredMode,
        };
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
                streamedText: "",
                sawStreamJsonEvent: false,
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
        let killStarted = false;
        let killTimer: ReturnType<typeof setTimeout> | null = null;
        let idleTimer: ReturnType<typeof setTimeout> | null = null;
        const finish = (code: number | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(wallTimer);
            if (idleTimer) clearTimeout(idleTimer);
            if (killTimer) {
                if (
                    (!aborted && !timedOut) ||
                    (!IS_WINDOWS && child.pid !== undefined && !isProcessGroupAlive(child.pid))
                ) {
                    clearTimeout(killTimer);
                    killTimer = null;
                }
            }
            options.signal?.removeEventListener("abort", onAbort);
            if (streamState.hasOpenThinking) {
                streamState.hasOpenThinking = false;
                options.onReasoningBlockEnd?.();
            }
            resolve({
                code,
                stdout,
                stderr,
                timedOut,
                aborted,
                missing,
                streamedText: streamState.streamedText,
                streamStopReason: streamState.stopReason,
                lastResultEvent: streamState.lastResultEvent,
                sawStreamJsonEvent: streamState.sawStreamJsonEvent,
            });
        };
        const kill = () => {
            if (killStarted || child.pid === undefined) return;
            killStarted = true;
            const pid = child.pid;
            try {
                if (IS_WINDOWS) {
                    const killer = spawn(
                        "taskkill",
                        ["/pid", String(pid), "/t", "/f"],
                        { windowsHide: true, stdio: "ignore" },
                    );
                    killer.unref();
                } else {
                    try {
                        process.kill(-pid, "SIGTERM");
                    } catch {
                        try {
                            child.kill("SIGTERM");
                        } catch {
                            // Already gone.
                        }
                    }
                    const cleanupDeadline = Date.now() + GROUP_KILL_DEADLINE_MS;
                    const reapGroup = () => {
                        killTimer = null;
                        if (!isProcessGroupAlive(pid)) return;
                        try {
                            process.kill(-pid, "SIGKILL");
                        } catch {
                            return;
                        }
                        if (Date.now() >= cleanupDeadline) return;
                        killTimer = setTimeout(reapGroup, GROUP_KILL_POLL_MS);
                        killTimer.unref?.();
                    };
                    killTimer = setTimeout(reapGroup, GROUP_KILL_GRACE_MS);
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

        const firstOutputMs =
            options.firstOutputTimeoutMs ?? options.idleTimeoutMs ?? options.timeoutMs;
        const idleMs = options.idleTimeoutMs ?? options.timeoutMs;
        const armIdleTimer = (delayMs: number) => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
                timedOut = true;
                kill();
            }, delayMs);
            idleTimer.unref?.();
        };
        armIdleTimer(firstOutputMs);

        options.signal?.addEventListener("abort", onAbort, { once: true });

        child.stdout?.setEncoding("utf8");
        child.stderr?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
            if (stdout.length < OUTPUT_LIMIT_BYTES) stdout += chunk;
            lineBuffer += chunk;
            const lines = lineBuffer.split(/\r?\n/);
            lineBuffer = lines.pop() ?? "";
            for (const line of lines) {
                if (handleStreamJsonLine(line, streamState, streamCallbacks)) {
                    armIdleTimer(idleMs);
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
            if (lineBuffer && handleStreamJsonLine(lineBuffer, streamState, streamCallbacks)) {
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

async function claudeStatus(
    command: string,
    options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<
    Pick<CliAccountStatus, "installed" | "loggedIn" | "authType" | "account" | "detail"> & {
        aborted?: boolean;
    }
> {
    const result = await spawnCli(command, ["auth", "status"], {
        timeoutMs: options?.timeoutMs ?? STATUS_TIMEOUT_MS,
        signal: options?.signal,
    });
    if (result.aborted) {
        return {
            installed: true,
            loggedIn: false,
            authType: "unknown",
            account: null,
            detail: null,
            aborted: true,
        };
    }
    if (result.missing) {
        return { installed: false, loggedIn: false, authType: "unknown", account: null, detail: null };
    }
    return { installed: true, ...classifyClaudeAuthStatus(result.stdout || result.stderr) };
}

export async function assertCliSubscriptionAuth(
    provider: CliAccountProvider,
    options?: { commandOverride?: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<void> {
    if (!cliAccountsAllowed()) {
        throw new CliAccountError(
            "CLI accounts are turned off on this server. Add an API key in Settings → API Keys instead.",
        );
    }
    const info = CLI_ACCOUNT_INFO[provider];
    const command = options?.commandOverride ?? info.command;
    const status = await claudeStatus(command, {
        signal: options?.signal,
        timeoutMs:
            options?.timeoutMs !== undefined
                ? Math.min(STATUS_TIMEOUT_MS, options.timeoutMs)
                : STATUS_TIMEOUT_MS,
    });
    if (status.aborted || options?.signal?.aborted) {
        throw new CliAccountError("The request was stopped.");
    }
    if (!status.installed) {
        throw new CliAccountError(
            `${info.command} is not installed. Install it with: ${info.install}`,
        );
    }
    if (status.loggedIn && status.authType === "api_key") {
        throw new CliAccountError(
            status.detail ??
                `${info.product} is authenticated with an API key, not a Claude subscription.`,
        );
    }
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
    /** System prompt passed via `--system-prompt-file` so Claude Code's coding-agent prompt is replaced cleanly. */
    systemPrompt?: string;
    /** Mike reasoning effort mapped to Claude CLI `--effort`. */
    reasoning?: ReasoningLevel;
    /** Optional JSON Schema enforced via `--json-schema` for structured Mike tool turns. */
    jsonSchema?: Record<string, unknown>;
    signal?: AbortSignal;
    onText?: (chunk: string) => void;
    onReasoningDelta?: (chunk: string) => void;
    onReasoningBlockEnd?: () => void;
    /** Called whenever a real progress event arrives from Claude CLI's stream-json output. */
    onActivity?: () => void;
    /** Optional per-call timeout override (primarily for tests). */
    timeoutMs?: number;
    /** Optional first-output timeout override (primarily for tests). */
    firstOutputTimeoutMs?: number;
    /** Optional idle-timeout override (primarily for tests). */
    idleTimeoutMs?: number;
    /** Optional executable override (primarily for mock CLI tests). */
    commandOverride?: string;
    /** Set by cliToolLoop after verifying subscription auth once for the turn. */
    skipAuthCheck?: boolean;
};

export type CliRunResult = {
    text: string;
    /** Parsed structured JSON object when `--json-schema` was used. */
    structuredOutput: unknown;
    /** Structured token usage reported by Claude CLI, or null when unavailable. */
    usage: TokenUsage | null;
    /** Text already streamed live via `onText` during this call. */
    streamedText?: string;
    /** Raw Anthropic stop_reason reported by Claude CLI (e.g. "end_turn", "max_tokens", "pause_turn"). */
    stopReason?: string;
    /** True when the CLI's final result event flagged `is_error: true`. */
    isError?: boolean;
};

export class CliAccountError extends UserFacingError {
    constructor(message: string) {
        super(message);
        this.name = "CliAccountError";
    }
}

export function buildCliArgs(params: {
    provider: CliAccountProvider;
    model: string;
    emptyMcpPath: string;
    systemPromptPath?: string;
    effort?: CliEffortLevel;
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
        ...(params.systemPromptPath
            ? ["--system-prompt-file", params.systemPromptPath]
            : []),
        ...(params.effort ? ["--effort", params.effort] : []),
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

function tryParseJsonObject(text: string): unknown {
    const trimmed = text.trim();
    if (!trimmed) return undefined;
    const candidates = [trimmed];
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
    if (fence?.[1]) candidates.push(fence[1].trim());
    for (const candidate of candidates) {
        if (!candidate.startsWith("{")) continue;
        try {
            return JSON.parse(candidate);
        } catch {
            // Try next candidate.
        }
    }
    return undefined;
}

function extractResultObject(
    parsed: Record<string, unknown>,
    fallbackStopReason?: string,
): CliRunResult {
    const text = typeof parsed.result === "string" ? parsed.result.trim() : "";
    let structuredOutput: unknown = parsed.structured_output;
    if (structuredOutput === undefined) {
        structuredOutput = tryParseJsonObject(text);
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
    const stopReason =
        typeof parsed.stop_reason === "string"
            ? parsed.stop_reason
            : fallbackStopReason;
    const isError = parsed.is_error === true;
    return {
        text,
        structuredOutput,
        usage,
        ...(stopReason ? { stopReason } : {}),
        ...(isError ? { isError: true } : {}),
    };
}

export function parseCliStructuredOutput(stdout: string): CliRunResult {
    const trimmed = stdout.trim();
    // Handle NDJSON from `--output-format stream-json`: locate the final `result`
    // event (or fall back to parsing a single JSON object).
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let lastResultEvent: Record<string, unknown> | null = null;
    let lastStopReason: string | undefined;
    let sawStreamJsonEvent = false;
    for (const line of lines) {
        if (!line.startsWith("{")) continue;
        try {
            const obj = JSON.parse(line) as Record<string, unknown>;
            if (
                obj.type === "stream_event" ||
                obj.type === "assistant" ||
                obj.type === "system" ||
                obj.type === "content_block_delta"
            ) {
                sawStreamJsonEvent = true;
            }
            if (obj.type === "result") {
                sawStreamJsonEvent = true;
                lastResultEvent = obj;
            } else if (
                obj.type === "stream_event" &&
                obj.event &&
                typeof obj.event === "object"
            ) {
                const ev = obj.event as Record<string, unknown>;
                if (
                    ev.type === "message_delta" &&
                    ev.delta &&
                    typeof ev.delta === "object" &&
                    typeof (ev.delta as Record<string, unknown>).stop_reason === "string"
                ) {
                    lastStopReason = (ev.delta as Record<string, unknown>).stop_reason as string;
                }
            }
        } catch {
            // Ignore non-JSON lines.
        }
    }
    if (lastResultEvent) {
        return extractResultObject(lastResultEvent, lastStopReason);
    }
    if (sawStreamJsonEvent) {
        throw new CliAccountError(
            `${CLI_ACCOUNT_INFO.claude.product} ended before returning a final result.`,
        );
    }
    try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        return extractResultObject(parsed, lastStopReason);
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
    if (!params.skipAuthCheck) {
        await assertCliSubscriptionAuth(params.provider, {
            commandOverride: params.commandOverride,
            signal: params.signal,
            timeoutMs: params.timeoutMs,
        });
    }
    const info = CLI_ACCOUNT_INFO[params.provider];
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "mike-cli-"));
    const emptyMcpPath = path.join(workDir, "empty-mcp.json");
    const systemPromptPath = path.join(workDir, "system-prompt.txt");

    try {
        await Promise.all([
            fsp.writeFile(emptyMcpPath, JSON.stringify({ mcpServers: {} }), "utf8"),
            fsp.writeFile(
                systemPromptPath,
                params.systemPrompt?.trim() || "You are a helpful AI assistant.",
                "utf8",
            ),
        ]);
        const args = buildCliArgs({
            provider: params.provider,
            model: params.model,
            emptyMcpPath,
            systemPromptPath,
            effort: reasoningToCliEffort(params.reasoning),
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
                firstOutputTimeoutMs:
                    params.firstOutputTimeoutMs ??
                    params.idleTimeoutMs ??
                    deadlines.firstOutputTimeoutMs,
                idleTimeoutMs: params.idleTimeoutMs ?? deadlines.idleTimeoutMs,
                stdin: params.prompt,
                onActivity: params.onActivity,
                onTextDelta: params.onText,
                onReasoningDelta: params.onReasoningDelta,
                onReasoningBlockEnd: params.onReasoningBlockEnd,
                structuredMode: !!params.jsonSchema,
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

        let parsed: CliRunResult;
        if (result.lastResultEvent) {
            parsed = extractResultObject(result.lastResultEvent, result.streamStopReason);
        } else if (result.sawStreamJsonEvent) {
            throw new CliAccountError(
                `${info.product} ended before returning a final result.`,
            );
        } else {
            parsed = parseCliStructuredOutput(result.stdout);
        }
        if (parsed.isError) {
            const detail = plain(parsed.text).slice(0, 300);
            throw new CliAccountError(
                `${info.product} could not answer${detail ? `: ${detail}` : "."} If you are signed out, sign in again in Settings → API Keys.`,
            );
        }
        const stopReason = parsed.stopReason ?? result.streamStopReason;
        const streamedText = result.streamedText;
        if (!params.jsonSchema && parsed.text) {
            if (!streamedText) {
                params.onText?.(parsed.text);
            } else if (parsed.text.startsWith(streamedText) && parsed.text.length > streamedText.length) {
                params.onText?.(parsed.text.slice(streamedText.length));
            }
        }
        return {
            ...parsed,
            ...(stopReason ? { stopReason } : {}),
            ...(streamedText ? { streamedText } : {}),
        };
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
