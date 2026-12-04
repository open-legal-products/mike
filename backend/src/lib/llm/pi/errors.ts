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

/**
 * Remove the request's own key, and anything sent as a bearer token, from
 * provider text: some providers echo the key they refused.
 */
export function redactSecrets(text: string, apiKey: string | undefined): string {
  let out = text.replace(/\bBearer\s+[^\s"',]+/gi, "Bearer [redacted]");
  const key = apiKey?.trim();
  if (key && key.length >= 8) out = out.split(key).join("[redacted]");
  return out;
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
  apiKey: string | undefined,
): Error {
  const text = redactSecrets(message.errorMessage?.trim() || "The model request failed.", apiKey);
  if (exchange.fetchError !== undefined) {
    if (exchange.fetchError instanceof UserFacingError) return exchange.fetchError;
    return new Error(text, { cause: exchange.fetchError });
  }
  if (exchange.status !== undefined && exchange.status >= 400) {
    const body = redactSecrets(exchange.body ?? "", apiKey);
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
