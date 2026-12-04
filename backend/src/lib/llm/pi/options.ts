// The per-request options for each Pi API, matching what the AI SDK adapter
// for the same Mike provider sends: the reasoning level, the output limit and
// whether tools may be called.
import type { ReasoningLevel } from "../types";
import type { PiAi } from "./load";
import type { PiTarget } from "./models";

export type StepRequest = {
  /** The level to send, or undefined for none at all (supportsReasoning false). */
  reasoning: ReasoningLevel | undefined;
  /** The output limit asked for, or undefined to leave it to the provider. */
  maxTokens: number | undefined;
  /** Forbid tool calls on this step while keeping the tools defined. */
  toolsForbidden: boolean;
};

/** Options for one Pi request, and a final edit of its body where Pi has no option. */
export type ApiOptions = {
  options: Record<string, unknown>;
  patchPayload?: (payload: Record<string, unknown>) => Record<string, unknown>;
};

function responsesOptions(request: StepRequest): ApiOptions {
  const level = request.reasoning;
  return {
    options: {
      // Without a level Pi sends the model's "off" effort, which is how the
      // AI SDK sends "none".
      ...(level && level !== "none"
        ? { reasoningEffort: level, reasoningSummary: "detailed" }
        : {}),
      ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
      ...(request.toolsForbidden ? { toolChoice: "none" } : {}),
    },
  };
}

// @ai-sdk/anthropic's thinking budgets: a share of the model's output ceiling.
const THINKING_BUDGET_SHARE: Record<Exclude<ReasoningLevel, "none">, number> = {
  low: 0.1,
  medium: 0.3,
  high: 0.6,
  xhigh: 0.9,
  max: 0.95,
};

/** Models whose thinking cannot be turned off; "none" is sent as the least they allow. */
const LOWEST_THINKING_BETWEEN_TOOLS = /claude-sonnet-5-5/;
const THINKING_ALWAYS_ON = /claude-(?:opus-5-5|fable-5)/;

function anthropicOptions(
  model: PiAi.Model<"anthropic-messages">,
  request: StepRequest,
): ApiOptions {
  const level = request.reasoning;
  const toolChoice = request.toolsForbidden ? { toolChoice: "none" } : {};
  const maxTokens = request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {};
  if (!level) return { options: { ...maxTokens, ...toolChoice } };
  if (level === "none") {
    if (LOWEST_THINKING_BETWEEN_TOOLS.test(model.id)) {
      return {
        options: { ...maxTokens, ...toolChoice },
        patchPayload: (payload) => ({ ...payload, thinking: { type: "between_tools" } }),
      };
    }
    if (THINKING_ALWAYS_ON.test(model.id)) {
      return {
        options: { ...maxTokens, ...toolChoice },
        patchPayload: (payload) => ({ ...payload, output_config: { effort: "low" } }),
      };
    }
    return { options: { thinkingEnabled: false, ...maxTokens, ...toolChoice } };
  }
  if (model.compat?.forceAdaptiveThinking === true) {
    return {
      options: {
        thinkingEnabled: true,
        thinkingDisplay: "summarized",
        effort: level,
        ...maxTokens,
        ...toolChoice,
      },
    };
  }
  // Budget thinking: the budget is added to the answer's limit, capped at the
  // model's ceiling.
  const ceiling = model.maxTokens;
  const budget = Math.min(
    ceiling,
    Math.max(1_024, Math.round(ceiling * THINKING_BUDGET_SHARE[level])),
  );
  return {
    options: {
      thinkingEnabled: true,
      thinkingDisplay: "summarized",
      thinkingBudgetTokens: budget,
      maxTokens: Math.min(ceiling, (request.maxTokens ?? ceiling) + budget),
      ...toolChoice,
    },
  };
}

function completionsOptions(request: StepRequest): ApiOptions {
  return {
    options: {
      ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
      ...(request.toolsForbidden ? { toolChoice: "none" } : {}),
    },
  };
}

export function apiOptions(target: PiTarget, request: StepRequest): ApiOptions {
  const reasoning = target.supportsReasoning ? request.reasoning : undefined;
  const effective = { ...request, reasoning };
  switch (target.api) {
    case "openai-responses":
      return responsesOptions(effective);
    case "anthropic-messages":
      return anthropicOptions(target.model as PiAi.Model<"anthropic-messages">, effective);
    case "openai-completions":
      return completionsOptions(effective);
  }
}
