import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProviderConfigurationError } from "../llm/providerErrors";
import { streamWithProvider } from "../llm/providers";
import {
    bufferedUsageForTests,
    recordModelUsage,
    setUsageWriterForTests,
} from "../llm/usageRecorder";
import {
    CliAccountError,
    buildCliArgs,
    classifyClaudeAuthStatus,
    classifyCodexAuthStatus,
    classifyGeminiAuthFiles,
    cliAccountsAllowed,
    cliPrompt,
    parseCliStructuredOutput,
    quoteWinArg,
    runCliAccount,
    sanitizedCliEnv,
} from "./cliBridge";
import { CLI_ACCOUNT_MARKER, isCliAccountMarker, isCliAccountProvider } from "./types";

const IS_WINDOWS = process.platform === "win32";

/** Creates a mock executable (.cmd on Windows, sh script on POSIX) running a Node script. */
async function createMockCli(jsSource: string): Promise<{ dir: string; command: string }> {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "mike-mock-cli-"));
    const scriptPath = path.join(dir, "mock.cjs");
    await fsp.writeFile(scriptPath, jsSource, "utf8");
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

describe("cli account marker", () => {
    it("recognises only the exact marker", () => {
        expect(isCliAccountMarker(CLI_ACCOUNT_MARKER)).toBe(true);
        expect(isCliAccountMarker(`  ${CLI_ACCOUNT_MARKER}\n`)).toBe(true);
        expect(isCliAccountMarker("sk-ant-api03-real-key")).toBe(false);
        expect(isCliAccountMarker(null)).toBe(false);
        expect(isCliAccountMarker(undefined)).toBe(false);
    });

    it("supports claude, openai and gemini only", () => {
        expect(isCliAccountProvider("claude")).toBe(true);
        expect(isCliAccountProvider("openai")).toBe(true);
        expect(isCliAccountProvider("gemini")).toBe(true);
        expect(isCliAccountProvider("mistral")).toBe(false);
        expect(isCliAccountProvider("custom")).toBe(false);
    });
});

describe("cliAccountsAllowed", () => {
    const saved = { ...process.env };
    afterEach(() => {
        process.env = { ...saved };
    });

    it("is off on a production server unless the operator opts in", () => {
        process.env.NODE_ENV = "production";
        delete process.env.MIKE_DESKTOP_BACKEND;
        delete process.env.ALLOW_LOCAL_CLI_ACCOUNTS;
        expect(cliAccountsAllowed()).toBe(false);
        process.env.ALLOW_LOCAL_CLI_ACCOUNTS = "true";
        expect(cliAccountsAllowed()).toBe(true);
    });

    it("is on in development and on the desktop", () => {
        delete process.env.ALLOW_LOCAL_CLI_ACCOUNTS;
        process.env.NODE_ENV = "development";
        expect(cliAccountsAllowed()).toBe(true);
        process.env.NODE_ENV = "production";
        process.env.MIKE_DESKTOP_BACKEND = "1";
        expect(cliAccountsAllowed()).toBe(true);
    });

    it("can be switched off explicitly", () => {
        process.env.NODE_ENV = "development";
        process.env.ALLOW_LOCAL_CLI_ACCOUNTS = "false";
        expect(cliAccountsAllowed()).toBe(false);
    });
});

describe("tool and MCP disabling arguments & env sanitization", () => {
    it("disables tools, MCP, settings, and slash commands for Claude", () => {
        const args = buildCliArgs({
            provider: "claude",
            model: "claude-sonnet-5-5",
            emptyMcpPath: "/tmp/empty-mcp.json",
            outputFile: "/tmp/out.txt",
        });
        expect(args).toContain("--tools");
        expect(args[args.indexOf("--tools") + 1]).toBe("");
        expect(args).toContain("--strict-mcp-config");
        expect(args).toContain("--mcp-config");
        expect(args[args.indexOf("--mcp-config") + 1]).toBe("/tmp/empty-mcp.json");
        expect(args).toContain("--setting-sources");
        expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
        expect(args).toContain("--disable-slash-commands");
        expect(args).toContain("--no-session-persistence");
        expect(args).toContain("--output-format");
        expect(args[args.indexOf("--output-format") + 1]).toBe("json");
    });

    it("disables shell, patch, web search, and MCP for Codex", () => {
        const args = buildCliArgs({
            provider: "openai",
            model: "gpt-6.1-sol",
            emptyMcpPath: "/tmp/empty-mcp.json",
            outputFile: "/tmp/out.txt",
        });
        expect(args).toContain("--sandbox");
        expect(args[args.indexOf("--sandbox") + 1]).toBe("read-only");
        expect(args).toContain("--json");
        expect(args).toContain('approval_policy="never"');
        expect(args).toContain('web_search="disabled"');
        expect(args).toContain("mcp_servers={}");
        expect(args).toContain("features.shell_tool=false");
        expect(args).toContain("features.unified_exec=false");
        expect(args).toContain("features.apply_patch_freeform=false");
    });

    it("disables extensions and MCP for Gemini", () => {
        const args = buildCliArgs({
            provider: "gemini",
            model: "gemini-3.8-flash",
            emptyMcpPath: "/tmp/empty-mcp.json",
            outputFile: "/tmp/out.txt",
        });
        expect(args).toContain("--extensions");
        expect(args[args.indexOf("--extensions") + 1]).toBe("");
        expect(args).toContain("--allowed-mcp-server-names");
        expect(args[args.indexOf("--allowed-mcp-server-names") + 1]).toBe("");
        expect(args).toContain("--approval-mode");
        expect(args[args.indexOf("--approval-mode") + 1]).toBe("plan");
        expect(args).toContain("-o");
        expect(args[args.indexOf("-o") + 1]).toBe("json");
    });

    it("preserves empty string arguments on Windows quoting", () => {
        expect(quoteWinArg("")).toBe('""');
        expect(quoteWinArg("--tools")).toBe("--tools");
        expect(quoteWinArg('approval_policy="never"')).toBe('"approval_policy=\\"never\\""');
    });

    it("strips inherited API key env vars from CLI child environments", () => {
        const env = sanitizedCliEnv(
            {},
            {
                PATH: "/usr/bin",
                ANTHROPIC_API_KEY: "sk-ant-secret",
                ANTHROPIC_AUTH_TOKEN: "tok",
                OPENAI_API_KEY: "sk-openai-secret",
                GEMINI_API_KEY: "gem-secret",
                GOOGLE_API_KEY: "goog-secret",
            },
        );
        expect(env.ANTHROPIC_API_KEY).toBeUndefined();
        expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
        expect(env.OPENAI_API_KEY).toBeUndefined();
        expect(env.GEMINI_API_KEY).toBeUndefined();
        expect(env.GOOGLE_API_KEY).toBeUndefined();
        expect(env.PATH).toBe("/usr/bin");
    });
});

describe("auth type classification", () => {
    it("distinguishes subscription vs API key auth for Claude and Codex", () => {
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

        expect(classifyCodexAuthStatus(0, "", "Logged in using ChatGPT")).toMatchObject({
            loggedIn: true,
            authType: "subscription",
        });
        expect(classifyCodexAuthStatus(0, "", "Logged in using an API key")).toMatchObject({
            loggedIn: true,
            authType: "api_key",
        });
    });

    it("classifies Gemini auth files without treating GEMINI_API_KEY env as subscription", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mike-gem-auth-"));
        try {
            expect(classifyGeminiAuthFiles(dir)).toMatchObject({
                loggedIn: false,
                authType: "unknown",
            });
            fs.writeFileSync(
                path.join(dir, "settings.json"),
                JSON.stringify({ security: { auth: { selectedType: "gemini-api-key" } } }),
            );
            expect(classifyGeminiAuthFiles(dir)).toMatchObject({
                loggedIn: true,
                authType: "api_key",
            });
            fs.writeFileSync(
                path.join(dir, "settings.json"),
                JSON.stringify({ security: { auth: { selectedType: "oauth-personal" } } }),
            );
            fs.writeFileSync(path.join(dir, "oauth_creds.json"), "{}");
            expect(classifyGeminiAuthFiles(dir)).toMatchObject({
                loggedIn: true,
                authType: "subscription",
            });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("structured output and usage extraction", () => {
    it("extracts Claude, Codex, and Gemini usage when present and returns null when absent", () => {
        expect(
            parseCliStructuredOutput(
                "claude",
                JSON.stringify({
                    result: "Hello",
                    usage: {
                        input_tokens: 100,
                        output_tokens: 25,
                        cache_read_input_tokens: 40,
                        cache_creation_input_tokens: 10,
                    },
                }),
            ),
        ).toEqual({
            text: "Hello",
            usage: {
                inputTokens: 150,
                outputTokens: 25,
                cacheReadTokens: 40,
                cacheWriteTokens: 10,
            },
        });
        expect(
            parseCliStructuredOutput("claude", JSON.stringify({ result: "No usage" })),
        ).toEqual({ text: "No usage", usage: null });

        const codexJsonl = [
            JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done" } }),
            JSON.stringify({
                type: "turn.completed",
                usage: { input_tokens: 80, cached_input_tokens: 20, output_tokens: 15 },
            }),
        ].join("\n");
        expect(parseCliStructuredOutput("openai", codexJsonl)).toEqual({
            text: "Done",
            usage: { inputTokens: 80, outputTokens: 15, cacheReadTokens: 20 },
        });
        expect(parseCliStructuredOutput("openai", "", "Fallback text")).toEqual({
            text: "Fallback text",
            usage: null,
        });

        expect(
            parseCliStructuredOutput(
                "gemini",
                JSON.stringify({
                    response: "Hi",
                    stats: {
                        models: {
                            "gemini-2.5-flash": {
                                tokens: { prompt: 50, candidates: 12, cached: 5 },
                            },
                        },
                    },
                }),
            ),
        ).toEqual({
            text: "Hi",
            usage: { inputTokens: 50, outputTokens: 12, cacheReadTokens: 5 },
        });
    });
});

describe("mock CLI execution: args, env, cancellation, and timeout", () => {
    const savedEnv = { ...process.env };
    afterEach(() => {
        process.env = { ...savedEnv };
    });

    it("passes empty-string tool flags, strips inherited API keys, and parses structured usage", async () => {
        process.env.NODE_ENV = "development";
        process.env.ANTHROPIC_API_KEY = "sk-ant-should-not-leak";
        const mock = await createMockCli(`
            const argv = process.argv.slice(2);
            const toolsIdx = argv.indexOf("--tools");
            const settingsIdx = argv.indexOf("--setting-sources");
            const mcpIdx = argv.indexOf("--mcp-config");
            const mcpJson = mcpIdx >= 0 ? require("fs").readFileSync(argv[mcpIdx + 1], "utf8") : "";
            const ok =
                toolsIdx >= 0 && argv[toolsIdx + 1] === "" &&
                settingsIdx >= 0 && argv[settingsIdx + 1] === "" &&
                argv.includes("--strict-mcp-config") &&
                mcpJson.includes('"mcpServers":{}') &&
                !process.env.ANTHROPIC_API_KEY;
            if (!ok) {
                console.error("BAD_ARGS", JSON.stringify({ argv, hasKey: !!process.env.ANTHROPIC_API_KEY, mcpJson }));
                process.exit(2);
            }
            console.log(JSON.stringify({ result: "verified", usage: { input_tokens: 12, output_tokens: 4 } }));
        `);
        try {
            const res = await runCliAccount({
                provider: "claude",
                model: "claude-sonnet-5-5",
                prompt: "hi",
                commandOverride: mock.command,
            });
            expect(res).toEqual({
                text: "verified",
                usage: { inputTokens: 12, outputTokens: 4 },
            });
        } finally {
            await fsp.rm(mock.dir, { recursive: true, force: true });
        }
    });

    it("terminates mock CLI on AbortSignal cancellation", async () => {
        process.env.NODE_ENV = "development";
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
        } finally {
            await fsp.rm(mock.dir, { recursive: true, force: true });
        }
    });

    it("terminates mock CLI when timeout expires", async () => {
        process.env.NODE_ENV = "development";
        const mock = await createMockCli(`setInterval(() => {}, 1000);`);
        try {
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
});

describe("CLI capability enforcement & usage recording", () => {
    const savedEnv = { ...process.env };
    afterEach(() => {
        process.env = { ...savedEnv };
        setUsageWriterForTests(null);
    });

    it("rejects requireTools tasks (such as memory curation) explicitly in CLI mode", async () => {
        process.env.NODE_ENV = "development";
        await expect(
            streamWithProvider({
                model: "claude-sonnet-5-5",
                systemPrompt: "Curate memory",
                messages: [{ role: "user", content: "Transcript" }],
                requireTools: true,
                apiKeys: { claude: CLI_ACCOUNT_MARKER },
            }),
        ).rejects.toThrow(ProviderConfigurationError);
    });

    it("records CLI account usage under *-cli provider so it is not priced at API rates", () => {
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
        expect(rows[0].input_tokens).toBe(100);
        expect(rows[0].output_tokens).toBe(20);
    });
});

describe("cliPrompt", () => {
    it("sends a single message without a transcript", () => {
        const prompt = cliPrompt({ systemPrompt: "Be brief.", messages: [{ role: "user", content: "Hi" }] });
        expect(prompt).toContain("Be brief.");
        expect(prompt).toContain("# Message\nHi");
        expect(prompt).not.toContain("# Conversation");
    });

    it("writes a multi-turn conversation as a transcript", () => {
        const prompt = cliPrompt({
            messages: [
                { role: "user", content: "A" },
                { role: "assistant", content: "B" },
                { role: "user", content: "C" },
            ],
        });
        expect(prompt).toContain("User: A\n\nAssistant: B\n\nUser: C");
        expect(prompt).toContain("Reply as the Assistant");
    });
});
