import { randomUUID } from "node:crypto";
import { abortable } from "../abortable";
import {
    DEFAULT_MAX_ITERATIONS,
    FOLLOW_UP_FINISH_REASON,
    INTERRUPTED_FINISH_REASON,
    followUpAllowed,
    guardAbortShaped,
    logFollowUpFailure,
    missingToolResultError,
    normalizeToolInput,
    rethrowable,
    stopNotice,
    streamAbortedError,
} from "../llm/shared";
import { loadToolInputChecker } from "../llm/toolInputValidation";
import type {
    NormalizedToolCall,
    NormalizedToolResult,
    OpenAIToolSchema,
    StreamChatParams,
    StreamChatResult,
} from "../llm/types";
import {
    CliAccountError,
    assertCliSubscriptionAuth,
    cliPrompt,
    runCliAccount,
} from "./cliBridge";

/**
 * JSON Schema enforced on each Claude CLI turn when Mike tools are active.
 * Kept compact and free of special shell characters so it passes cleanly on
 * both Windows (`cmd.exe`) and POSIX.
 */
export const MIKE_TOOL_TURN_SCHEMA: Record<string, unknown> = {
    type: "object",
    properties: {
        action: { type: "string", enum: ["tool_calls", "final"] },
        text: { type: "string" },
        tool_calls: {
            type: "array",
            items: {
                type: "object",
                properties: {
                    name: { type: "string" },
                    input: { type: "object" },
                },
                required: ["name", "input"],
            },
        },
        answer: { type: "string" },
    },
    required: ["action"],
};

type ParsedToolTurn =
    | {
          action: "tool_calls";
          calls: Array<{ name: string; input: Record<string, unknown> }>;
          text?: string;
      }
    | { action: "final"; answer: string };

type TranscriptStep = {
    calls: NormalizedToolCall[];
    results: NormalizedToolResult[];
};

function parseToolTurn(
    structured: unknown,
    fallbackText: string,
    requireStructured: boolean,
): ParsedToolTurn {
    if (structured && typeof structured === "object" && !Array.isArray(structured)) {
        const record = structured as {
            action?: unknown;
            text?: unknown;
            tool_calls?: unknown;
            answer?: unknown;
        };
        if (record.action === "tool_calls" && Array.isArray(record.tool_calls)) {
            const calls = record.tool_calls
                .filter(
                    (item): item is { name: string; input?: unknown } =>
                        !!item &&
                        typeof item === "object" &&
                        typeof (item as { name?: unknown }).name === "string" &&
                        !!(item as { name: string }).name.trim(),
                )
                .map((item) => ({
                    name: item.name.trim(),
                    input: normalizeToolInput(item.input),
                }));
            if (calls.length > 0) {
                const text =
                    typeof record.text === "string" && record.text.length > 0
                        ? record.text
                        : undefined;
                return { action: "tool_calls", calls, ...(text ? { text } : {}) };
            }
        }
        if (record.action === "final" && typeof record.answer === "string") {
            return { action: "final", answer: record.answer };
        }
        if (typeof record.answer === "string" && record.answer.trim()) {
            return { action: "final", answer: record.answer };
        }
    }
    if (requireStructured) {
        throw new CliAccountError(
            "Claude CLI did not return a valid structured tool response for a tool-required task.",
        );
    }
    return { action: "final", answer: fallbackText };
}

function buildToolStepPrompt(args: {
    messages: StreamChatParams["messages"];
    tools: readonly OpenAIToolSchema[];
    steps: readonly TranscriptStep[];
    extraUserInstruction?: string;
    mustFinishWithoutTools?: boolean;
}): string {
    const parts: string[] = [];

    if (args.mustFinishWithoutTools || args.tools.length === 0) {
        parts.push(
            "# Response format\nNo tools are available on this final step. Return JSON with action \"final\" and your complete response in \"answer\".",
        );
    } else {
        const toolCatalog = args.tools.map((t) => ({
            name: t.function.name,
            description: t.function.description,
            parameters: t.function.parameters,
        }));
        parts.push(
            [
                "# Mike tools",
                "You do NOT have shell or filesystem tools; use ONLY the Mike tools listed below.",
                "To invoke one or more Mike tools, respond with JSON: {\"action\":\"tool_calls\",\"tool_calls\":[{\"name\":\"<tool_name>\",\"input\":{...}}]}.",
                "When you have enough information to answer the user (or no tool call is needed), respond with JSON: {\"action\":\"final\",\"answer\":\"<your response>\"}.",
                "Available tools (JSON schema):",
                JSON.stringify(toolCatalog),
            ].join("\n"),
        );
    }

    const convoLines = args.messages.map(
        (m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`,
    );
    parts.push(`# Conversation\n${convoLines.join("\n\n")}`);

    if (args.steps.length > 0) {
        const stepBlocks = args.steps.map((step, index) => {
            const called = JSON.stringify(
                step.calls.map((c) => ({ id: c.id, name: c.name, input: c.input })),
            );
            const resultById = new Map(step.results.map((r) => [r.tool_use_id, r.content]));
            const outputs = step.calls
                .map((c) => {
                    const content = resultById.get(c.id);
                    if (content === undefined) {
                        throw missingToolResultError(c);
                    }
                    return `Tool result [${c.name} / ${c.id}]:\n${content}`;
                })
                .join("\n\n");
            return `## Step ${index + 1}\nAssistant tool_calls: ${called}\n\n${outputs}`;
        });
        parts.push(`# Tool execution history\n${stepBlocks.join("\n\n")}`);
    }

    if (args.extraUserInstruction) {
        parts.push(`# Follow-up instruction\n${args.extraUserInstruction}`);
    }

    return parts.join("\n\n");
}

/**
 * Runs a full Mike chat/tool turn through the official `claude` CLI while
 * keeping built-in CLI tools and external MCP servers disabled.
 */
export async function runClaudeCliToolLoop(
    params: StreamChatParams,
    options?: {
        commandOverride?: string;
        timeoutMs?: number;
        firstOutputTimeoutMs?: number;
        idleTimeoutMs?: number;
    },
): Promise<StreamChatResult> {
    const tools = params.tools ?? [];
    const runTools = params.runTools;
    const onActivity = () => params.callbacks?.onActivity?.();

    const emitStopNotice = (notice: string): string => {
        if (!notice) return "";
        if (params.callbacks?.onStopNotice) params.callbacks.onStopNotice(notice);
        else params.callbacks?.onContentDelta?.(notice);
        return notice;
    };

    const finishReasonFromStop = (stopReason?: string): string =>
        stopReason === "max_tokens" ? "length" : "stop";

    // Plain chat (no Mike tools declared): single un-schematized CLI call.
    if (!tools.length || !runTools) {
        if (params.requireTools) {
            throw new CliAccountError(
                "This task requires tools, but no tool definitions or runner were provided.",
            );
        }
        let res;
        try {
            res = await runCliAccount({
                provider: "claude",
                model: params.model,
                systemPrompt: params.systemPrompt,
                reasoning: params.reasoning,
                prompt: cliPrompt({
                    messages: params.messages,
                }),
                signal: params.abortSignal,
                timeoutMs: options?.timeoutMs,
                firstOutputTimeoutMs: options?.firstOutputTimeoutMs,
                idleTimeoutMs: options?.idleTimeoutMs,
                commandOverride: options?.commandOverride,
                onActivity,
                onText: (chunk) => {
                    onActivity();
                    params.callbacks?.onContentDelta?.(chunk);
                },
                onReasoningDelta: (chunk) => {
                    onActivity();
                    params.callbacks?.onReasoningDelta?.(chunk);
                },
                onReasoningBlockEnd: () => {
                    params.callbacks?.onReasoningBlockEnd?.();
                },
            });
        } catch (error) {
            if (params.abortSignal?.aborted) throw streamAbortedError();
            throw error;
        }
        const finishReason = finishReasonFromStop(res.stopReason);
        if (res.usage) {
            params.callbacks?.onUsage?.(res.usage, finishReason);
        }
        let plainText = res.text;
        const notice = stopNotice(1, 1, finishReason, res.stopReason);
        if (notice) {
            plainText += emitStopNotice(notice);
        }
        return { fullText: plainText };
    }

    const maxIterations = Math.max(1, params.maxIterations ?? DEFAULT_MAX_ITERATIONS);
    try {
        await assertCliSubscriptionAuth("claude", {
            commandOverride: options?.commandOverride,
            signal: params.abortSignal,
            timeoutMs: options?.timeoutMs,
        });
    } catch (error) {
        if (params.abortSignal?.aborted) throw streamAbortedError();
        throw error;
    }
    const checker = await loadToolInputChecker();
    const declaredNames = new Set(tools.map((t) => t.function.name));
    const validators = new Map(
        tools.map((t) => [
            t.function.name,
            checker?.(t.function.name, t.function.parameters),
        ]),
    );

    const steps: TranscriptStep[] = [];
    let fullText = "";

    const executeToolBatch = async (
        requested: Array<{ name: string; input: Record<string, unknown> }>,
        allowedNames: ReadonlySet<string>,
    ): Promise<TranscriptStep> => {
        const allCalls: NormalizedToolCall[] = [];
        const validCalls: NormalizedToolCall[] = [];
        const syntheticResults: NormalizedToolResult[] = [];

        for (const item of requested) {
            const id = `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
            params.callbacks?.onToolInputStart?.({ id, name: item.name });

            if (!allowedNames.has(item.name)) {
                const invalidCall: NormalizedToolCall = {
                    id,
                    name: item.name,
                    input: item.input,
                    invalid: true,
                };
                allCalls.push(invalidCall);
                params.callbacks?.onToolCallStart?.(invalidCall);
                syntheticResults.push({
                    tool_use_id: id,
                    content: `Model tried to call unavailable tool '${item.name}'. Available tools: ${[...allowedNames].join(", ")}.`,
                });
                continue;
            }

            const check = validators.get(item.name)?.(item.input);
            if (check && !check.success) {
                const invalidCall: NormalizedToolCall = {
                    id,
                    name: item.name,
                    input: item.input,
                    invalid: true,
                };
                allCalls.push(invalidCall);
                params.callbacks?.onToolCallStart?.(invalidCall);
                syntheticResults.push({
                    tool_use_id: id,
                    content: `Invalid input for tool ${item.name}: ${check.error}`,
                });
                continue;
            }

            const validCall: NormalizedToolCall = {
                id,
                name: item.name,
                input: item.input,
            };
            allCalls.push(validCall);
            validCalls.push(validCall);
            params.callbacks?.onToolCallStart?.(validCall);
        }

        let executedResults: NormalizedToolResult[] = [];
        if (validCalls.length > 0) {
            if (params.abortSignal?.aborted) {
                throw streamAbortedError();
            }
            try {
                executedResults = params.abortSignal
                    ? await abortable(runTools(validCalls), params.abortSignal)
                    : await runTools(validCalls);
            } catch (error) {
                if (params.abortSignal?.aborted) {
                    throw streamAbortedError();
                }
                throw guardAbortShaped(rethrowable(error, "Claude"), params.abortSignal);
            }
            const returnedIds = new Set(executedResults.map((r) => r.tool_use_id));
            for (const call of validCalls) {
                if (!returnedIds.has(call.id)) {
                    throw missingToolResultError(call);
                }
            }
        }
        return {
            calls: allCalls,
            results: [...syntheticResults, ...executedResults],
        };
    };

    for (let iteration = 0; iteration < maxIterations; iteration++) {
        if (params.abortSignal?.aborted) throw streamAbortedError();
        const isLastStep = iteration === maxIterations - 1;
        const mustFinishWithoutTools =
            isLastStep && params.finishWithoutToolsOnLastStep === true;

        const prompt = buildToolStepPrompt({
            messages: params.messages,
            tools: mustFinishWithoutTools ? [] : tools,
            steps,
            mustFinishWithoutTools,
        });

        let res;
        try {
            res = await runCliAccount({
                provider: "claude",
                model: params.model,
                systemPrompt: params.systemPrompt,
                reasoning: params.reasoning,
                prompt,
                jsonSchema: MIKE_TOOL_TURN_SCHEMA,
                signal: params.abortSignal,
                timeoutMs: options?.timeoutMs,
                firstOutputTimeoutMs: options?.firstOutputTimeoutMs,
                idleTimeoutMs: options?.idleTimeoutMs,
                commandOverride: options?.commandOverride,
                skipAuthCheck: true,
                onActivity,
                onText: (chunk) => {
                    onActivity();
                    params.callbacks?.onContentDelta?.(chunk);
                },
                onReasoningDelta: (chunk) => {
                    onActivity();
                    params.callbacks?.onReasoningDelta?.(chunk);
                },
                onReasoningBlockEnd: () => {
                    params.callbacks?.onReasoningBlockEnd?.();
                },
            });
        } catch (error) {
            if (params.abortSignal?.aborted) throw streamAbortedError();
            throw error;
        }
        onActivity();

        let turn: ParsedToolTurn;
        try {
            turn = parseToolTurn(
                res.structuredOutput,
                res.text,
                params.requireTools === true,
            );
        } catch (error) {
            if (res.usage) {
                params.callbacks?.onUsage?.(res.usage, INTERRUPTED_FINISH_REASON);
            }
            throw error;
        }

        if (turn.action === "tool_calls" && !mustFinishWithoutTools) {
            if (turn.text) {
                fullText += turn.text;
                params.callbacks?.onContentDelta?.(turn.text);
            }
            try {
                const stepRecord = await executeToolBatch(turn.calls, declaredNames);
                steps.push(stepRecord);
                if (res.usage) {
                    params.callbacks?.onUsage?.(res.usage, "tool-calls");
                }
            } catch (error) {
                if (res.usage) {
                    params.callbacks?.onUsage?.(res.usage, INTERRUPTED_FINISH_REASON);
                }
                throw error;
            }
            continue;
        }

        if (turn.action !== "final") {
            if (res.usage) {
                params.callbacks?.onUsage?.(res.usage, INTERRUPTED_FINISH_REASON);
            }
            throw new CliAccountError(
                "Claude CLI requested tool calls on a final step where tools are not allowed.",
            );
        }

        const answer = turn.answer;
        const finishReason = finishReasonFromStop(res.stopReason);
        if (res.usage) {
            params.callbacks?.onUsage?.(res.usage, finishReason);
        }
        fullText += answer;
        if (answer) {
            const alreadyStreamed = res.streamedText ?? "";
            if (!alreadyStreamed) {
                params.callbacks?.onContentDelta?.(answer);
            } else if (
                answer.startsWith(alreadyStreamed) &&
                answer.length > alreadyStreamed.length
            ) {
                params.callbacks?.onContentDelta?.(answer.slice(alreadyStreamed.length));
            }
        }

        const notice = stopNotice(
            iteration + 1,
            maxIterations,
            finishReason,
            res.stopReason,
        );
        if (notice) {
            fullText += emitStopNotice(notice);
        }

        // Optional follow-up tool step (e.g., cite_sources repair).
        // A non-abort failure here must keep the already-emitted answer.
        const followUp = followUpAllowed({
            notice,
            lastFinishReason: finishReason,
            finishWithoutToolsOnLastStep: params.finishWithoutToolsOnLastStep,
            iterations: iteration + 1,
            maxIterations,
        })
            ? (params.followUp?.(fullText) ?? null)
            : null;
        if (followUp) {
            const followUpTool = tools.find(
                (t) => t.function.name === followUp.tool,
            );
            if (followUpTool) {
                if (params.abortSignal?.aborted) throw streamAbortedError();
                try {
                    const fuPrompt = buildToolStepPrompt({
                        messages: [
                            ...params.messages,
                            { role: "assistant", content: fullText },
                        ],
                        tools: [followUpTool],
                        steps,
                        extraUserInstruction: followUp.instruction,
                    });
                    const fuRes = await runCliAccount({
                        provider: "claude",
                        model: params.model,
                        systemPrompt: params.systemPrompt,
                        reasoning: params.reasoning,
                        prompt: fuPrompt,
                        jsonSchema: MIKE_TOOL_TURN_SCHEMA,
                        signal: params.abortSignal,
                        timeoutMs: options?.timeoutMs,
                        firstOutputTimeoutMs: options?.firstOutputTimeoutMs,
                        idleTimeoutMs: options?.idleTimeoutMs,
                        commandOverride: options?.commandOverride,
                        skipAuthCheck: true,
                        onActivity,
                    });
                    onActivity();
                    if (fuRes.usage) {
                        params.callbacks?.onUsage?.(fuRes.usage, FOLLOW_UP_FINISH_REASON);
                    }
                    const fuTurn = parseToolTurn(fuRes.structuredOutput, fuRes.text, false);
                    if (fuTurn.action === "tool_calls") {
                        await executeToolBatch(fuTurn.calls, new Set([followUp.tool]));
                    }
                } catch (error) {
                    if (params.abortSignal?.aborted) throw streamAbortedError();
                    logFollowUpFailure("claude", error);
                }
            }
        }

        return { fullText };
    }

    const notice = stopNotice(maxIterations, maxIterations, "tool-calls");
    if (notice) {
        fullText += emitStopNotice(notice);
    }
    return { fullText };
}
