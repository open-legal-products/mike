// Google Vertex AI and Amazon Bedrock on Pi. Both authenticate only with
// what the user or the deployment configured for Mike: Vertex with an access
// token minted from the configured service-account key (vertexAuth.ts),
// Bedrock with the configured API key as a bearer token. Neither reaches
// google-auth's application default credentials or the AWS credential chain.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  bedrockCredentials,
  bedrockServiceUrl,
  vertexCredentials,
  type VertexCredentials,
} from "../cloudProviders";
import {
  bedrockModelId,
  bedrockModelSupportsCachePoint,
  vertexModelId,
  vertexModelProtocol,
} from "../models";
import { InvalidApiKeyError } from "../apiKeyErrors";
import { keyNotConfigured, keySourceFor } from "../providerConfig";
import { ProviderConfigurationError } from "../providerErrors";
import type { ReasoningLevel } from "../types";
import { vertexAuthClient } from "../vertexAuth";
import { MIKE_PROVIDERS, type LoadedPi } from "./load";
import {
  anthropicModel,
  catalogModel,
  compatibleModel,
  describedModel,
  NO_AMBIENT_OPENAI_HEADERS,
  VERTEX_KEY_PLACEHOLDER,
  type PiTarget,
  type TargetBuilder,
} from "./models";
import { LOWEST_THINKING_BETWEEN_TOOLS, THINKING_ALWAYS_ON, THINKING_BUDGET_SHARE } from "./options";

type Payload = Record<string, unknown>;

const DEFAULTS = {
  replayReasoning: false,
  courtlistenerCitationReminder: false,
  tolerateTextToolCalls: false,
} as const;

function vertexHost(location: string): string {
  if (location === "global") return "aiplatform.googleapis.com";
  if (location === "eu" || location === "us") return `aiplatform.${location}.rep.googleapis.com`;
  return `${location}-aiplatform.googleapis.com`;
}

/**
 * Google's answer when the service account's private key is not the one it
 * holds (deleted, or never valid). Its invalid_grant also covers a wrong
 * clock, which is not the key's fault, so only this description counts.
 */
function isRejectedSigningKey(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: { error?: string; error_description?: string } } } | null)
    ?.response;
  return (
    response?.status === 400 &&
    response.data?.error === "invalid_grant" &&
    /^invalid jwt signature\.?$/i.test(response.data.error_description?.trim() ?? "")
  );
}

/**
 * Requests authorized with the service account's token, without the SDK's
 * own key, metadata or version headers (Claude's version is in its body).
 */
function vertexTransport(
  credentials: VertexCredentials,
  rewrite: (url: URL) => URL = (url) => url,
): typeof fetch {
  return async (input, init) => {
    const { token } = await (await vertexAuthClient(credentials)).getAccessToken().catch((error: unknown) => {
      throw isRejectedSigningKey(error) ? new InvalidApiKeyError("Google Vertex AI", { cause: error }) : error;
    });
    if (!token) {
      throw new Error("Google Vertex AI did not issue an access token for the configured service account.");
    }
    const headers = new Headers(init?.headers);
    for (const name of ["x-goog-api-key", "x-goog-api-client", "x-api-key", "anthropic-version"]) headers.delete(name);
    headers.set("authorization", `Bearer ${token}`);
    const url = rewrite(new URL(input instanceof Request ? input.url : String(input)));
    // The token goes only where the request was addressed, never on to
    // wherever a redirect points.
    return globalThis.fetch(url, { ...init, headers, redirect: "error" });
  };
}

/**
 * Gemini through Vertex's own API, Claude through its Anthropic Messages
 * endpoint (streamRawPredict, with the model in the URL and Vertex's
 * anthropic_version in the body, as @ai-sdk/google-vertex/anthropic sends
 * it), and partner models through its OpenAI-compatible endpoint.
 */
export const vertexTarget: TargetBuilder = ({ pi, model, apiKeys }): PiTarget => {
  const credentials = vertexCredentials(apiKeys);
  if (!credentials) {
    throw new Error(
      "Google Vertex AI credentials are not configured. Set GOOGLE_VERTEX_CREDENTIALS_JSON and GOOGLE_VERTEX_LOCATION or add a user Vertex AI service-account key and location.",
    );
  }
  const { project, location } = credentials;
  const upstreamId = vertexModelId(model);
  const host = `https://${vertexHost(location)}`;
  const common = {
    ...DEFAULTS,
    provider: "vertex" as const,
    label: "Google Vertex AI",
    modelId: model,
    keySource: keySourceFor(apiKeys, "vertex"),
    apiKey: VERTEX_KEY_PLACEHOLDER,
  };
  const protocol = vertexModelProtocol(model);
  if (protocol === "anthropic") {
    const endpoint = `${host}/v1/projects/${project}/locations/${location}/publishers/anthropic/models/${upstreamId}:streamRawPredict`;
    return {
      ...common,
      api: "anthropic-messages",
      // Vertex pins a version as "claude-opus-5-5@20260101"; the
      // capabilities are the model's.
      model: anthropicModel(pi, upstreamId.replace(/@.*$/, ""), host),
      headers: { "anthropic-beta": null },
      transport: vertexTransport(credentials, () => new URL(endpoint)),
      supportsReasoning: true,
      sourceCachePoint: "anthropic",
      patchPayload: ({ model: _model, ...payload }) => ({ ...payload, anthropic_version: "vertex-2023-10-16" }),
    };
  }
  if (protocol === "maas") {
    return {
      ...common,
      api: "openai-completions",
      model: compatibleModel({
        id: upstreamId,
        baseUrl: `${host}/v1/projects/${project}/locations/${location}/endpoints/openapi`,
      }),
      headers: { ...NO_AMBIENT_OPENAI_HEADERS },
      transport: vertexTransport(credentials),
      supportsReasoning: false,
      reasoningControls: false,
      // @ai-sdk/google-vertex/maas's own ceiling for these two models.
      defaultMaxTokens: () =>
        /^meta\/llama-4-(?:maverick-17b-128e|scout-17b-16e)-instruct-maas$/.test(upstreamId) ? 8_192 : undefined,
    };
  }
  return {
    ...common,
    api: "google-vertex",
    model: describedModel(
      "google-vertex",
      MIKE_PROVIDERS.vertex,
      upstreamId,
      `${host}/v1beta1/projects/${project}/locations/${location}`,
    ),
    headers: {},
    transport: vertexTransport(credentials),
    supportsReasoning: true,
  };
};

/**
 * Settings Pi's Bedrock client would take from the environment over the
 * configured region and endpoint: a region or profile makes it resolve the
 * endpoint itself, from AWS_ENDPOINT_URL* or the shared config file, where
 * the key could be sent elsewhere; skip-auth drops the key.
 */
const AMBIENT_AWS_SETTINGS = ["AWS_PROFILE", "AWS_BEDROCK_SKIP_AUTH"];
const AMBIENT_AWS_REGIONS = ["AWS_REGION", "AWS_DEFAULT_REGION"];
const AMBIENT_AWS_ENDPOINTS = ["AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_BEDROCK_RUNTIME"];

/** Whether the shared AWS config file can give the SDK an endpoint of its own. */
function sharedConfigSetsEndpoint(): boolean {
  if (process.env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS?.trim().toLowerCase() === "true") return false;
  const file = process.env.AWS_CONFIG_FILE || path.join(os.homedir(), ".aws", "config");
  try {
    return /^\s*(?:endpoint_url|services)\s*=/m.test(fs.readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

/**
 * The environment settings that could take the configured key elsewhere. A
 * region (the deployment's documented AWS_REGION fallback, or a shell's)
 * is harmless when it names the configured region and no endpoint setting
 * is there for the SDK to resolve instead; without one, Pi pins the
 * configured region's endpoint and endpoint settings are never read.
 */
function ambientAwsSettings(region: string): string[] {
  const set = (names: string[]) => names.filter((name) => process.env[name]);
  const regions = set(AMBIENT_AWS_REGIONS);
  if (!regions.length) return set(AMBIENT_AWS_SETTINGS);
  const endpoints = set(AMBIENT_AWS_ENDPOINTS);
  const redirected =
    regions.some((name) => process.env[name] !== region) || endpoints.length > 0 || sharedConfigSetsEndpoint();
  return [...(redirected ? [...regions, ...endpoints] : []), ...set(AMBIENT_AWS_SETTINGS)];
}

const CLAUDE_WITHOUT_THINKING = /claude-(?:instant|v?2|3-(?:5-)?(?:haiku|sonnet|opus))(?=[-.:]|$)/;

/** Bedrock's Claude ids as Anthropic names them: no region prefix, ARN path or version suffix. */
function anthropicCatalogId(upstreamId: string): string {
  return upstreamId
    .split("/")
    .at(-1)!
    .replace(/^(?:[a-z]+(?:-[a-z]+)*\.)?anthropic\./, "")
    .replace(/-v\d+(?::\d+)?$/, "");
}

type ClaudeShape = { adaptive: boolean; xhigh: boolean; ceiling: number };

function claudeShape(pi: LoadedPi, upstreamId: string): ClaudeShape {
  const catalog = catalogModel(pi, "anthropic", anthropicCatalogId(upstreamId), "anthropic-messages");
  if (catalog) {
    return {
      adaptive: catalog.compat?.forceAdaptiveThinking === true,
      xhigh: typeof catalog.thinkingLevelMap?.xhigh === "string",
      ceiling: catalog.maxTokens,
    };
  }
  const current = /claude-(?:opus|sonnet|haiku|fable)-5/.test(upstreamId);
  return { adaptive: current, xhigh: current, ceiling: current ? 128_000 : 64_000 };
}

/**
 * Claude's thinking fields on Bedrock as @ai-sdk/amazon-bedrock sends them,
 * with the output ceiling it asks for: a thinking budget is added on top of
 * the answer's own limit.
 */
function claudeReasoning(
  id: string,
  shape: ClaudeShape,
  level: ReasoningLevel,
  maxTokens: number | undefined,
): { fields?: Payload; maxTokens?: number } {
  if (level === "none") {
    if (CLAUDE_WITHOUT_THINKING.test(id)) return { maxTokens };
    if (LOWEST_THINKING_BETWEEN_TOOLS.test(id)) return { fields: { thinking: { type: "between_tools" } }, maxTokens };
    if (THINKING_ALWAYS_ON.test(id)) {
      return { fields: { thinking: { type: "adaptive" }, output_config: { effort: "low" } }, maxTokens };
    }
    return { fields: { thinking: { type: "disabled" } }, maxTokens };
  }
  if (shape.adaptive) {
    const effort = level === "xhigh" && !shape.xhigh ? "high" : level;
    return { fields: { thinking: { type: "adaptive" }, output_config: { effort } }, maxTokens };
  }
  const budget = Math.min(shape.ceiling, Math.max(1_024, Math.round(shape.ceiling * THINKING_BUDGET_SHARE[level])));
  return {
    fields: { thinking: { type: "enabled", budget_tokens: budget } },
    maxTokens: (maxTokens ?? 4_096) + budget,
  };
}

/** Other families' reasoning fields as @ai-sdk/amazon-bedrock sends them. */
function otherReasoning(id: string, level: ReasoningLevel): Payload | undefined {
  if (/(?:^|\.)openai\.gpt-oss/.test(id)) {
    return { reasoning_effort: level === "none" || level === "low" ? "low" : level === "medium" ? "medium" : "high" };
  }
  if (/(?:^|\.)openai\./.test(id)) return { reasoning: { effort: level } };
  if (/(?:^|\.)amazon\.nova-2/.test(id) && level !== "none") {
    const effort = level === "low" || level === "medium" ? level : "high";
    return { reasoningConfig: { type: "enabled", maxReasoningEffort: effort } };
  }
  return undefined;
}

function withoutCachePoints(blocks: unknown): unknown {
  return Array.isArray(blocks)
    ? blocks.filter((block) => !(block && typeof block === "object" && "cachePoint" in block))
    : blocks;
}

/**
 * Amazon Bedrock's Converse API with the configured API key as a bearer
 * token, on the configured region's endpoint. Pi's client takes no fetch, so
 * pi.cloud.test.ts reads its requests from the AWS SDK's HTTP/2 session.
 */
export const bedrockTarget: TargetBuilder = ({ pi, model, apiKeys }) => {
  const credentials = bedrockCredentials(apiKeys);
  if (!credentials) {
    throw keyNotConfigured(
      "Amazon Bedrock",
      "Set AWS_BEARER_TOKEN_BEDROCK and BEDROCK_AWS_REGION, or the user adds a key and region.",
    );
  }
  // Pi signs only with a bearer token or the AWS SDK's ambient credential
  // chain, and this backend never hands it ambient credentials.
  if (!("apiKey" in credentials)) {
    throw new ProviderConfigurationError(
      "Amazon Bedrock models need a Bedrock API key in the desktop app; an AWS access key is not supported there. Select another model.",
    );
  }
  const ambient = ambientAwsSettings(credentials.region);
  if (ambient.length) {
    throw new ProviderConfigurationError(
      `Amazon Bedrock models are not available in the desktop app while ${ambient.join(", ")} ${ambient.length > 1 ? "are" : "is"} set in its environment. Select another model.`,
    );
  }
  const upstreamId = bedrockModelId(model);
  const isClaude = bedrockModelSupportsCachePoint(upstreamId);
  const shape = isClaude ? claudeShape(pi, upstreamId) : undefined;
  return {
    ...DEFAULTS,
    provider: "bedrock",
    label: "Amazon Bedrock",
    modelId: model,
    keySource: keySourceFor(apiKeys, "bedrock"),
    api: "bedrock-converse-stream",
    model: describedModel(
      "bedrock-converse-stream",
      MIKE_PROVIDERS.bedrock,
      upstreamId,
      // A region-standard endpoint, which Pi pins only while no region or
      // profile is set in the environment; otherwise the AWS SDK resolves
      // the same one from the same region (see ambientAwsSettings).
      bedrockServiceUrl("bedrock-runtime", credentials.region),
      shape ? { maxTokens: shape.ceiling } : {},
    ),
    apiKey: credentials.apiKey,
    headers: {},
    // Pi routes Bedrock through HTTPS_PROXY / ALL_PROXY from the
    // environment; the web's fetch ignores them, and so does this request.
    requestOptions: { env: { no_proxy: "*", NO_PROXY: "*" } },
    supportsReasoning: false,
    // The AWS SDK retries on its own.
    retries: 0,
    ...(shape
      ? {
          sourceCachePoint: "bedrock" as const,
          // The model's own ceiling, as on the web (bedrockClaudeMaxOutputTokens).
          defaultMaxTokens: (reasoning: ReasoningLevel | undefined) =>
            shape.adaptive || !reasoning || reasoning === "none" ? shape.ceiling : undefined,
        }
      : {}),
    patchPayload: (payload, step) => {
      const level = step.request.reasoning ?? "none";
      const { maxTokens: _piMaxTokens, ...inference } = (payload.inferenceConfig ?? {}) as Payload;
      const { fields, maxTokens } = shape
        ? claudeReasoning(upstreamId, shape, level, step.request.maxTokens)
        : { fields: otherReasoning(upstreamId, level), maxTokens: step.request.maxTokens };
      const { additionalModelRequestFields: _piFields, ...rest } = payload;
      return {
        ...rest,
        ...(isClaude
          ? {}
          : {
              system: withoutCachePoints(rest.system),
              messages: (rest.messages as Array<{ content?: unknown }>).map((message) => ({
                ...message,
                content: withoutCachePoints(message.content),
              })),
            }),
        inferenceConfig: { ...inference, ...(maxTokens !== undefined ? { maxTokens } : {}) },
        ...(fields ? { additionalModelRequestFields: fields } : {}),
      };
    },
  };
};
