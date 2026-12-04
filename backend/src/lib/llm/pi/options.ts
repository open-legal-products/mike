// The per-request options for each Pi API, matching what the AI SDK adapter
// for the same Mike provider sends: the reasoning level, the output limit and
// whether tools may be called.
import type { ReasoningLevel } from "../types";
import { googleThinkingConfig, mistralEffort } from "./reasoning";
import type { PiAi } from "./load";
import type { PiTarget, StepRequest } from "./models";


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
export const THINKING_BUDGET_SHARE: Record<Exclude<ReasoningLevel, "none">, number> = {
  low: 0.1,
  medium: 0.3,
  high: 0.6,
  xhigh: 0.9,
  max: 0.95,
};

/** Models whose thinking cannot be turned off; "none" is sent as the least they allow. */
export const LOWEST_THINKING_BETWEEN_TOOLS = /claude-sonnet-5-5/;
export const THINKING_ALWAYS_ON = /claude-(?:opus-5-5|fable-5)/;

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

function commonOptions(request: StepRequest): Record<string, unknown> {
  return {
    ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
    ...(request.toolsForbidden ? { toolChoice: "none" } : {}),
  };
}

/** Gemini's thinking as @ai-sdk/google sends it, without thought summaries. */
function googleOptions(modelId: string, request: StepRequest): ApiOptions {
  const level = request.reasoning;
  const thinkingConfig = level ? googleThinkingConfig(modelId, level) : undefined;
  return {
    options: commonOptions(request),
    ...(thinkingConfig
      ? {
          patchPayload: (payload) => ({
            ...payload,
            config: { ...(payload.config as Record<string, unknown>), thinkingConfig },
          }),
        }
      : {}),
  };
}

function mistralOptions(modelId: string, request: StepRequest): ApiOptions {
  const effort = request.reasoning ? mistralEffort(modelId, request.reasoning) : undefined;
  return { options: { ...commonOptions(request), ...(effort ? { reasoningEffort: effort } : {}) } };
}

export function apiOptions(target: PiTarget, request: StepRequest): ApiOptions {
  const reasoning = target.supportsReasoning ? request.reasoning : undefined;
  const effective = { ...request, reasoning };
  switch (target.api) {
    case "openai-responses":
    case "azure-openai-responses":
      return responsesOptions(effective);
    case "google-generative-ai":
    case "google-vertex":
      return googleOptions(target.model.id, effective);
    case "mistral-conversations":
      return mistralOptions(target.model.id, effective);
    case "bedrock-converse-stream":
      return { options: commonOptions(effective) };
    case "anthropic-messages":
      return anthropicOptions(target.model as PiAi.Model<"anthropic-messages">, effective);
    case "openai-completions":
      return completionsOptions(effective);
  }
}
