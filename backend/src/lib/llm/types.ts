// Shared types for the LLM provider adapter.
// Callers always speak OpenAI-style tools + { role, content } messages; each
// provider translates internally.

import type { WebSource } from "@mike/contracts";

export type Provider =
    | "claude"
    | "gemini"
    | "openai"
    | "mistral"
    | "openai-compatible"
    | "openrouter"
    | "vercel"
    | "opencode-go"
    | "bedrock"
    | "azure"
    | "azure-foundry"
    | "vertex"
    | "xai"
    | "custom"
    | "ollama";

export const REASONING_LEVELS = [
    "none",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
] as const;

export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

export type OpenAIToolSchema = {
    type: "function";
    function: {
        name: string;
        description: string;
        parameters: Record<string, unknown>;
    };
};

export type LlmMessage = {
    role: "user" | "assistant";
    content: string;
    /**
     * The reasoning this assistant turn produced, as persisted. Only sent
     * upstream to a configured model declared with `replayReasoning`.
     */
    reasoning?: string;
};

export type NormalizedToolCall = {
    id: string;
    name: string;
    input: Record<string, unknown>;
    /** The SDK could not parse or validate the input, so it never runs. */
    invalid?: true;
};

export type NormalizedToolResult = {
    tool_use_id: string;
    content: string;
};

export type StreamCallbacks = {
    /** Meaningful provider output, even when the consumer buffers it. */
    onActivity?: () => void;
    onReasoningDelta?: (text: string) => void;
    onReasoningBlockEnd?: () => void;
    onContentDelta?: (text: string) => void;
    /** Server-authored terminal warning, outside any hidden model citation block. */
    onStopNotice?: (text: string) => void;
    /**
     * The model began writing a tool call: its name is known, its arguments
     * are still streaming. Not every provider reports this; `onToolCallStart`
     * always follows with the same id once the call is complete.
     */
    onToolInputStart?: (call: { id: string; name: string }) => void;
    onToolCallStart?: (call: NormalizedToolCall) => void;
    onWebSearch?: (event: ProviderWebSearchEvent) => void;
    /**
     * Each step's tokens, once; skipped when the provider reports no usage.
     * `finishReason` is the step's own, "follow-up" for the step a `followUp`
     * runs after the finished answer, or "interrupted" for a step whose
     * tools failed, paused or were stopped, which ends the turn.
     */
    onUsage?: (usage: TokenUsage, finishReason: string) => void;
};

/** Where in the app a model call was made; recorded with its usage. */
export const USAGE_SURFACES = [
    "chat",
    "project_chat",
    "word_chat",
    "tabular_chat",
    "subagent",
    "tabular_extract",
    "tabular_prompt",
    "playbook_review",
    "playbook_import",
    "memory",
    "chat_title",
] as const;

export type UsageSurface = (typeof USAGE_SURFACES)[number];

/**
 * Who a model call's tokens are recorded against (lib/llm/usageRecorder).
 * The public entry points (streamChatWithTools, completeText) require it, so
 * a new call site cannot go unrecorded.
 */
export type UsageContext = {
    /** Whoever caused the call; for a job, the person who started it. */
    userId: string;
    /**
     * The workspace the work belongs to: an organization's id, or null (or
     * the person's personal organization) for their Personal workspace.
     */
    orgId: string | null;
    surface: UsageSurface;
};

export type TokenUsage = {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
};

export type ProviderWebSearchEvent =
    | { kind: "search_started"; id: string; query?: string }
    | {
          kind: "search_finished";
          id: string;
          query?: string;
          results: WebSource[];
          failed: boolean;
      }
    | { kind: "cited_source"; source: WebSource }
    /** The provider refused the search tool, so the turn ran without it. */
    | { kind: "unavailable" };

export type UserApiKeys = {
    /** Explicitly disabled providers must never fall back to deployment keys. */
    disabledProviders?: readonly string[];
    /**
     * Providers where the user saved a key whose setting (region, endpoint,
     * location, base URL) no longer validates. The user's key is unusable,
     * and — like a disabled provider — it must never fall back to the
     * deployment's key either: the user chose their own account.
     */
    unusableProviders?: readonly string[];
    claude?: string | null;
    gemini?: string | null;
    openai?: string | null;
    mistral?: string | null;
    openrouter?: string | null;
    vercel?: string | null;
    "opencode-go"?: string | null;
    bedrock?: string | null;
    azure?: string | null;
    "azure-foundry"?: string | null;
    /** A Google Cloud service-account key (the JSON file's contents). */
    vertex?: string | null;
    xai?: string | null;
    /** The key for the user's own OpenAI-compatible endpoint. */
    custom?: string | null;
    courtlistener?: string | null;
    /** Search API keys for Mike's own web search (see lib/webSearch). */
    brave?: string | null;
    tavily?: string | null;
    deepseek?: string | null;
    /**
     * Non-secret settings that only make sense together with the key above
     * them: the AWS region a Bedrock key belongs to, the Azure resource an
     * Azure key belongs to, the Vertex AI location a service account is used
     * in, the base URL of a custom endpoint. Each entry comes from the same
     * source (the user's saved key or the deployment's environment) as its
     * key, so a user's key is never sent to the operator's endpoint.
     */
    providerSettings?: ProviderSettings;
    /**
     * Whose key each provider above holds: the deployment's environment
     * ("env"), the person's own ("user") or their organization's ("org").
     * The credential store starts from the environment and lays saved keys
     * over it, so a non-empty key alone does not say whose it is; a rejected
     * deployment key is the operator's to fix; a rejected saved key is
     * handled where the user is shown its remedy. Keys built
     * anywhere else carry no entry and count as the user's.
     */
    keySources?: Partial<Record<ApiKeyName, ApiKeyOrigin>>;
};

/** Where a key in UserApiKeys came from (see UserApiKeys.keySources). */
export type ApiKeyOrigin = "env" | "user" | "org";

/** The UserApiKeys fields that hold a key. */
export type ApiKeyName = Exclude<
    keyof UserApiKeys,
    "disabledProviders" | "unusableProviders" | "providerSettings" | "keySources"
>;

export type ProviderSettings = {
    bedrock?: { region: string } | null;
    azure?: { endpoint: string } | null;
    "azure-foundry"?: { endpoint: string } | null;
    vertex?: { location: string } | null;
    custom?: { baseUrl: string } | null;
};

export type StreamChatParams = {
    model: string;
    systemPrompt: string;
    messages: LlmMessage[];
    tools?: OpenAIToolSchema[];
    maxIterations?: number;
    callbacks?: StreamCallbacks;
    runTools?: (calls: NormalizedToolCall[]) => Promise<NormalizedToolResult[]>;
    apiKeys?: UserApiKeys;
    /**
     * Require the selected provider to preserve tool calling. Curator jobs set
     * this so a provider capability error is retryable instead of silently
     * degrading into a tool-less response that looks like "no change".
     */
    requireTools?: boolean;
    /**
     * AI SDK reasoning effort. Bulk extraction jobs should leave this unset;
     * the SDK adapter maps an omitted level to "none" to save tokens and
     * latency.
     */
    reasoning?: ReasoningLevel;
    abortSignal?: AbortSignal;
    /**
     * Durable id of the conversation this request belongs to. Adapters use it
     * to keep provider prefix caches warm across turns (an OpenAI
     * prompt_cache_key, an Anthropic cache breakpoint). Leave unset for
     * one-shot calls such as the memory curator.
     */
    conversationId?: string | null;
    /** Length of the reusable source prefix in a single extraction message. */
    sourcePrefixLength?: number;
    /**
     * Offer the provider's own web search tool, when the adapter has one, for
     * at most `maxSearches` searches in each request.
     */
    providerWebSearch?: {
        maxSearches: number;
        allowedDomains?: readonly string[];
    } | null;
    /**
     * Withdraw every tool on the last step, so a run that reaches its step
     * limit ends with an answer instead of an unanswered tool call.
     */
    finishWithoutToolsOnLastStep?: boolean;
    /**
     * Checked once, with the answer's text, when the model finishes on its
     * own. A follow-up it returns runs one more step in the same
     * conversation: `instruction` is sent as a user message and only `tool`
     * runs. That step's text and reasoning are not shown or kept, since the
     * answer has already been written.
     */
    followUp?: (answer: string) => StreamFollowUp | null;
    /** Records the call's tokens against this person and workspace. */
    usage?: UsageContext;
};

export type StreamFollowUp = { instruction: string; tool: string };

/** A one-shot completion: one prompt, the model's text back. */
export type CompleteProviderParams = {
    model: string;
    systemPrompt?: string;
    user: string;
    maxTokens?: number;
    abortSignal?: AbortSignal;
    apiKeys?: UserApiKeys;
    /** Records the call's tokens against this person and workspace. */
    usage?: UsageContext;
    /** The completion's tokens, when the provider reports them. */
    onUsage?: (usage: TokenUsage) => void;
};

export type StreamChatResult = {
    fullText: string;
};

// ---------------------------------------------------------------------------
// Configured models
// ---------------------------------------------------------------------------
// The static catalog in models.ts covers the hosted providers Mike ships with.
// Deployments that also run self-hosted or third-party OpenAI-compatible
// endpoints declare them through MIKE_MODEL_CONFIG_JSON; see registry.ts.

export type ModelLocation = "cloud" | "local";

export type ConfiguredModel = {
    id: string;
    provider: "openai-compatible";
    location: ModelLocation;
    label?: string;
    /** Model name to send upstream when it differs from the Mike-facing id. */
    apiModel?: string;
    baseUrl: string;
    apiKeyEnv?: string;
    apiKeyProvider?: ApiKeyName;
    apiKey?: string;
    /**
     * Local models frequently emit tool calls as prose rather than as
     * structured tool-call fields. Leave unset to infer from `location`.
     */
    tolerateTextToolCalls?: boolean;
    /** Request field used for the output-token limit by the compatible endpoint. */
    maxTokensField?: "max_tokens" | "max_completion_tokens";
    /**
     * Send each earlier assistant turn's stored reasoning back as
     * `reasoning_content`. Reasoning models served with a thinking-preserving
     * chat template (Qwen3.6 with `preserve_thinking`) lose coherence across
     * turns without it. Off by default.
     */
    replayReasoning?: boolean;
};

/**
 * A committee answers one prompt with several models and has a chair model
 * synthesize their replies into the single response the caller sees.
 */
export type CommitteeModel = {
    id: string;
    label?: string;
    members: Array<
        | string
        | {
              id?: string;
              model: string;
              label?: string;
              systemPrompt?: string;
          }
    >;
    chair: string;
    strategy?: "synthesize";
};
