import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    bufferedUsageForTests,
    recordModelUsage,
    setUsageWriterForTests,
} from "../llm/usageRecorder";
import type { OpenAIToolSchema, TokenUsage } from "../llm/types";
import { webSearchPlanFor } from "../webSearch/plan";
import { DEFAULT_WEB_SEARCH_SETTINGS } from "../webSearch/settings";
import {
    CliAccountError,
    StructuredAnswerStreamer,
    buildCliArgs,
    classifyClaudeAuthStatus,
    cliAccountsAllowed,
    cliPrompt,
    parseCliStructuredOutput,
    quoteWinArg,
    reasoningToCliEffort,
    resolveCliDeadlines,
    runCliAccount,
    sanitizedCliEnv,
} from "./cliBridge";
import { MIKE_TOOL_TURN_SCHEMA, runClaudeCliToolLoop } from "./cliToolLoop";
import { CLI_ACCOUNT_MARKER, isCliAccountMarker, isCliAccountProvider } from "./types";
import { UserFacingError } from "../userFacingError";
import { ProviderConfigurationError } from "../llm/providerErrors";
import { streamWithProvider, completeWithProvider } from "../llm/providers";

const IS_WINDOWS = process.platform === "win32";

/** Creates a mock executable (.cmd on Windows, sh script on POSIX) running a Node script. */
async function createMockCli(
    jsSource: string,
    options?: { handleAuthStatus?: boolean },
): Promise<{ dir: string; command: string }> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "mike-mock-cli-"));
    const scriptPath = path.join(dir, "mock.cjs");
    const authPrefix =
        options?.handleAuthStatus === false
            ? ""
            : `if (process.argv[2] === "auth" && process.argv[3] === "status") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0); }\n`;
    await fsp.writeFile(scriptPath, authPrefix + jsSource, "utf8");
    if (IS_WINDOWS) {
        const cmdPath = path.join(dir, "mock-cli.cmd");
        await fsp.writeFile(
            cmdPath,
            `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
            "utf8",
        );
        return { dir, command: cmdPath };
    }
    const shPath = path.join(dir, "mock-cli.sh");
    await fsp.writeFile(
        shPath,
        `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
        { mode: 0o755 },
    );
    return { dir, command: shPath };
}

describe("cli account marker & Claude-only scope", () => {
    it("recognises only the exact marker", () => {
        expect(isCliAccountMarker(CLI_ACCOUNT_MARKER)).toBe(true);
        expect(isCliAccountMarker(`  ${CLI_ACCOUNT_MARKER}\n`)).toBe(true);
        expect(isCliAccountMarker("sk-ant-api03-real-key")).toBe(false);
        expect(isCliAccountMarker(null)).toBe(false);
    });

    it("supports claude only (openai and gemini removed from CLI bridge)", () => {
        expect(isCliAccountProvider("claude")).toBe(true);
        expect(isCliAccountProvider("openai")).toBe(false);
        expect(isCliAccountProvider("gemini")).toBe(false);
        expect(isCliAccountProvider("mistral")).toBe(false);
    });
});

describe("cliAccountsAllowed", () => {
    const saved = { ...process.env };
    afterEach(() => {
        process.env = { ...saved };
    });

    it("requires ALLOW_LOCAL_CLI_ACCOUNTS=true on non-desktop backends regardless of NODE_ENV", () => {
        delete process.env.MIKE_DESKTOP_BACKEND;
        delete process.env.ALLOW_LOCAL_CLI_ACCOUNTS;

        process.env.NODE_ENV = "production";
        expect(cliAccountsAllowed()).toBe(false);

        process.env.NODE_ENV = "development";
        expect(cliAccountsAllowed()).toBe(false);

        delete process.env.NODE_ENV;
        expect(cliAccountsAllowed()).toBe(false);

        process.env.ALLOW_LOCAL_CLI_ACCOUNTS = "true";
        expect(cliAccountsAllowed()).toBe(true);
    });

    it("is on by default on the desktop and respects explicit false", () => {
        delete process.env.ALLOW_LOCAL_CLI_ACCOUNTS;
        process.env.NODE_ENV = "production";
        process.env.MIKE_DESKTOP_BACKEND = "1";
        expect(cliAccountsAllowed()).toBe(true);

        process.env.ALLOW_LOCAL_CLI_ACCOUNTS = "false";
        expect(cliAccountsAllowed()).toBe(false);
    });
});

describe("Claude CLI hardening flags, Windows quoting & env sanitization", () => {
    it("disables built-in tools, MCP, settings, and slash commands", () => {
        const args = buildCliArgs({
            provider: "claude",
            model: "claude-sonnet-5-5",
            emptyMcpPath: "/tmp/empty-mcp.json",
            jsonSchema: MIKE_TOOL_TURN_SCHEMA,
        });
        expect(args).toContain("--output-format");
        expect(args[args.indexOf("--output-format") + 1]).toBe("stream-json");
        expect(args).toContain("--verbose");
        expect(args).toContain("--include-partial-messages");
        expect(args).toContain("--tools");
        expect(args[args.indexOf("--tools") + 1]).toBe("");
        expect(args).toContain("--strict-mcp-config");
        expect(args).toContain("--mcp-config");
        expect(args[args.indexOf("--mcp-config") + 1]).toBe("/tmp/empty-mcp.json");
        expect(args).toContain("--setting-sources");
        expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
        expect(args).toContain("--disable-slash-commands");
        expect(args).toContain("--no-session-persistence");
        expect(args).toContain("--json-schema");
        expect(JSON.parse(args[args.indexOf("--json-schema") + 1])).toEqual(
            MIKE_TOOL_TURN_SCHEMA,
        );
    });

    it("preserves empty strings and quotes JSON cleanly on Windows", () => {
        expect(quoteWinArg("")).toBe('""');
        expect(quoteWinArg("--tools")).toBe("--tools");
        const quoted = quoteWinArg(JSON.stringify({ a: "b" }));
        expect(quoted).toBe('"{\\"a\\":\\"b\\"}"');
    });

    it("strips inherited Anthropic API key env vars", () => {
        const env = sanitizedCliEnv(
            {},
            {
                PATH: "/usr/bin",
                ANTHROPIC_API_KEY: "sk-ant-secret",
                ANTHROPIC_AUTH_TOKEN: "tok",
                CLAUDE_API_KEY: "sk-claude",
            },
        );
        expect(env.ANTHROPIC_API_KEY).toBeUndefined();
        expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
        expect(env.CLAUDE_API_KEY).toBeUndefined();
        expect(env.PATH).toBe("/usr/bin");
    });

    it("distinguishes Claude subscription vs API key auth status", () => {
        expect(
            classifyClaudeAuthStatus(
                JSON.stringify({ loggedIn: true, authMethod: "claude.ai", email: "a@b.com" }),
            ),
        ).toMatchObject({ loggedIn: true, authType: "subscription" });
        expect(
            classifyClaudeAuthStatus(
                JSON.stringify({ loggedIn: true, authMethod: "apiKey" }),
            ),
        ).toMatchObject({ loggedIn: true, authType: "api_key" });
    });

    it("parses structured output & usage when present and returns null when absent", () => {
        expect(
            parseCliStructuredOutput(
                JSON.stringify({
                    structured_output: { action: "final", answer: "Hello" },
                    usage: {
                        input_tokens: 100,
                        output_tokens: 25,
                        cache_read_input_tokens: 40,
                        cache_creation_input_tokens: 10,
                    },
                }),
            ),
        ).toEqual({
            text: "",
            structuredOutput: { action: "final", answer: "Hello" },
            usage: {
                inputTokens: 150,
                outputTokens: 25,
                cacheReadTokens: 40,
                cacheWriteTokens: 10,
            },
        });
        expect(
            parseCliStructuredOutput(JSON.stringify({ result: "Plain answer" })),
        ).toEqual({
            text: "Plain answer",
            structuredOutput: undefined,
            usage: null,
        });
        expect(
            parseCliStructuredOutput(
                [
                    JSON.stringify({ type: "stream_event", event: { type: "content_block_delta" } }),
                    JSON.stringify({ type: "assistant", message: { content: [] } }),
                    JSON.stringify({
                        type: "result",
                        structured_output: { action: "final", answer: "Streamed OK" },
                        usage: { input_tokens: 12, output_tokens: 8 },
                    }),
                ].join("\n"),
            ),
        ).toEqual({
            text: "",
            structuredOutput: { action: "final", answer: "Streamed OK" },
            usage: { inputTokens: 12, outputTokens: 8 },
        });
    });
});

describe("Claude CLI structured Mike tool loop (mock CLI)", () => {
    const savedEnv = { ...process.env };
    beforeEach(() => {
        process.env.ALLOW_LOCAL_CLI_ACCOUNTS = "true";
    });
    afterEach(() => {
        process.env = { ...savedEnv };
        setUsageWriterForTests(null);
    });

    it("executes multi-step Mike tools, verifies Windows --json-schema & empty args, strips API keys, and reports usage", async () => {
        process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-leak";

        const mock = await createMockCli(`
            const fs = require("fs");
            const argv = process.argv.slice(2);
            const stdin = fs.readFileSync(0, "utf8");

            // Verify hardening flags & Windows empty-string args & JSON schema round-trip:
            const toolsIdx = argv.indexOf("--tools");
            const settingsIdx = argv.indexOf("--setting-sources");
            const schemaIdx = argv.indexOf("--json-schema");
            const schema = schemaIdx >= 0 ? JSON.parse(argv[schemaIdx + 1]) : null;
            if (
                toolsIdx < 0 || argv[toolsIdx + 1] !== "" ||
                settingsIdx < 0 || argv[settingsIdx + 1] !== "" ||
                !argv.includes("--strict-mcp-config") ||
                !schema || schema.type !== "object" ||
                process.env.ANTHROPIC_API_KEY
            ) {
                console.error("HARDENING_FAILED", JSON.stringify({ argv, hasKey: !!process.env.ANTHROPIC_API_KEY }));
                process.exit(2);
            }

            if (!stdin.includes("Tool result [read_document")) {
                console.log(JSON.stringify({
                    structured_output: {
                        action: "tool_calls",
                        tool_calls: [{ name: "read_document", input: { doc_id: "doc-1" } }],
                    },
                    usage: { input_tokens: 50, output_tokens: 15 },
                }));
            } else {
                console.log(JSON.stringify({
                    structured_output: {
                        action: "final",
                        answer: "Contract term is 24 months [doc-1].",
                    },
                    usage: { input_tokens: 90, output_tokens: 20 },
                }));
            }
        `);

        const tools: OpenAIToolSchema[] = [
            {
                type: "function",
                function: {
                    name: "read_document",
                    description: "Read a document",
                    parameters: {
                        type: "object",
                        properties: { doc_id: { type: "string" } },
                        required: ["doc_id"],
                    },
                },
            },
        ];

        const executedCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
        const recordedUsages: Array<{ usage: TokenUsage; reason: string }> = [];
        let streamedText = "";

        try {
            const result = await runClaudeCliToolLoop(
                {
                    model: "claude-sonnet-5-5",
                    systemPrompt: "You are Mike, a legal assistant.",
                    messages: [{ role: "user", content: "What is the contract term?" }],
                    tools,
                    requireTools: true,
                    runTools: async (calls) => {
                        for (const c of calls) {
                            executedCalls.push({ name: c.name, input: c.input });
                        }
                        return calls.map((c) => ({
                            tool_use_id: c.id,
                            content: "Section 3: The term of this Agreement is 24 months.",
                        }));
                    },
                    callbacks: {
                        onContentDelta: (delta) => {
                            streamedText += delta;
                        },
                        onUsage: (usage, finishReason) => {
                            recordedUsages.push({ usage, reason: finishReason });
                        },
                    },
                },
                { commandOverride: mock.command },
            );

            expect(executedCalls).toEqual([
                { name: "read_document", input: { doc_id: "doc-1" } },
            ]);
            expect(result.fullText).toBe("Contract term is 24 months [doc-1].");
            expect(streamedText).toBe("Contract term is 24 months [doc-1].");
            expect(recordedUsages).toEqual([
                { usage: { inputTokens: 50, outputTokens: 15 }, reason: "tool-calls" },
                { usage: { inputTokens: 90, outputTokens: 20 }, reason: "stop" },
            ]);
        } finally {
            await fsp.rm(mock.dir, { recursive: true, force: true });
        }
    });

    it("fails explicitly when requireTools=true and CLI returns malformed non-JSON output", async () => {
        const mock = await createMockCli(`console.log("not valid json");`);
        try {
            await expect(
                runClaudeCliToolLoop(
                    {
                        model: "claude-sonnet-5-5",
                        systemPrompt: "Curate memory",
                        messages: [{ role: "user", content: "Transcript" }],
                        requireTools: true,
                        tools: [
                            {
                                type: "function",
                                function: {
                                    name: "write_memory_file",
                                    description: "Write memory",
                                    parameters: { type: "object", properties: {} },
                                },
                            },
                        ],
                        runTools: async () => [],
                    },
                    { commandOverride: mock.command },
                ),
            ).rejects.toThrow(CliAccountError);
        } finally {
            await fsp.rm(mock.dir, { recursive: true, force: true });
        }
    });

    it("terminates mock CLI on AbortSignal cancellation and timeout", async () => {
        const mock = await createMockCli(`setInterval(() => {}, 1000);`);
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 150);
        try {
            await expect(
                runCliAccount({
                    provider: "claude",
                    model: "claude-sonnet-5-5",
                    prompt: "hang",
                    signal: controller.signal,
                    timeoutMs: 10_000,
                    commandOverride: mock.command,
                }),
            ).rejects.toThrow(CliAccountError);

            await expect(
                runCliAccount({
                    provider: "claude",
                    model: "claude-sonnet-5-5",
                    prompt: "hang",
                    timeoutMs: 250,
                    commandOverride: mock.command,
                }),
            ).rejects.toThrow(/took too long/i);
        } finally {
            await fsp.rm(mock.dir, { recursive: true, force: true });
        }
    });

    it("routes Claude CLI web search to Mike-enforced search backends and records unpriced claude-cli usage", () => {
        const settings = {
            ...DEFAULT_WEB_SEARCH_SETTINGS,
            enabled: true,
            restrictToAllowedDomains: true,
            allowedDomains: ["laws.boe.gov.sa"],
        };
        expect(
            webSearchPlanFor(settings, "claude-sonnet-5-5", {
                claude: CLI_ACCOUNT_MARKER,
                tavily: "tvly-key",
            }),
        ).toBe("tavily");
        expect(
            webSearchPlanFor(settings, "claude-sonnet-5-5", {
                claude: CLI_ACCOUNT_MARKER,
            }),
        ).toBeNull();

        setUsageWriterForTests(async () => {});
        recordModelUsage({
            context: { userId: "u1", orgId: null, surface: "chat" },
            model: "claude-sonnet-5-5",
            apiKeys: { claude: CLI_ACCOUNT_MARKER, keySources: { claude: "user" } },
            usage: { inputTokens: 100, outputTokens: 20 },
        });
        const rows = bufferedUsageForTests();
        expect(rows).toHaveLength(1);
        expect(rows[0].provider).toBe("claude-cli");
    });

    it("formats single and multi-turn plain prompts cleanly", () => {
        expect(
            cliPrompt({ systemPrompt: "Be brief.", messages: [{ role: "user", content: "Hi" }] }),
        ).toContain("# Message\nHi");
        expect(
            cliPrompt({
                messages: [
                    { role: "user", content: "A" },
                    { role: "assistant", content: "B" },
                    { role: "user", content: "C" },
                ],
            }),
        ).toContain("User: A\n\nAssistant: B\n\nUser: C");
    });

    it("keeps the completed answer when follow-up fails, but still propagates explicit abort", async () => {
        const mock = await createMockCli(`
            const fs = require("fs");
            const stdin = fs.readFileSync(0, "utf8");
            if (stdin.includes("# Follow-up instruction")) {
                if (stdin.includes("WAIT_FOR_ABORT")) {
                    setInterval(() => {}, 1000);
                    return;
                }
                console.error("simulated follow-up CLI failure");
                process.exit(1);
            }
            console.log(JSON.stringify({
                type: "result",
                structured_output: { action: "final", answer: "Final legal summary [1]." },
                usage: { input_tokens: 40, output_tokens: 12 },
            }));
        `);

        const citeTool: OpenAIToolSchema = {
            type: "function",
            function: {
                name: "cite_sources",
                description: "Record citations",
                parameters: { type: "object", properties: {} },
            },
        };

        try {
            let emitted = "";
            const res = await runClaudeCliToolLoop(
                {
                    model: "claude-sonnet-5-5",
                    systemPrompt: "Summarize",
                    messages: [{ role: "user", content: "Summarize" }],
                    tools: [citeTool],
                    runTools: async () => [],
                    followUp: () => ({
                        tool: "cite_sources",
                        instruction: "Record citations for [1].",
                    }),
                    callbacks: {
                        onContentDelta: (delta) => {
                            emitted += delta;
                        },
                    },
                },
                { commandOverride: mock.command },
            );
            expect(res.fullText).toBe("Final legal summary [1].");
            expect(emitted).toBe("Final legal summary [1].");

            // Explicit abort during follow-up must still reject with AbortError.
            const controller = new AbortController();
            setTimeout(() => controller.abort(), 150);
            await expect(
                runClaudeCliToolLoop(
                    {
                        model: "claude-sonnet-5-5",
                        systemPrompt: "Summarize",
                        messages: [{ role: "user", content: "Summarize" }],
                        tools: [citeTool],
                        abortSignal: controller.signal,
                        runTools: async () => [],
                        followUp: () => ({
                            tool: "cite_sources",
                            instruction: "WAIT_FOR_ABORT",
                        }),
                    },
                    { commandOverride: mock.command, timeoutMs: 10_000 },
                ),
            ).rejects.toMatchObject({ name: "AbortError" });
        } finally {
            await fsp.rm(mock.dir, { recursive: true, force: true });
        }
    });

    it("unwinds promptly on AbortSignal while runTools is pending", async () => {
        const mock = await createMockCli(`
            console.log(JSON.stringify({
                type: "result",
                structured_output: {
                    action: "tool_calls",
                    tool_calls: [{ name: "slow_tool", input: {} }],
                },
                usage: { input_tokens: 20, output_tokens: 10 },
            }));
        `);
        const slowTool: OpenAIToolSchema = {
            type: "function",
            function: {
                name: "slow_tool",
                description: "Hangs until aborted",
                parameters: { type: "object", properties: {} },
            },
        };
        const controller = new AbortController();
        const startedAt = Date.now();
        try {
            await expect(
                runClaudeCliToolLoop(
                    {
                        model: "claude-sonnet-5-5",
                        systemPrompt: "Run tool",
                        messages: [{ role: "user", content: "Go" }],
                        tools: [slowTool],
                        abortSignal: controller.signal,
                        runTools: async () => {
                            setTimeout(() => controller.abort(), 100);
                            return new Promise(() => {
                                // Intentionally never resolves.
                            });
                        },
                    },
                    { commandOverride: mock.command },
                ),
            ).rejects.toMatchObject({ name: "AbortError" });
            expect(Date.now() - startedAt).toBeLessThan(3_000);
        } finally {
            await fsp.rm(mock.dir, { recursive: true, force: true });
        }
    });

    it("fails instead of substituting (no output) when runTools omits a tool result", async () => {
        const mock = await createMockCli(`
            console.log(JSON.stringify({
                type: "result",
                structured_output: {
                    action: "tool_calls",
                    tool_calls: [{ name: "read_document", input: { doc_id: "doc-1" } }],
                },
                usage: { input_tokens: 20, output_tokens: 10 },
            }));
        `);
        const readTool: OpenAIToolSchema = {
            type: "function",
            function: {
                name: "read_document",
                description: "Read doc",
                parameters: {
                    type: "object",
                    properties: { doc_id: { type: "string" } },
                    required: ["doc_id"],
                },
            },
        };
        try {
            await expect(
                runClaudeCliToolLoop(
                    {
                        model: "claude-sonnet-5-5",
                        systemPrompt: "Read",
                        messages: [{ role: "user", content: "Read doc-1" }],
                        tools: [readTool],
                        runTools: async () => [],
                    },
                    { commandOverride: mock.command },
                ),
            ).rejects.toThrow(/Tool read_document returned no result for call/i);
        } finally {
            await fsp.rm(mock.dir, { recursive: true, force: true });
        }
    });

    it("forwards real stream-json progress events to onActivity and enforces idle timeout on silent hangs", async () => {
        // Active CLI: emits stream_event every 150ms for 750ms (> idleTimeoutMs: 450ms), then completes.
        const activeMock = await createMockCli(`
            let count = 0;
            const timer = setInterval(() => {
                count += 1;
                console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: count } }));
                if (count >= 5) {
                    clearInterval(timer);
                    console.log(JSON.stringify({
                        type: "result",
                        structured_output: { action: "final", answer: "Long response finished." },
                        usage: { input_tokens: 30, output_tokens: 15 },
                    }));
                }
            }, 150);
        `);
        // Silent CLI: never prints anything.
        const silentMock = await createMockCli(`setInterval(() => {}, 1000);`);

        const dummyTool: OpenAIToolSchema = {
            type: "function",
            function: {
                name: "noop",
                description: "No-op",
                parameters: { type: "object", properties: {} },
            },
        };

        try {
            const onActivity = vi.fn();
            const res = await runClaudeCliToolLoop(
                {
                    model: "claude-sonnet-5-5",
                    systemPrompt: "Answer",
                    messages: [{ role: "user", content: "Slowly answer" }],
                    tools: [dummyTool],
                    runTools: async () => [],
                    callbacks: { onActivity },
                },
                {
                    commandOverride: activeMock.command,
                    timeoutMs: 10_000,
                    firstOutputTimeoutMs: 1_500,
                    idleTimeoutMs: 450,
                },
            );
            expect(res.fullText).toBe("Long response finished.");
            // At least 4 stream_event ticks + result event + loop tick.
            expect(onActivity.mock.calls.length).toBeGreaterThanOrEqual(4);

            const silentStart = Date.now();
            await expect(
                runClaudeCliToolLoop(
                    {
                        model: "claude-sonnet-5-5",
                        systemPrompt: "Answer",
                        messages: [{ role: "user", content: "Hang silently" }],
                        tools: [dummyTool],
                        runTools: async () => [],
                    },
                    {
                        commandOverride: silentMock.command,
                        timeoutMs: 10_000,
                        idleTimeoutMs: 250,
                    },
                ),
            ).rejects.toThrow(/took too long/i);
            expect(Date.now() - silentStart).toBeLessThan(3_000);
        } finally {
            await fsp.rm(activeMock.dir, { recursive: true, force: true });
            await fsp.rm(silentMock.dir, { recursive: true, force: true });
        }
    });

    it("streams thinking_delta, reasoningBlockEnd, and live StructuredOutput answer deltas without duplication", async () => {
        const streamer = new StructuredAnswerStreamer();
        const chunks: string[] = [];
        streamer.push('{"action": "final", ', (c) => chunks.push(c));
        streamer.push('"answer": "Hello \\"Mike\\"\\n', (c) => chunks.push(c));
        streamer.push('Line \\u0032!"}', (c) => chunks.push(c));
        expect(chunks.join("")).toBe('Hello "Mike"\nLine 2!');

        const toolStreamer = new StructuredAnswerStreamer();
        const toolChunks: string[] = [];
        toolStreamer.push('{"action":"tool_calls","tool_calls":[{"name":"noop","input":{}}]}', (c) =>
            toolChunks.push(c),
        );
        expect(toolChunks).toEqual([]);

        const mock = await createMockCli(`
            const fs = require("fs");
            const argv = process.argv.slice(2);
            const spIdx = argv.indexOf("--system-prompt-file");
            const effIdx = argv.indexOf("--effort");
            if (spIdx < 0 || !fs.existsSync(argv[spIdx + 1]) || !fs.readFileSync(argv[spIdx + 1], "utf8").includes("Legal AI")) {
                console.error("MISSING_SYSTEM_PROMPT_FILE");
                process.exit(2);
            }
            if (effIdx < 0 || argv[effIdx + 1] !== "high") {
                console.error("MISSING_EFFORT");
                process.exit(3);
            }
            const emit = (obj) => console.log(JSON.stringify(obj));
            emit({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } });
            emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1. " } } });
            emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 2." } } });
            emit({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
            emit({ type: "stream_event", event: { type: "content_block_start", index: 1, content_block: { type: "tool_use", name: "StructuredOutput" } } });
            emit({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"action":"final","answer":"Streamed ' } } });
            emit({ type: "stream_event", event: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: 'answer."}' } } });
            emit({ type: "stream_event", event: { type: "content_block_stop", index: 1 } });
            emit({
                type: "result",
                stop_reason: "end_turn",
                structured_output: { action: "final", answer: "Streamed answer." },
                usage: { input_tokens: 40, output_tokens: 20 },
            });
        `);

        const dummyTool: OpenAIToolSchema = {
            type: "function",
            function: { name: "noop", description: "No-op", parameters: { type: "object", properties: {} } },
        };

        try {
            const reasoning: string[] = [];
            let reasoningEnds = 0;
            const content: string[] = [];
            const res = await runClaudeCliToolLoop(
                {
                    model: "claude-sonnet-5-5",
                    systemPrompt: "You are Mike, a Legal AI.",
                    reasoning: "high",
                    messages: [{ role: "user", content: "Explain." }],
                    tools: [dummyTool],
                    runTools: async () => [],
                    callbacks: {
                        onReasoningDelta: (d) => reasoning.push(d),
                        onReasoningBlockEnd: () => {
                            reasoningEnds += 1;
                        },
                        onContentDelta: (d) => content.push(d),
                    },
                },
                { commandOverride: mock.command },
            );
            expect(reasoning.join("")).toBe("Step 1. Step 2.");
            expect(reasoningEnds).toBe(1);
            expect(content).toEqual(["Streamed ", "answer."]);
            expect(res.fullText).toBe("Streamed answer.");
        } finally {
            await fsp.rm(mock.dir, { recursive: true, force: true });
        }
    });

    it("surfaces is_error as UserFacingError, handles max_tokens stopNotice, and respects disabledProviders / server policy", async () => {
        expect(new CliAccountError("boom")).toBeInstanceOf(UserFacingError);
        expect(reasoningToCliEffort("none")).toBeUndefined();
        expect(reasoningToCliEffort("xhigh")).toBe("xhigh");

        const errorMock = await createMockCli(`
            console.log(JSON.stringify({
                type: "result",
                is_error: true,
                result: "Authentication expired. Please run claude auth login.",
            }));
        `);
        const maxTokensMock = await createMockCli(`
            console.log(JSON.stringify({
                type: "result",
                stop_reason: "max_tokens",
                structured_output: { action: "final", answer: "Partial text" },
                usage: { input_tokens: 10, output_tokens: 100 },
            }));
        `);

        const dummyTool: OpenAIToolSchema = {
            type: "function",
            function: { name: "noop", description: "No-op", parameters: { type: "object", properties: {} } },
        };

        try {
            await expect(
                runCliAccount({
                    provider: "claude",
                    model: "claude-sonnet-5-5",
                    prompt: "Hi",
                    commandOverride: errorMock.command,
                }),
            ).rejects.toThrow(/Authentication expired/i);

            const content: string[] = [];
            const followUp = vi.fn(() => ({ tool: "noop", instruction: "Should not run" }));
            const truncated = await runClaudeCliToolLoop(
                {
                    model: "claude-sonnet-5-5",
                    systemPrompt: "Answer",
                    messages: [{ role: "user", content: "Write a lot" }],
                    tools: [dummyTool],
                    runTools: async () => [],
                    followUp,
                    callbacks: { onContentDelta: (d) => content.push(d) },
                },
                { commandOverride: maxTokensMock.command },
            );
            expect(truncated.fullText).toContain("Partial text");
            expect(truncated.fullText).toContain("output limit");
            expect(content.join("")).toBe(truncated.fullText);
            // followUpAllowed forbids followUp on length-truncated answers.
            expect(followUp).not.toHaveBeenCalled();

            // Disabled provider must reject even when CLI account marker is saved.
            await expect(
                streamWithProvider({
                    model: "claude-sonnet-5-5",
                    systemPrompt: "Hi",
                    messages: [{ role: "user", content: "Hi" }],
                    apiKeys: { claude: CLI_ACCOUNT_MARKER, disabledProviders: ["claude"] },
                }),
            ).rejects.toThrow(ProviderConfigurationError);

            // When CLI accounts are disabled on a production server, never leak
            // CLI_ACCOUNT_MARKER to the HTTP Anthropic API.
            process.env.NODE_ENV = "production";
            delete process.env.MIKE_DESKTOP_BACKEND;
            delete process.env.ALLOW_LOCAL_CLI_ACCOUNTS;
            await expect(
                completeWithProvider({
                    model: "claude-sonnet-5-5",
                    user: "Hi",
                    apiKeys: { claude: CLI_ACCOUNT_MARKER },
                }),
            ).rejects.toThrow(CliAccountError);
        } finally {
            await fsp.rm(errorMock.dir, { recursive: true, force: true });
            await fsp.rm(maxTokensMock.dir, { recursive: true, force: true });
        }
    });

    it("StructuredAnswerStreamer ignores nested action/answer keys in tool_calls inputs and waits for root action=final", () => {
        const nestedToolCalls = new StructuredAnswerStreamer();
        const nestedChunks: string[] = [];
        const payload = JSON.stringify({
            tool_calls: [
                {
                    name: "draft_clause",
                    input: { action: "final", answer: "MUST NOT LEAK" },
                },
            ],
            action: "tool_calls",
        });
        // Feed in small pieces to exercise incremental scanning across boundaries.
        for (let i = 0; i < payload.length; i += 7) {
            nestedToolCalls.push(payload.slice(i, i + 7), (c) => nestedChunks.push(c));
        }
        expect(nestedChunks).toEqual([]);
        expect(nestedToolCalls.streamedText).toBe("");

        // Root "answer" placed before root "action":"final" must wait until action is confirmed.
        const answerFirst = new StructuredAnswerStreamer();
        const answerFirstChunks: string[] = [];
        answerFirst.push('{"answer":"Delayed ', (c) => answerFirstChunks.push(c));
        expect(answerFirstChunks).toEqual([]);
        answerFirst.push('final","action":"final"}', (c) => answerFirstChunks.push(c));
        expect(answerFirstChunks.join("")).toBe("Delayed final");

        // Root "answer" placed before root "action":"tool_calls" must emit nothing.
        const answerBeforeTools = new StructuredAnswerStreamer();
        const suppressedChunks: string[] = [];
        answerBeforeTools.push('{"answer":"Suppressed","action":"tool_calls"}', (c) =>
            suppressedChunks.push(c),
        );
        expect(suppressedChunks).toEqual([]);
    });

    it("refuses to run when saved CLI connection has switched to API-key auth", async () => {
        const apiKeyMock = await createMockCli(
            `
            if (process.argv[2] === "auth" && process.argv[3] === "status") {
                console.log(JSON.stringify({ loggedIn: true, authMethod: "apiKey" }));
                process.exit(0);
            }
            console.log(JSON.stringify({
                type: "result",
                result: "SHOULD_NOT_RUN",
            }));
            `,
            { handleAuthStatus: false },
        );
        try {
            await expect(
                runCliAccount({
                    provider: "claude",
                    model: "claude-sonnet-5-5",
                    prompt: "Hi",
                    commandOverride: apiKeyMock.command,
                }),
            ).rejects.toThrow(/API key/i);
        } finally {
            await fsp.rm(apiKeyMock.dir, { recursive: true, force: true });
        }
    });

    it("uses first-output timeout before first progress and switches to chunk idle timeout afterwards", async () => {
        const defaults = resolveCliDeadlines();
        expect(defaults.firstOutputTimeoutMs).toBe(120_000);
        expect(defaults.idleTimeoutMs).toBe(60_000);
        expect(defaults.firstOutputTimeoutMs).toBeGreaterThan(75_000);

        // First progress arrives at 400ms (> idleTimeoutMs 250ms, < firstOutputTimeoutMs 1500ms),
        // then finishes quickly within 80ms -> must succeed.
        const slowFirstMock = await createMockCli(`
            setTimeout(() => {
                console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0 } }));
                setTimeout(() => {
                    console.log(JSON.stringify({
                        type: "result",
                        result: "Slow first chunk OK",
                        usage: { input_tokens: 5, output_tokens: 5 },
                    }));
                }, 80);
            }, 400);
        `);
        // Emits first progress promptly, then hangs longer than idleTimeoutMs (250ms) -> must time out.
        const stallAfterFirstMock = await createMockCli(`
            console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0 } }));
            setInterval(() => {}, 1000);
        `);
        try {
            const ok = await runCliAccount({
                provider: "claude",
                model: "claude-sonnet-5-5",
                prompt: "Hi",
                timeoutMs: 10_000,
                firstOutputTimeoutMs: 1_500,
                idleTimeoutMs: 250,
                commandOverride: slowFirstMock.command,
            });
            expect(ok.text).toBe("Slow first chunk OK");

            await expect(
                runCliAccount({
                    provider: "claude",
                    model: "claude-sonnet-5-5",
                    prompt: "Hi",
                    timeoutMs: 10_000,
                    firstOutputTimeoutMs: 1_500,
                    idleTimeoutMs: 250,
                    commandOverride: stallAfterFirstMock.command,
                }),
            ).rejects.toThrow(/took too long/i);
        } finally {
            await fsp.rm(slowFirstMock.dir, { recursive: true, force: true });
            await fsp.rm(stallAfterFirstMock.dir, { recursive: true, force: true });
        }
    });

    it("preserves final stream-json result past OUTPUT_LIMIT_BYTES and errors when stream-json ends without result", async () => {
        expect(() =>
            parseCliStructuredOutput(
                [
                    JSON.stringify({ type: "system", subtype: "init" }),
                    JSON.stringify({ type: "stream_event", event: { type: "content_block_delta" } }),
                ].join("\n"),
            ),
        ).toThrow(CliAccountError);

        const noResultMock = await createMockCli(`
            console.log(JSON.stringify({ type: "system", subtype: "init" }));
            console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } } }));
        `);
        // Emit >4MB of stream_event lines before the final result event.
        const hugeOutputMock = await createMockCli(`
            const pad = "x".repeat(64 * 1024);
            for (let i = 0; i < 72; i++) {
                console.log(JSON.stringify({ type: "stream_event", event: { type: "ping", pad } }));
            }
            console.log(JSON.stringify({
                type: "result",
                structured_output: { action: "final", answer: "Survived 4MB cap" },
                usage: { input_tokens: 123, output_tokens: 45 },
            }));
        `);
        try {
            await expect(
                runCliAccount({
                    provider: "claude",
                    model: "claude-sonnet-5-5",
                    prompt: "Hi",
                    commandOverride: noResultMock.command,
                }),
            ).rejects.toThrow(/final result/i);

            const big = await runCliAccount({
                provider: "claude",
                model: "claude-sonnet-5-5",
                prompt: "Hi",
                commandOverride: hugeOutputMock.command,
            });
            expect(big.structuredOutput).toEqual({ action: "final", answer: "Survived 4MB cap" });
            expect(big.usage).toEqual({ inputTokens: 123, outputTokens: 45 });
        } finally {
            await fsp.rm(noResultMock.dir, { recursive: true, force: true });
            await fsp.rm(hugeOutputMock.dir, { recursive: true, force: true });
        }
    });

    it("rejects tool_calls on forced-final step and reports interrupted usage on parseToolTurn or forced-final errors", async () => {
        const forcedFinalToolsMock = await createMockCli(`
            console.log(JSON.stringify({
                type: "result",
                structured_output: {
                    action: "tool_calls",
                    tool_calls: [{ name: "noop", input: {} }],
                },
                usage: { input_tokens: 33, output_tokens: 11 },
            }));
        `);
        const badStructuredMock = await createMockCli(`
            console.log(JSON.stringify({
                type: "result",
                result: "plain text instead of structured tool turn",
                usage: { input_tokens: 44, output_tokens: 22 },
            }));
        `);
        const dummyTool: OpenAIToolSchema = {
            type: "function",
            function: {
                name: "noop",
                description: "No-op",
                parameters: { type: "object", properties: {} },
            },
        };
        try {
            const forcedUsages: Array<{ usage: TokenUsage; reason: string }> = [];
            await expect(
                runClaudeCliToolLoop(
                    {
                        model: "claude-sonnet-5-5",
                        systemPrompt: "Answer",
                        messages: [{ role: "user", content: "Finish now" }],
                        tools: [dummyTool],
                        maxIterations: 1,
                        finishWithoutToolsOnLastStep: true,
                        runTools: async () => [],
                        callbacks: {
                            onUsage: (usage, reason) => forcedUsages.push({ usage, reason }),
                        },
                    },
                    { commandOverride: forcedFinalToolsMock.command },
                ),
            ).rejects.toThrow(CliAccountError);
            expect(forcedUsages).toEqual([
                { usage: { inputTokens: 33, outputTokens: 11 }, reason: "interrupted" },
            ]);

            const parseErrUsages: Array<{ usage: TokenUsage; reason: string }> = [];
            await expect(
                runClaudeCliToolLoop(
                    {
                        model: "claude-sonnet-5-5",
                        systemPrompt: "Answer",
                        messages: [{ role: "user", content: "Require structured" }],
                        tools: [dummyTool],
                        requireTools: true,
                        runTools: async () => [],
                        callbacks: {
                            onUsage: (usage, reason) => parseErrUsages.push({ usage, reason }),
                        },
                    },
                    { commandOverride: badStructuredMock.command },
                ),
            ).rejects.toThrow(CliAccountError);
            expect(parseErrUsages).toEqual([
                { usage: { inputTokens: 44, outputTokens: 22 }, reason: "interrupted" },
            ]);
        } finally {
            await fsp.rm(forcedFinalToolsMock.dir, { recursive: true, force: true });
            await fsp.rm(badStructuredMock.dir, { recursive: true, force: true });
        }
    });
});

// Keep vi referenced for potential future spies without unused import warnings.
void vi;
