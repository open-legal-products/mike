/**
 * Final outbound boundary, after SDK processors and before transport serialization.
 * Mirrored in packages/client/src/sentryPrivacy.ts; the sync test guards drift.
 * Never infer whether arbitrary text is PII. Rebuild diagnostic events from an
 * allowlist and reject every other envelope item, including automatic sessions.
 * Structured logs and metrics leave only when the runtime opts in (see
 * telemetryItems), and are rebuilt from their own allowlist.
 */
type RecordValue = Record<string, unknown>;
type Envelope = [RecordValue, Array<[{ type: string; [key: string]: unknown }, unknown]>];
interface Transport {
  send(envelope: Envelope): PromiseLike<unknown>;
}

// Fixed SDK codes identify warnings without transmitting provider text.
const SDK_WARNING_CODES = new Set('AISDK_DEP_GENERATE_OBJECT AISDK_DEP_STREAM_OBJECT AISDK_DEP_EXPERIMENTAL_GENERATE_SPEECH AISDK_DEP_EXPERIMENTAL_TRANSCRIBE AISDK_DEP_IMAGE_CONTENT_PART AISDK_DEP_TOOL_RESULT_FILE_DATA AISDK_DEP_TOOL_RESULT_FILE_URL AISDK_DEP_TOOL_RESULT_FILE_ID AISDK_DEP_TOOL_RESULT_FILE_REFERENCE AISDK_DEP_TOOL_RESULT_IMAGE_DATA AISDK_DEP_TOOL_RESULT_IMAGE_URL AISDK_DEP_TOOL_RESULT_IMAGE_FILE_ID AISDK_DEP_TOOL_RESULT_IMAGE_FILE_REFERENCE AISDK_DEP_UI_MESSAGE_RAW_INPUT AI_SDK_DEPRECATION AI_SDK_WARNING'.split(' '));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_ID = /^[0-9a-f]{16,32}$/i;
/**
 * Application-authored diagnostic labels. New labels need no registration.
 * Keep them static in source, never derive them from user/dependency data.
 * The source-contract test checks common violations; this format check is
 * defense in depth, not a claim that identifier-shaped text cannot be PII.
 */
export type Operation = string;
export type Stage = string;
export type ErrorKind = string;

export function isDiagnosticLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 100
    && /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/.test(value);
}

const APPLICATION_TAGS = new Set(['operation', 'error_kind', 'component', 'stage', 'job_kind', 'queue']);
// Only our error constructor may supply a free-form kind. A dependency's
// arbitrary `kind` property must not become telemetry just because it fits.
const APPLICATION_KIND = Symbol.for('mike.diagnostic.errorKind');

/** Called by AppError, not with an upstream payload. No per-kind registry. */
export function identifyApplicationError(error: object, kind: ErrorKind): void {
  if (isDiagnosticLabel(kind)) Object.defineProperty(error, APPLICATION_KIND, { value: kind });
}

/** Fixed external protocol vocabulary; application labels use the source contract above. */
export const DIAGNOSTIC_VOCABULARY: Record<string, ReadonlySet<string>> = Object.fromEntries(Object.entries({
  service: 'mike-backend mike-frontend mike-word-addin',
  role: 'api worker worker-thread job sign-in',
  runtime: 'browser server edge',
  surface: 'taskpane commands dialog',
  install: 'community official',
  http_method: 'GET POST PUT PATCH DELETE HEAD OPTIONS',
  // Every code a server emits (packages/client/src/userError.ts CODE_KINDS) plus the client's own two.
  error_code: 'internal_error network_error upstream_unavailable gateway_misconfigured schema_out_of_date rate_limited upload_session_control_rate_limit upload_session_poll_rate_limit upload_session_rate_limit_exceeded request_too_large unsupported_encoding upload_file_too_large upload_batch_too_large validation_failed invalid_request invalid_json password_too_short password_too_long email_address_invalid upload_incomplete missing_api_key provider_account_refused model_unavailable model_required authentication_failed session_expired cookie_session_required mfa_verification_required untrusted_origin review_running review_stale memory_revision_conflict upload_target_busy access_inherited ask_inputs_stale',
  capture_source: 'exception console unhandled message',
  diagnostics_version: '2',
  build_mode: 'development production test',
  failure_code: 'ECONNREFUSED ECONNRESET EADDRINUSE ETIMEDOUT ENOTFOUND EHOSTUNREACH ENETUNREACH EAI_AGAIN ENOENT EACCES EPERM ENOSPC EPIPE ERR_SERVER_NOT_RUNNING UND_ERR_CONNECT_TIMEOUT UND_ERR_HEADERS_TIMEOUT UND_ERR_BODY_TIMEOUT UND_ERR_SOCKET CERT_HAS_EXPIRED DEPTH_ZERO_SELF_SIGNED_CERT EAUTH ECONNECTION EDNS EENVELOPE EMESSAGE EPROTOCOL ESOCKET ETLS AccessDenied InvalidAccessKeyId SignatureDoesNotMatch NoSuchBucket NoSuchKey SlowDown ServiceUnavailable RequestTimeout 23505 23503 23514 22003 22P02 28P01 28000 42P10 42883 42501 42P01 42703 53300 57014 40001 40P01 55P03 53100 53200 57P01 57P02 57P03 08001 08003 08006 08P01 PGRST000 PGRST001 PGRST002 PGRST003 PGRST100 PGRST116 PGRST200 PGRST201 PGRST202 PGRST203 PGRST204 PGRST205 configuration_invalid api_base_url_missing api_base_url_invalid signing_key_invalid conversion_unavailable conversion_timeout conversion_failed fetch_failed SIGKILL SIGSEGV SIGBUS SIGILL SIGTRAP',
  // The adapter id a model call went through (backend/src/lib/llm/types.ts Provider), never an endpoint's host.
  provider: 'claude gemini openai mistral openai-compatible openrouter vercel opencode-go bedrock azure azure-foundry vertex xai custom ollama',
  provider_error: 'invalid_api_key api_call retry_exhausted stream_provider',
  // The `error.type` model providers put in an error body (Anthropic, OpenAI and the gateways that copy them),
  // then the Vercel AI Gateway's own error classes (@ai-sdk/gateway src/errors).
  provider_error_type: 'invalid_request_error authentication_error permission_error not_found_error request_too_large rate_limit_error api_error overloaded_error billing_error timeout_error insufficient_quota server_error rate_limit_exceeded model_not_found not_found internal_server_error failed_dependency forbidden response_error',
  // Why a provider refused a request, matched by PROVIDER_REASONS below; never the provider's text.
  provider_reason: 'prompt_too_long invalid_image invalid_tool_schema reasoning_required credit_balance',
  network_state: 'online offline unknown',
  request_origin: 'same-origin cross-origin unknown',
  file_type: 'pdf doc docx odt rtf ppt pptx xls xlsx csv txt html',
  diagnostic_test: 'true',
  office_code: 'GeneralException InvalidArgument InvalidObjectPath ItemNotFound AccessDenied NotAllowed DocumentNotSaved UnsupportedOperation InvalidOperation InvalidReference',
  office_host: 'Word',
  office_platform: 'PC Mac OfficeOnline Universal iOS Android',
  storage: 'local cloud',
  storage_operation: 'HEAD copy upload download delete',
  storage_target: 'loopback mixed_content cross_origin same_origin',
  // Why a document's source file could not be read, which adapter serves storage, what queued the
  // text job and how large the file is: fixed words only, never a key, path, name or exact size.
  storage_failure: 'not_found ambiguous_404 bucket_not_found access_denied storage_unconfigured timeout other',
  storage_backend: 's3 fs supabase custom',
  text_job_origin: 'new_version requeue_or_backfill unknown',
  file_type_class: 'pdf word spreadsheet presentation other',
  size_bucket: 'under_1mb 1mb_to_10mb 10mb_to_50mb over_50mb unknown',
  // Node's own process warnings (reported by the backend's 'warning' listener).
  warning_emitter: 'EventEmitter Socket TLSSocket ClientRequest ServerResponse AbortSignal Worker Redis',
  warning_event: 'abort data end error close finish drain readable connect ready timeout',
  // The skill sync job: whether its GitHub calls carried a token (never the token), and whether
  // an install's existing catalog was kept when GitHub refused.
  skill_source_auth: 'token anonymous',
  skill_catalog: 'kept missing',
  warning_name: 'Warning DeprecationWarning ExperimentalWarning MaxListenersExceededWarning TimeoutOverflowWarning TimeoutNegativeWarning UnsupportedWarning',
}).map(([key, values]) => [key, new Set(values.split(' '))]));
const ENUMS = DIAGNOSTIC_VOCABULARY;
const ROUTE_PARTS = new Set(('word-chat orgs single-documents local-files revisions sync locate move tabular-review quick-actions skill-addons audit manifest-signing-key api auth login logout refresh session callback google sso saml2 sp acs user users projects directory people access memory ids filter-options folder-paths resolve folder documents versions files folders upload uploads upload-sessions parts complete abort content download preview source text conversion chats chat messages stream cancel assistant tabular tabular-reviews reviews rows columns cells run results export skills playbooks templates library models configured ollama openrouter vercel opencode-go bedrock azure azure-foundry vertex xai custom settings profile organizations members permissions shares keys api-keys usage health observability sentry-test').split(' '));
const ID_KEYS = new Set(('request_id requestId document_id documentId file_id fileId job_id jobId review_id reviewId row_id rowId session_id sessionId version_id versionId run_id import_id playbook_id').split(' '));
const CONFIGURATION_FIELDS = new Set('SUPABASE_URL SUPABASE_PUBLISHABLE_KEY SUPABASE_ANON_KEY SUPABASE_SECRET_KEY AUTH_HANDOFF_ENCRYPTION_SECRET DOWNLOAD_SIGNING_SECRET USER_API_KEYS_ENCRYPTION_SECRET MCP_CONNECTORS_ENCRYPTION_SECRET FRONTEND_URL API_PUBLIC_URL WORD_ADDIN_URL LLM_PROVIDER_DATA_RETENTION DB_DRIVER MIKE_DATABASE_URL MIKE_DATABASE_POOL_MAX AUTH_DRIVER AUTH_SESSION_SECRET GOOGLE_SIGN_IN_OAUTH_CLIENT_ID GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET MIKE_AUTH_DATABASE_URL MIKE_ACCOUNTS_DATABASE_URL'.split(' '));
/** Why a configuration field was rejected, as a fixed code: never the value or its length. */
const CONFIGURATION_REASONS = new Set('placeholder too_short missing malformed not_https demo_key invalid'.split(' '));
/** One `FIELD:reason` pair of an allowlisted field name and a fixed reason code. */
function isConfigurationReason(pair: unknown): pair is string {
  if (typeof pair !== 'string') return false;
  const parts = pair.split(':');
  return parts.length === 2 && CONFIGURATION_FIELDS.has(parts[0]!) && CONFIGURATION_REASONS.has(parts[1]!);
}
/** Static exception identifiers are trusted under the source contract, not because of this syntax check. */
const ERROR_TYPE = /^[A-Z][A-Za-z0-9]{1,60}(?:Error|Warning|Exception)$|^(?:Error|Warning)$/;
// A DOMException's constructor is always DOMException; its spec-defined name is
// what tells failures apart. The caller can pass any name, so only these pass.
const DOM_EXCEPTION_NAMES = new Set('AbortError NotFoundError NotAllowedError NotSupportedError InvalidStateError SecurityError NetworkError TimeoutError QuotaExceededError DataCloneError HierarchyRequestError SyntaxError'.split(' '));
function domExceptionName(error: unknown): string | undefined {
  try {
    if (typeof DOMException === 'function' && error instanceof DOMException && DOM_EXCEPTION_NAMES.has(error.name)) return error.name;
  } catch { /* A host object must not break reporting. */ }
  return undefined;
}

/** The browser SDK turns a stackless DOMException into a synthetic message. */
export function restoreDomExceptionType(
  event: { message?: string; exception?: { values?: Array<{ type?: string }> } },
  original: unknown,
): void {
  const name = domExceptionName(original);
  if (!name) return;
  const values = event.exception?.values;
  if (values?.length) values[values.length - 1]!.type = name;
  else event.exception = { values: [{ type: name }] };
  // This is an exception, even when its only frames came from captureException.
  // Leaving message set makes the final boundary treat it as captureMessage.
  delete event.message;
}

/** A frame's function name as V8 prints it: dotted identifiers, optionally `async`/`new`, `[as x]`, `<anonymous>`. ASCII identifier characters only; a document name has spaces or an extension-like tail that this still admits, so names are kept only for frames in our own files (see framesFor). */
const FUNCTION_NAME = /^(?:async |new )?[A-Za-z_$<][\w$<>]{0,60}(?:\.[A-Za-z_$<][\w$<>]{0,60}){0,6}(?: \[as [\w$]{1,60}\]| \(index \d{1,6}\))?$/;
/** Repository locations subject to the static diagnostic-name source contract. */
const REPOSITORY_FRAME = /^(?:backend|frontend|word-addin|packages|src|dist)\//;
function isRepositoryFrame(filename: string): boolean {
  return REPOSITORY_FRAME.test(filename) && !filename.split('/').includes('node_modules');
}
const LEVELS = new Set('fatal error warning info debug'.split(' '));
/** Fixed runtime messages of a failed fetch (Node, Chrome, Firefox, Safari). */
const FETCH_FAILURE_MESSAGES = new Set(['Failed to fetch', 'fetch failed', 'Load failed', 'NetworkError when attempting to fetch resource.']);
/** Caller fingerprints that replace code-location grouping: one condition, one issue. */
const PINNED_FINGERPRINTS = new Set(['upstream-unavailable', 'api-unreachable', 'runtime-warning', 'upload-storage-put']);

/**
 * Fixed reasons for a provider's refusal, matched against its error message
 * locally. Only the reason name leaves the process; the message never does.
 * A 400 from Anthropic or OpenAI is otherwise "invalid_request_error" for
 * every cause, which put a prompt that outgrew the context window, a broken
 * image and a malformed tool schema in one unexplained issue.
 */
// Providers state the reason at the start of the message, and the message is
// whatever the endpoint sent: two of the expressions below backtrack on a long
// one, so only this much of it is read.
const PROVIDER_REASON_SCAN_LIMIT = 2000;
const PROVIDER_REASONS: Array<[string, RegExp]> = [
  ['prompt_too_long', /prompt is too long|context(?:[ _]length|[ _]window)|maximum context|too many (?:input )?tokens|input is too long|exceeds the maximum number of tokens/i],
  ['invalid_image', /\bimage\b.*\b(?:invalid|could not|unable to|unsupported|not supported|not valid|exceeds|too large)|could not process image|invalid base64/i],
  ['invalid_tool_schema', /\btools?\.\d+|input_schema|invalid schema for function|function parameters|tool[^.]*\bschema\b/i],
  // OpenRouter, for a model that always reasons when the request turned reasoning off.
  ['reasoning_required', /\breasoning is mandatory for this endpoint\b/i],
  // Anthropic answers an empty prepaid balance with a 400 invalid_request_error, not a 402.
  ['credit_balance', /\byour credit balance is too low\b/i],
];
/** The provider_error tag for each provider failure class, keyed by the error's name. */
const PROVIDER_ERROR_KIND: Readonly<Record<string, string>> = {
  InvalidApiKeyError: 'invalid_api_key',
  AI_APICallError: 'api_call',
  AI_RetryError: 'retry_exhausted',
  AI_StreamProviderError: 'stream_provider',
};
/** @ai-sdk/gateway's own instance marker (GatewayError.isInstance); its classes are not exported. */
const GATEWAY_ERROR = Symbol.for('vercel.ai.gateway.error');

function record(value: unknown): RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
}

/** Only fixed route vocabulary survives; names, ids, queries and fragments do not. */
export function diagnosticRoute(value: string): string {
  return (value.replace(/^(?:https?:)?\/\/[^/]+/i, '').split(/[?#]/)[0] || '/')
    .split('/').slice(0, 16).map(part => !part || ROUTE_PARTS.has(part) ? part : ':id').join('/');
}

/** Stack locations are code, never the document currently being processed. */
function codePath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.split(/[?#]/)[0]!.replace(/\\/g, '/');
  // Node builtins (`node:internal/process/warning`, `node:fs/promises`) are
  // code, not the installation: the only frames a process warning ever has.
  // Their specifiers are lowercase segments; a dot or a traversal is not one.
  if (/^node:[a-z_]+(?:\/[a-z_]+)*$/.test(clean)) return clean;
  const bundle = clean.match(/(?:^|\/)((?:taskpane|commands|oauth-dialog|\d+)(?:\.[0-9a-f]{8})?\.js)$/);
  if (bundle) return bundle[1];
  const start = clean.search(/(?:^|\/)(?:backend|frontend|word-addin|packages|src|dist|node_modules|_next)\//);
  const path = start >= 0 ? clean.slice(start).replace(/^\//, '') : clean;
  if (!/^(?:(?:backend|frontend|word-addin|packages|src|dist|node_modules|_next)\/|\.\/|webpack(?:-internal)?:\/\/)/.test(path)) return undefined;
  return /^[\w@./()[\]~!:+ -]+\.[cm]?[jt]sx?$/.test(path) ? path : undefined;
}

/**
 * Sentry uses Error.name, which some SDKs populate from upstream responses.
 * Keep actual constructor identifiers instead of trusting that mutable text.
 * Static application subclasses need no registration. Causes are inspected
 * locally; their messages and arbitrary properties are never copied out.
 */
export function retainExceptionTypes(
  values: Array<{ type?: string }> | undefined,
  originals: unknown[],
  warningName?: unknown,
): void {
  const types = new Set(['Error']);
  const pending = [...originals];
  const seen = new Set<object>();
  for (let n = 0; pending.length && n < 20; n++) {
    const candidate = pending.shift();
    if (!candidate || typeof candidate !== 'object' || seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      if (candidate instanceof Error) {
        const constructor = Object.getPrototypeOf(candidate)?.constructor;
        if (typeof constructor === 'function' && ERROR_TYPE.test(constructor.name)) types.add(constructor.name);
      }
      const domName = domExceptionName(candidate);
      if (domName) types.add(domName);
      const item = candidate as RecordValue;
      if (item.cause) pending.push(item.cause);
      if (item.lastError) pending.push(item.lastError);
      if (item.error) pending.push(item.error);
      if (Array.isArray(item.errors)) pending.push(...item.errors.slice(0, 5));
    } catch { /* Host errors and proxies must not break reporting. */ }
  }
  // Node intentionally puts its fixed warning category in Error.name.
  if (typeof warningName === 'string' && ENUMS.warning_name!.has(warningName)) types.add(warningName);
  for (const value of values ?? []) if (!value.type || !types.has(value.type)) value.type = 'Error';
}

function tagsFor(value: unknown): RecordValue {
  const out: RecordValue = {};
  for (const [key, entry] of Object.entries(record(value))) {
    if (APPLICATION_TAGS.has(key) && isDiagnosticLabel(entry)) out[key] = entry;
    else if (typeof entry === 'string' && Object.hasOwn(ENUMS, key) && ENUMS[key]!.has(entry)) out[key] = entry;
    else if (ID_KEYS.has(key) && typeof entry === 'string' && UUID.test(entry)) out[key] = entry;
    else if (key === 'configuration_fields' && typeof entry === 'string' && entry.length < 250 && entry.split(',').every(field => CONFIGURATION_FIELDS.has(field))) out[key] = entry;
    else if (key === 'configuration_reasons' && typeof entry === 'string' && entry.length <= 200 && entry.split(',').every(isConfigurationReason)) out[key] = entry;
    else if (key === 'office_version' && typeof entry === 'string' && /^\d+(?:\.\d+){1,4}$/.test(entry) && entry.length < 30) out[key] = entry;
    else if (key === 'warning_listener_count' && typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0 && entry <= 1_000_000) out[key] = entry;
    else if (key === 'warning_code' && typeof entry === 'string' && (/^DEP\d{4}$/.test(entry) || SDK_WARNING_CODES.has(entry))) out[key] = entry;
    else if (key === 'what' && isDiagnosticLabel(entry)) out.stage = entry;
    else if (key === 'http_route' && typeof entry === 'string') out[key] = diagnosticRoute(entry);
    else if ((key === 'http_status' || key === 'dependency_status') && /^\d{3}$/.test(String(entry)) && Number(entry) >= 100 && Number(entry) <= 599) out[key] = Number(entry);
    else if ((key === 'network_failure_count' || key === 'boot_failure_count') && Number.isInteger(entry) && Number(entry) >= 1 && Number(entry) <= 100000) out[key] = Number(entry);
    else if (key === 'outage_minutes' && /^\d{1,6}$/.test(String(entry))) out[key] = Number(entry);
    else if ((key === 'network' || key === 'project') && (entry === true || entry === false || entry === 'true' || entry === 'false')) out[key] = entry;
  }
  return out;
}

/** Extract application kinds and fixed technical codes from wrapped/AggregateError causes.
 * Never copy error messages, SQL details, storage keys, URLs or SDK metadata.
 */
export function diagnosticErrorTags(error: unknown): Record<string, string | number> {
  const tags: Record<string, string | number> = {};
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  let fetchFailed = false;
  for (let n = 0; pending.length && n < 12; n++) {
    const candidate = pending.shift();
    if (!candidate || typeof candidate !== 'object' || seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      const item = candidate as RecordValue;
      if (typeof item.operation === 'string' && ENUMS.storage_operation!.has(item.operation)) tags.storage_operation = item.operation;
      if (Array.isArray(item.configurationFields)) {
        const fields = [...new Set(item.configurationFields.slice(0, 10).filter(field => typeof field === 'string' && CONFIGURATION_FIELDS.has(field)))];
        if (fields.length) tags.configuration_fields = fields.sort().join(',');
      }
      const reasons = item.configurationReasons;
      if (reasons && typeof reasons === 'object' && !Array.isArray(reasons)) {
        const pairs = Object.entries(reasons).slice(0, 20).map(([field, reason]) => typeof reason === 'string' ? `${field}:${reason}` : null).filter(isConfigurationReason).sort();
        // Sentry cuts a tag value at 200 characters; drop whole pairs instead.
        while (pairs.join(',').length > 200) pairs.pop();
        if (pairs.length) tags.configuration_reasons = pairs.join(',');
      }
      const providerError = typeof item.name === 'string' && Object.hasOwn(PROVIDER_ERROR_KIND, item.name)
        ? PROVIDER_ERROR_KIND[item.name] : undefined;
      if (providerError && tags.provider_error === undefined) tags.provider_error = providerError;
      // Recorded by withKeySource (backend/src/lib/llm/providerErrors.ts); admitted only as a registry id.
      if (typeof item.keyProvider === 'string' && ENUMS.provider!.has(item.keyProvider) && tags.provider === undefined) tags.provider = item.keyProvider;
      const gateway = (candidate as Record<symbol, unknown>)[GATEWAY_ERROR] === true;
      if (item.name === 'AI_APICallError' || item.name === 'AI_StreamProviderError' || gateway) {
        // The SDK's parsed error body (`data.error.type`) or the stream error's own `type`; fixed protocol values only.
        // A gateway error maps every upstream type it does not know to internal_server_error, so the
        // upstream body on its APICallError cause is read first and the class's fixed `type` is the fallback.
        // That catch-all on a 4xx is the SDK's default branch, not the gateway's verdict: an account refusal
        // of a type outside the reviewed list carries no type rather than "internal_server_error".
        const sdkDefault = item.type === 'internal_server_error' && typeof item.statusCode === 'number' && item.statusCode < 500;
        const providerType = gateway
          ? [record(record(record(item.cause).data).error).type, sdkDefault ? undefined : item.type].find(type => typeof type === 'string' && ENUMS.provider_error_type!.has(type))
          : record(record(item.data).error).type ?? item.type;
        if (typeof providerType === 'string' && ENUMS.provider_error_type!.has(providerType) && tags.provider_error_type === undefined) tags.provider_error_type = providerType;
        const reasonText = typeof item.message === 'string' ? item.message.slice(0, PROVIDER_REASON_SCAN_LIMIT) : undefined;
        const reason = reasonText === undefined ? undefined : PROVIDER_REASONS.find(([, pattern]) => pattern.test(reasonText))?.[0];
        if (reason && tags.provider_reason === undefined) tags.provider_reason = reason;
      }
      if (item.code === 'sentry_test') tags.diagnostic_test = 'true';
      // AppError identity: the thrower's own static label, never a dependency property.
      // The deepest kind wins: a wrapper names the operation that failed, the
      // cause names why (breadth-first, so a later visit is never shallower).
      const applicationKind = (candidate as Record<symbol, unknown>)[APPLICATION_KIND];
      if (isDiagnosticLabel(applicationKind)) tags.error_kind = applicationKind;
      for (const code of [item.code, item.name]) {
        if (typeof code === 'string' && ENUMS.failure_code!.has(code) && tags.failure_code === undefined) tags.failure_code = code;
      }
      // supabase-js hands a failed network call back as a plain object, not
      // an Error: `code` is '' and the undici cause survives only as text in
      // `details` ("Caused by: Error: connect ECONNREFUSED host:port
      // (ECONNREFUSED)"). Read the fixed code it appends in parentheses, never
      // the host or the prose around it (MIKE-BACKEND-X, 6T: every query an
      // install sent while its database gateway was unreachable arrived blank).
      if (tags.failure_code === undefined && typeof item.details === 'string') {
        for (const [, code] of item.details.slice(0, 8192).matchAll(/ \(([A-Za-z0-9_]{2,40})\)(?=\n|$)/g)) {
          if (code && ENUMS.failure_code!.has(code)) { tags.failure_code = code; break; }
        }
      }
      // Compare entire fixed runtime messages, with or without supabase-js's
      // "TypeError: " prefix; never retain any of their text.
      if (typeof item.message === 'string' && FETCH_FAILURE_MESSAGES.has(item.message.replace(/^(?:TypeError|FetchError): /, ''))) fetchFailed = true;
      const status = item.status ?? item.statusCode ?? record(item.$metadata).httpStatusCode;
      if (Number.isInteger(status) && Number(status) >= 400 && Number(status) <= 599 && tags.dependency_status === undefined) tags.dependency_status = Number(status);
      if (item.cause) pending.push(item.cause);
      if (item.lastError) pending.push(item.lastError);
      if (Array.isArray(item.errors)) pending.push(...item.errors.slice(0, 5));
    } catch {
      // Host objects/proxies may have throwing accessors. Reporting must not throw.
    }
  }
  if (tags.failure_code === undefined && fetchFailed) tags.failure_code = 'fetch_failed';
  return tags;
}

function framesFor(value: unknown): RecordValue[] {
  if (!Array.isArray(value)) return [];
  return value.slice(-100).flatMap(raw => {
    const frame = record(raw);
    const filename = codePath(frame.filename) ?? codePath(frame.abs_path);
    if (!filename) return [];
    const out: RecordValue = { filename };
    // abs_path/debug ids are needed to match uploaded source maps.
    if (codePath(frame.abs_path)) out.abs_path = codePath(frame.abs_path);
    for (const key of ['lineno', 'colno']) {
      if (Number.isSafeInteger(frame[key]) && Number(frame[key]) >= 0) out[key] = frame[key];
    }
    if (typeof frame.in_app === 'boolean') out.in_app = frame.in_app;
    // The function name says which of a file's throws fired; it is an
    // identifier in our source, the same class of data as the path.
    if (isRepositoryFrame(filename) && frame.in_app !== false && typeof frame.function === 'string' && FUNCTION_NAME.test(frame.function) && !/\.(?:pdf|docx?|xlsx?|pptx?|txt|csv|rtf|odt|html?)$/i.test(frame.function)) out.function = frame.function;
    // Omit source snippets, local variables and SDK frame extras.
    return [out];
  });
}

/** Nested console Errors arrive as a stack string; retain locations, not its message. */
function consoleFrames(value: unknown): RecordValue[] {
  if (typeof value !== 'string') return [];
  return framesFor(value.split('\n').slice(1, 101).flatMap(line => {
    const match = line.match(/(?:\(|\s)((?:(?:\.\/)?(?:backend|frontend|word-addin|packages|src|dist|node_modules|_next)\/|\/|[A-Za-z]:\\|https?:\/\/|webpack)[^\n]*?):(\d+):(\d+)\)?$/);
    return match ? [{ filename: match[1], lineno: Number(match[2]), colno: Number(match[3]) }] : [];
  }).reverse());
}

export function diagnosticEvent(value: unknown): RecordValue {
  const event = record(value);
  const tags = tagsFor(event.tags);
  const out: RecordValue = { tags };
  // Broad software versions aid reproduction without user-agent strings or devices.
  const softwareNames: Record<string, ReadonlySet<string>> = {
    browser: new Set(['Chrome', 'Chrome Mobile', 'Edge', 'Firefox', 'Safari', 'Mobile Safari', 'Opera']),
    runtime: new Set(['node', 'Node.js']),
  };
  const contexts: RecordValue = {};
  for (const [key, names] of Object.entries(softwareNames)) {
    const software = record(record(event.contexts)[key]);
    if (typeof software.name !== 'string' || !names.has(software.name)) continue;
    const version = typeof software.version === 'string' && /^v?\d+(?:\.\d+){0,3}$/.test(software.version) && software.version.length < 30 ? software.version : undefined;
    contexts[key] = { name: software.name, ...(version ? { version } : {}) };
  }
  if (Object.keys(contexts).length) out.contexts = contexts;
  if (typeof event.event_id === 'string' && HEX_ID.test(event.event_id)) out.event_id = event.event_id;
  if (typeof event.timestamp === 'number' && Number.isFinite(event.timestamp)) out.timestamp = event.timestamp;
  if (typeof event.level === 'string' && LEVELS.has(event.level)) out.level = event.level;
  if (event.platform === 'javascript' || event.platform === 'node') out.platform = event.platform;
  // Release/environment are operator-supplied build configuration, never request data.
  for (const key of ['release', 'environment']) {
    if (typeof event[key] === 'string' && /^[\w@.+/-]{1,100}$/.test(event[key])) out[key] = event[key];
  }
  const description = [tags.operation, tags.component ?? 'application', tags.stage, tags.error_kind, tags.warning_name, tags.warning_code, tags.http_method, tags.http_route, tags.http_status, tags.error_code, tags.office_code, tags.failure_code, tags.storage_operation, tags.provider_error, tags.provider_error_type, tags.provider_reason, tags.dependency_status].filter(v => v !== undefined).join(' / ');
  const values = record(event.exception).values;
  const exceptionValues = Array.isArray(values) ? values : [];
  // attachStacktrace gives captureMessage() a synthetic exception (mechanism
  // synthetic:true, value = the message text) so the call site is recorded.
  // It is still a message event: keep `message` (the title callers and the
  // e2e contract read) and carry the synthetic frames as its stacktrace,
  // instead of turning every reportApiFailure into an "Error".
  const syntheticMessage = typeof event.message === 'string' && exceptionValues.length > 0
    && exceptionValues.every(raw => record(record(raw).mechanism).synthetic === true);
  if (exceptionValues.length && !syntheticMessage) {
    const nestedFrames = consoleFrames(record(event.extra).error_stack);
    out.exception = { values: exceptionValues.slice(0, 10).map((raw, index) => {
      const exception = record(raw);
      const type = typeof exception.type === 'string' && ERROR_TYPE.test(exception.type) ? exception.type : 'Error';
      const safe: RecordValue = { type, value: `${tags.diagnostic_test === 'true' ? 'Diagnostic test' : 'Failure'} in ${description}` };
      // attachStacktrace gives console messages a synthetic exception. Prefer
      // the nested Error's actual throw site over that console call site.
      const frames = tags.capture_source === 'console' && nestedFrames.length && index === Math.min(exceptionValues.length, 10) - 1
        ? nestedFrames : framesFor(record(exception.stacktrace).frames);
      if (frames.length) safe.stacktrace = { frames };
      const handled = record(exception.mechanism).handled;
      if (typeof handled === 'boolean') safe.mechanism = { type: 'generic', handled };
      return safe;
    }) };
  } else {
    out.message = `${tags.diagnostic_test === 'true' ? 'Diagnostic test' : 'Failure'} in ${description}`;
    const frames = framesFor(record(event.stacktrace).frames);
    if (syntheticMessage) for (const raw of exceptionValues.slice(0, 10)) frames.push(...framesFor(record(record(raw).stacktrace).frames));
    frames.push(...consoleFrames(record(event.extra).error_stack));
    if (frames.length) out.stacktrace = { frames };
  }
  // Group by code location and controlled operation, never arbitrary text.
  // A pinned condition (the backend is unreachable) is one issue whatever the
  // route, method or stack, split only by its controlled component and code.
  const pinned = Array.isArray(event.fingerprint) && typeof event.fingerprint[0] === 'string' && PINNED_FINGERPRINTS.has(event.fingerprint[0]) ? event.fingerprint[0]
    : tags.component === 'runtime-warning' ? 'runtime-warning' : undefined;
  const pinnedStage = pinned === 'upstream-unavailable' && typeof tags.stage === 'string' && tags.stage !== 'gateway-fetch' ? [tags.stage] : [];
  // A process warning is one issue per name and code: the same deprecation
  // raised from two modules is one thing to fix, and the stack says where.
  out.fingerprint = pinned === 'runtime-warning' ? [pinned, String(tags.warning_name ?? ''), String(tags.warning_code ?? '')]
    : pinned ? [pinned, String(tags.component ?? 'application'), String(tags.failure_code ?? ''), ...pinnedStage] : ['{{ default }}', String(tags.operation ?? ''), String(tags.error_kind ?? ''), String(tags.job_kind ?? ''), String(tags.component ?? 'application'), String(tags.stage ?? ''), String(tags.http_route ?? ''), String(tags.http_status ?? ''), String(tags.failure_code ?? ''), String(tags.file_type ?? ''), String(tags.provider_error ?? ''), String(tags.dependency_status ?? ''), String(tags.warning_name ?? ''), String(tags.warning_code ?? ''),
      // These optional diagnostics add grouping detail when present. Other fields above
      // can still change grouping as the privacy schema evolves.
      ...[tags.provider_error_type, tags.provider_reason].filter(v => v !== undefined).map(String)];
  // The path the request took before it failed: stage names only (our
  // labels, pushed by markStage), newest last, never a message or data.
  const crumbs = Array.isArray(event.breadcrumbs) ? event.breadcrumbs : [];
  const trail = crumbs.flatMap(raw => {
    const crumb = record(raw);
    if (crumb.category !== 'mike.stage' || !isDiagnosticLabel(crumb.message)) return [];
    const out: RecordValue = { category: 'mike.stage', message: crumb.message };
    if (typeof crumb.timestamp === 'number' && Number.isFinite(crumb.timestamp)) out.timestamp = crumb.timestamp;
    return [out];
  }).slice(-20);
  if (trail.length) out.breadcrumbs = trail;
  if (pinned === 'upload-storage-put') (out.fingerprint as string[]).push(String(tags.http_status ?? ''));
  const extra: RecordValue = {};
  for (const [key, entry] of Object.entries(record(event.extra))) {
    if (ID_KEYS.has(key) && typeof entry === 'string' && UUID.test(entry)) extra[key] = entry;
  }
  if (Object.keys(extra).length) out.extra = extra;
  const images = record(event.debug_meta).images;
  if (Array.isArray(images)) {
    const safeImages = images.flatMap(raw => {
      const image = record(raw);
      const code_file = codePath(image.code_file);
      return image.type === 'sourcemap' && typeof image.debug_id === 'string' && UUID.test(image.debug_id) && code_file
        ? [{ type: 'sourcemap', code_file, debug_id: image.debug_id }] : [];
    });
    if (safeImages.length) out.debug_meta = { images: safeImages };
  }
  return out;
}

export type TelemetryItemType = 'log' | 'trace_metric';
/** How many of `count` items of this type may leave now; the runtime's volume policy. */
export type TelemetryBudget = (type: TelemetryItemType, count: number) => number;

const TELEMETRY_CONTENT_TYPE: Record<TelemetryItemType, string> = {
  log: 'application/vnd.sentry.items.log+json',
  trace_metric: 'application/vnd.sentry.items.trace-metric+json',
};
const LOG_LEVELS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
const METRIC_TYPES = new Set(['counter', 'gauge', 'distribution']);
/** `[scope] message`, as lib/log writes it from static source text; `{}` stands where a value was printed. */
const LOG_BODY = /^\[[A-Za-z][A-Za-z0-9_/.-]{0,39}\] [^\x00-\x1f\x7f]{1,200}$/;
const METRIC_NAME = /^[a-z][a-z0-9_.]{0,63}$/;
/**
 * The attributes a log or metric may carry. A new one is added here, in both
 * copies of this file, with a reason it cannot hold a client's data: shape
 * alone does not tell an identifier from a file name or a key.
 */
const TELEMETRY_ATTRIBUTES = new Set(['kind', 'tool', 'outcome', 'count']);
/** An identifier, never a sentence: no spaces, quotes or slashes. */
const ATTRIBUTE_TEXT = /^[A-Za-z0-9_.:-]{1,64}$/;
const SDK_ATTRIBUTE_TEXT = /^[A-Za-z0-9_.:@+/-]{1,100}$/;

/**
 * Attributes rebuilt from an allowlist: only the keys in TELEMETRY_ATTRIBUTES,
 * each with a number, a boolean or an identifier-shaped string. Everything
 * else is dropped, including the SDK's own attributes (user.*,
 * server.address, sentry.*) except environment and release.
 */
function telemetryAttributes(input: unknown): RecordValue {
  const out: RecordValue = {};
  for (const [key, typed] of Object.entries(record(input))) {
    const { value, type } = record(typed);
    if (key === 'sentry.environment' || key === 'sentry.release') {
      if (typeof value === 'string' && SDK_ATTRIBUTE_TEXT.test(value)) out[key] = { value, type: 'string' };
      continue;
    }
    if (!TELEMETRY_ATTRIBUTES.has(key)) continue;
    if (typeof value === 'boolean') out[key] = { value, type: 'boolean' };
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = { value, type: type === 'integer' && Number.isInteger(value) ? 'integer' : 'double' };
    else if (typeof value === 'string' && ATTRIBUTE_TEXT.test(value)) out[key] = { value, type: 'string' };
  }
  return out;
}

/** The log or metric items of one container that may leave, each rebuilt field by field. */
export function telemetryItems(type: TelemetryItemType, payload: unknown): RecordValue[] {
  const items = record(payload).items;
  if (!Array.isArray(items)) return [];
  return items.flatMap(raw => {
    const item = record(raw);
    if (typeof item.timestamp !== 'number' || !Number.isFinite(item.timestamp)) return [];
    const out: RecordValue = { timestamp: item.timestamp };
    if (typeof item.trace_id === 'string' && HEX_ID.test(item.trace_id)) out.trace_id = item.trace_id;
    if (type === 'log') {
      if (typeof item.level !== 'string' || !LOG_LEVELS.has(item.level)) return [];
      if (typeof item.body !== 'string' || !LOG_BODY.test(item.body)) return [];
      out.level = item.level;
      out.body = item.body;
      if (Number.isInteger(item.severity_number)) out.severity_number = item.severity_number;
    } else {
      if (typeof item.name !== 'string' || !METRIC_NAME.test(item.name)) return [];
      if (typeof item.type !== 'string' || !METRIC_TYPES.has(item.type)) return [];
      if (typeof item.value !== 'number' || !Number.isFinite(item.value)) return [];
      // Relay requires a trace id on a metric; one that is not ours to vouch for is not sent.
      if (out.trace_id === undefined) return [];
      out.name = item.name;
      out.type = item.type;
      out.value = item.value;
    }
    out.attributes = telemetryAttributes(item.attributes);
    return [out];
  });
}

/**
 * Drop all telemetry but error events, even if a future SDK enables more by
 * default. With a `telemetry` budget, structured logs and metrics leave too,
 * rebuilt by telemetryItems and limited by that budget.
 */
export function diagnosticEnvelope(envelope: Envelope, destination?: string, telemetry?: TelemetryBudget): Envelope | null {
  const items: Envelope[1] = envelope[1].flatMap(([header, payload]): Envelope[1] => {
    if (header.type === 'event') return [[{ type: 'event' }, diagnosticEvent(payload)]];
    if (!telemetry || (header.type !== 'log' && header.type !== 'trace_metric')) return [];
    const safe = telemetryItems(header.type, payload);
    const allowed = safe.slice(0, Math.max(0, Math.floor(telemetry(header.type, safe.length))));
    return allowed.length
      ? [[{ type: header.type, item_count: allowed.length, content_type: TELEMETRY_CONTENT_TYPE[header.type] }, { version: 2, items: allowed }]]
      : [];
  });
  if (!items.length) return null;
  const header: RecordValue = {};
  // Next's tunnel needs a DSN. Use client configuration, never envelope input.
  if (destination && envelope[0].dsn !== undefined) header.dsn = destination;
  const id = envelope[0].event_id;
  if (typeof id === 'string' && HEX_ID.test(id)) header.event_id = id;
  return [header, items];
}

/** Applies to browser, server, workers and add-in, in both install modes. */
export function privacyBoundaryIntegration(options: { acceptEvent?: (event: RecordValue) => boolean; telemetry?: TelemetryBudget } = {}) {
  return {
    name: 'MikePrivacyBoundary',
    setup(client: {
      getTransport(): Transport | undefined;
      getDsn?(): { protocol: string; publicKey?: string; host: string; port?: string; path?: string; projectId: string } | undefined;
    }) {
      const transport = client.getTransport();
      if (!transport) return;
      const send = transport.send.bind(transport);
      const dsn = client.getDsn?.();
      const destination = dsn?.publicKey ? `${dsn.protocol}://${dsn.publicKey}@${dsn.host}${dsn.port ? `:${dsn.port}` : ''}/${dsn.path ? `${dsn.path}/` : ''}${dsn.projectId}` : undefined;
      transport.send = envelope => {
        const safe = diagnosticEnvelope(envelope, destination, options.telemetry);
        if (!safe) return Promise.resolve({});
        const items = safe[1].filter(([header, payload]) => header.type !== 'event' || (options.acceptEvent?.(record(payload)) ?? true));
        if (!items.length) return Promise.resolve({});
        return send([safe[0], items]);
      };
    },
  };
}
