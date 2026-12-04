import { UserFacingError } from "../../userFacingError";
import type { PiAi } from "./load";

/**
 * What the last HTTP exchange of one model request looked like. Pi reports a
 * failure only as `errorMessage` text; the status, body and headers that
 * providerErrors.ts classifies by are read off the wire instead.
 */
export type ExchangeRecord = {
  url?: string;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  fetchError?: unknown;
};

/** `send`, recording each exchange into `record`. */
export function recordingFetch(
  send: () => typeof fetch,
  record: ExchangeRecord,
): typeof fetch {
  return async (input, init) => {
    record.url = input instanceof Request ? input.url : String(input);
    record.status = undefined;
    record.headers = undefined;
    record.body = undefined;
    record.fetchError = undefined;
    let response: Response;
    try {
      response = await send()(input, init);
    } catch (error) {
      record.fetchError = error;
      throw error;
    }
    record.status = response.status;
    record.headers = Object.fromEntries(response.headers.entries());
    if (!response.ok) {
      record.body = await response
        .clone()
        .text()
        .catch(() => undefined);
    }
    return response;
  };
}

// Tokens shaped like a provider key, whoever's they are: OpenAI and
// Anthropic (sk-…), Google (AIza…), xAI (xai-…), OpenRouter (sk-or-…) and
// AWS Bedrock API keys (ABSK…).
const KEY_SHAPED =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{30,}|xai-[A-Za-z0-9_-]{16,}|ABSK[A-Za-z0-9+/=_-]{16,})/g;
const MIN_ECHO = 8;

/** `text` with every stretch that repeats 8 or more characters of `key` redacted. */
function withoutEchoes(text: string, key: string): string {
  const covered = new Uint8Array(text.length);
  for (let i = 0; i + MIN_ECHO <= key.length; i++) {
    const piece = key.slice(i, i + MIN_ECHO);
    for (let at = text.indexOf(piece); at !== -1; at = text.indexOf(piece, at + 1)) {
      covered.fill(1, at, at + MIN_ECHO);
    }
  }
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (!covered[i]) out += text[i];
    else if (i === 0 || !covered[i - 1]) out += "[redacted]";
  }
  return out;
}

/**
 * Remove the request's own keys, any key-shaped token, and any token-length
 * value sent as a bearer token from provider text: some providers echo the key they
 * refused, whole or in part. A run of 8 or more key characters that occurs
 * in a key is taken for an echo of it; a key shorter than 8 characters is
 * removed only where it stands as a whole word, so a short key does not
 * blank out ordinary words.
 */
export function redactSecrets(text: string, ...secrets: Array<string | undefined>): string {
  let out = text
    .replace(/\bBearer\s+[^\s"',]{16,}/gi, "Bearer [redacted]")
    .replace(KEY_SHAPED, "[redacted]");
  for (const secret of secrets) {
    const key = secret?.trim();
    if (!key) continue;
    if (key.length >= MIN_ECHO) {
      out = withoutEchoes(out, key);
    } else if (key.length >= 4) {
      const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, "g"), "[redacted]");
    }
  }
  return out;
}

/**
 * The HTTP answer to a failed Bedrock request, which the AWS SDK reads
 * without Mike's fetch: Pi records its status and error type as a
 * diagnostic, and the provider's own sentence after the type's label in its
 * message. Leaves `exchange` alone when it already holds an answer.
 */
export function recordBedrockAnswer(message: PiAi.AssistantMessage, exchange: ExchangeRecord): void {
  if (exchange.status !== undefined) return;
  const failure = (message.diagnostics ?? []).find(
    (diagnostic) => (diagnostic as { type?: string }).type === "bedrock_response_failure",
  ) as { details?: { status?: unknown; errorCode?: unknown; requestId?: unknown } } | undefined;
  const status = failure?.details?.status;
  if (typeof status !== "number") return;
  const errorCode = typeof failure?.details?.errorCode === "string" ? failure.details.errorCode : undefined;
  const text = message.errorMessage?.trim() ?? "";
  const providerSentence = errorCode ? text.replace(/^[^:]+:\s*/, "") : text;
  exchange.status = status;
  exchange.body = JSON.stringify({ message: providerSentence });
  exchange.headers = {
    ...(errorCode ? { "x-amzn-errortype": errorCode } : {}),
    ...(typeof failure?.details?.requestId === "string" ? { "x-amzn-requestid": failure.details.requestId } : {}),
  };
}

/**
 * A provider's HTTP refusal, shaped like the AI SDK's APICallError so
 * providerErrors.ts, apiKeyErrors.ts and providerFailureReport.ts read it
 * exactly as they read the web's.
 */
export class PiProviderError extends Error {
  readonly statusCode: number;
  readonly responseBody: string;
  readonly responseHeaders: Record<string, string>;
  readonly url: string;
  readonly isRetryable: boolean;

  constructor(args: {
    message: string;
    statusCode: number;
    responseBody: string;
    responseHeaders: Record<string, string>;
    url: string;
  }) {
    super(args.message);
    this.name = "PiProviderError";
    this.statusCode = args.statusCode;
    this.responseBody = args.responseBody;
    this.responseHeaders = args.responseHeaders;
    this.url = args.url;
    this.isRetryable =
      args.statusCode === 408 ||
      args.statusCode === 409 ||
      args.statusCode === 429 ||
      args.statusCode >= 500;
  }
}

/** The provider's own sentence from a JSON error body, as the AI SDK reports it. */
function providerMessage(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: unknown } | string;
      message?: unknown;
    };
    const message =
      typeof parsed?.error === "object" ? parsed.error?.message : parsed?.error ?? parsed?.message;
    return typeof message === "string" && message.trim() ? message : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Error a failed Pi request becomes: a PiProviderError when the provider
 * answered with an HTTP error, the transport's own error (as the cause) when
 * the request never got an answer, and otherwise Pi's message, which for a
 * stream that failed midway is the provider's error event.
 */
export function piRequestError(
  message: PiAi.AssistantMessage,
  exchange: ExchangeRecord,
  secrets: readonly (string | undefined)[],
): Error {
  const text = redactSecrets(message.errorMessage?.trim() || "The model request failed.", ...secrets);
  if (exchange.fetchError !== undefined) {
    if (exchange.fetchError instanceof UserFacingError) return exchange.fetchError;
    return new Error(text, { cause: exchange.fetchError });
  }
  if (exchange.status !== undefined && exchange.status >= 400) {
    const body = redactSecrets(exchange.body ?? "", ...secrets);
    return new PiProviderError({
      message: providerMessage(body) ?? text,
      statusCode: exchange.status,
      responseBody: body,
      responseHeaders: exchange.headers ?? {},
      url: exchange.url ?? "",
    });
  }
  return new Error(text);
}
