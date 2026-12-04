/**
 * The seam between the model-layer contract cases (cases.ts) and the
 * implementation under test. A case scripts what the model does on each step
 * in plain data, gets back the layer's `stream` and `complete` entry points
 * wired to a scripted model, and reads what that model was sent. Nothing here
 * names an SDK type, so the same script can drive the AI SDK's mock language
 * model and Pi's faux provider.
 */
import type { StreamChatParams, StreamChatResult } from "../../types";

/** The finish reasons callers see in onUsage. Pi's "toolUse" is "tool-calls". */
export type ScriptFinishReason = "stop" | "tool-calls" | "length";

/**
 * Token counts as the contract reports them: `inputTokens` is the whole
 * prompt, cached tokens included, and the cache fields are parts of it.
 */
export type ScriptUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
};

export type ScriptPart =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | {
      type: "tool-call";
      id: string;
      name: string;
      /** Arguments, or the raw JSON text the model wrote (possibly malformed). */
      input: Record<string, unknown> | string;
    };

/** A provider failure; `status` and `body` are the HTTP response's. */
export type ScriptError = { message: string; status?: number; body?: string };

export type ScriptStep =
  /** The model writes `parts` in order, then finishes. */
  | {
      kind: "respond";
      parts: ScriptPart[];
      finish: ScriptFinishReason;
      /** Defaults to DEFAULT_USAGE. */
      usage?: ScriptUsage;
    }
  /**
   * The request fails, before any output or after `partsBefore`. An HTTP
   * failure answers the layer's retries of the request too, unless it fails
   * `once`: then a retry gets the next step.
   */
  | { kind: "fail"; error: ScriptError; partsBefore?: ScriptPart[]; once?: true }
  /** The model writes `partsBefore`, then goes silent until the request is aborted. */
  | { kind: "stall"; partsBefore?: ScriptPart[] };

export const DEFAULT_USAGE: ScriptUsage = { inputTokens: 10, outputTokens: 5 };

/** One message of a request as the model received it. */
export type RecordedMessage =
  | { role: "user"; text: string }
  | {
      role: "assistant";
      text: string;
      reasoning?: string;
      toolCalls: Array<{ id: string; name: string; input: unknown }>;
    }
  /** One tool result; parallel results are separate entries, in call order. */
  | { role: "tool"; id: string; name: string; output: string; isError: boolean };

/** What the model was sent for one step. */
export type RecordedRequest = {
  system?: string;
  messages: RecordedMessage[];
  /** Names of the tools defined in the request, in order. */
  tools: string[];
  /** Whether the model may call any of them on this step. */
  toolsAllowed: boolean;
  maxOutputTokens?: number;
};

export type CompleteParams = {
  systemPrompt?: string;
  user: string;
  maxTokens?: number;
  abortSignal?: AbortSignal;
};

/** How the scripted model is configured, as a configured model would be. */
export type DriverOptions = {
  /** Send stored reasoning on earlier assistant turns; see ConfiguredModel. */
  replayReasoning?: boolean;
};

export interface ContractDriver {
  stream(params: StreamChatParams): Promise<StreamChatResult>;
  complete(params: CompleteParams): Promise<string>;
  /** Every request the model received, one per step, in order. */
  readonly requests: RecordedRequest[];
}

/** Builds a driver whose model plays `script`, one step per request. */
export type MakeDriver = (
  script: ScriptStep[],
  options?: DriverOptions,
) => Promise<ContractDriver>;

export const say = (text: string): ScriptPart => ({ type: "text", text });

export const think = (text: string): ScriptPart => ({ type: "reasoning", text });

export const call = (
  id: string,
  name: string,
  input: Record<string, unknown> | string,
): ScriptPart => ({ type: "tool-call", id, name, input });

export const respond = (
  finish: ScriptFinishReason,
  parts: ScriptPart[],
  usage?: ScriptUsage,
): ScriptStep => ({ kind: "respond", parts, finish, ...(usage ? { usage } : {}) });

export const answer = (text: string, usage?: ScriptUsage): ScriptStep =>
  respond("stop", [say(text)], usage);

export const callTools = (...calls: ScriptPart[]): ScriptStep =>
  respond("tool-calls", calls);

export const fail = (error: ScriptError, partsBefore?: ScriptPart[]): ScriptStep => ({
  kind: "fail",
  error,
  ...(partsBefore ? { partsBefore } : {}),
});

/** A transient HTTP failure: the next request, the layer's retry, gets the next step. */
export const failOnce = (error: ScriptError & { status: number }): ScriptStep => ({
  kind: "fail",
  error,
  once: true,
});

export const stall = (partsBefore?: ScriptPart[]): ScriptStep => ({
  kind: "stall",
  ...(partsBefore ? { partsBefore } : {}),
});
