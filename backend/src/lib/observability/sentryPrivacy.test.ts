import { eventBudget } from "./sentryVolume";
import { afterEach, describe, expect, it, vi } from 'vitest';
import { identifyApplicationError, diagnosticEnvelope, diagnosticErrorTags, diagnosticEvent, diagnosticRoute, privacyBoundaryIntegration } from './sentryPrivacy';

const id = '8f1c2a3e-1234-4bcd-9e0f-1234567890ab';
const eventId = '1234567890abcdef1234567890abcdef';
afterEach(() => vi.restoreAllMocks());

describe('outbound telemetry privacy boundary', () => {
  it.each(['Synthetic_Client_Jane_Doe_NDA.pdf', 'Jane Doe medical claim', '秘密の依頼人契約.docx'])('drops client-controlled text in every event carrier: %s', privateName => {
    const out = diagnosticEvent({
      event_id: eventId, message: privateName, logentry: { message: privateName },
      transaction: privateName, fingerprint: [privateName], logger: privateName,
      request: { url: '/documents?filename=' + privateName, headers: { 'X-Custom-Secret': privateName }, query_string: privateName, data: privateName },
      user: { id: privateName }, server_name: privateName,
      breadcrumbs: [{ message: privateName, data: { filename: privateName } }, { category: 'mike.stage', message: privateName, data: { filename: privateName } }],
      extra: { detail: privateName, name: privateName, message: privateName, error_stack: privateName, document_id: privateName },
      contexts: { trace: { data: privateName }, os: { name: privateName } },
      tags: { component: privateName, stage: privateName, document_id: privateName, error_code: privateName, operation: privateName, error_kind: privateName, warning_name: privateName, warning_code: privateName, what: privateName, request_id: privateName, http_route: '/documents/' + privateName + '?q=' + privateName },
      exception: { values: [{ type: privateName, value: privateName, module: privateName, mechanism: { data: privateName }, stacktrace: { frames: [{ filename: privateName, function: privateName, vars: { name: privateName }, context_line: privateName }] } }] },
      debug_meta: { images: [{ type: 'sourcemap', code_file: privateName, debug_id: privateName }] },
      future_sdk_field: privateName,
    });
    expect(JSON.stringify(out)).not.toContain(privateName);
    expect(out.tags).toEqual({ http_route: '/documents/:id' });
    expect(out).not.toHaveProperty('request');
    expect(out).not.toHaveProperty('breadcrumbs');
    expect(out).not.toHaveProperty('user');
  });

  it('retains actionable controlled diagnostics, correlation IDs, stack lines and source-map IDs', () => {
    const out = diagnosticEvent({
      event_id: eventId, timestamp: 123, level: 'error', platform: 'javascript', release: 'mike@abc123', environment: 'self-hosted',
      tags: { service: 'mike-backend', component: 'upload-worker', stage: 'conversion', http_method: 'POST', http_route: '/api/projects/' + id + '/documents', http_status: '500', request_id: id, network: true, project: 'false', error_code: 'internal_error' },
      extra: { document_id: id, filename: 'Private NDA.pdf' },
      exception: { values: [{ type: 'TypeError', value: 'Private NDA.pdf', mechanism: { handled: true, data: 'secret' }, stacktrace: { frames: [{ filename: '/Users/private/work/mike/backend/src/convert.ts', abs_path: '/Users/private/work/mike/backend/src/convert.ts', lineno: 42, colno: 7, in_app: true, function: 'convertDocument', context_line: 'privateName', vars: { secret: true } }] } }] },
      debug_meta: { images: [{ type: 'sourcemap', code_file: '/Users/private/work/mike/backend/src/convert.ts', debug_id: id }] },
    });
    expect(out).toMatchObject({ event_id: eventId, timestamp: 123, level: 'error', release: 'mike@abc123', environment: 'self-hosted', extra: { document_id: id }, tags: { request_id: id, http_route: '/api/projects/:id/documents', http_status: 500 } });
    expect(out.exception).toEqual({ values: [{ type: 'TypeError', value: 'Failure in upload-worker / conversion / POST / /api/projects/:id/documents / 500 / internal_error', mechanism: { type: 'generic', handled: true }, stacktrace: { frames: [{ filename: 'backend/src/convert.ts', abs_path: 'backend/src/convert.ts', lineno: 42, colno: 7, in_app: true, function: 'convertDocument' }] } }] });
    expect(out.debug_meta).toEqual({ images: [{ type: 'sourcemap', code_file: 'backend/src/convert.ts', debug_id: id }] });
    expect(JSON.stringify(out)).not.toContain('private');
  });

  it('handles browser bundle paths and removes URL credentials, query, fragment and host', () => {
    const out = diagnosticEvent({ stacktrace: { frames: [{ filename: 'https://private.example/_next/static/chunks/app.js?filename=Private.pdf#secret', lineno: 1, colno: 30 }, { filename: '/home/private/contract.pdf' }, { filename: undefined }] } });
    expect(out.stacktrace).toEqual({ frames: [{ filename: '_next/static/chunks/app.js', lineno: 1, colno: 30 }] });
    expect(out.message).toBe('Failure in application');
    expect(diagnosticRoute('https://private.example/api/documents/Private.pdf?q=private')).toBe('/api/documents/:id');
    expect(diagnosticRoute('')).toBe('/');
  });

  it('keeps nested console stack locations and Word bundle source-map links without their prose', () => {
    const out = diagnosticEvent({ extra: { error_stack: 'Error: Private NDA.pdf\n    at convert (/work/mike/backend/src/convert.ts:42:7)\ninvalid' }, debug_meta: { images: [{ type: 'sourcemap', code_file: 'http://localhost:3100/taskpane.1234abcd.js', debug_id: id }] } });
    expect(out.stacktrace).toEqual({ frames: [{ filename: 'backend/src/convert.ts', lineno: 42, colno: 7 }] });
    expect(out.debug_meta).toEqual({ images: [{ type: 'sourcemap', code_file: 'taskpane.1234abcd.js', debug_id: id }] });
    expect(JSON.stringify(out)).not.toContain('Private NDA');
    expect(diagnosticEvent({ tags: { office_host: 'Word', office_platform: 'Mac', office_version: '16.0.123', job_kind: 'extraction.extract' } }).tags).toEqual({ office_host: 'Word', office_platform: 'Mac', office_version: '16.0.123', job_kind: 'extraction.extract' });
  });

  it('keeps a whole-number outage_minutes tag and drops anything else', () => {
    expect(diagnosticEvent({ tags: { outage_minutes: 15 } }).tags).toEqual({ outage_minutes: 15 });
    expect(diagnosticEvent({ tags: { outage_minutes: '15' } }).tags).toEqual({ outage_minutes: 15 });
    expect(diagnosticEvent({ tags: { outage_minutes: '15 min' } }).tags).toEqual({});
    expect(diagnosticEvent({ tags: { outage_minutes: -1 } }).tags).toEqual({});
  });

  it('keeps a BullMQ queue name tag and drops one that is not a label', () => {
    expect(diagnosticEvent({ tags: { component: 'queue', stage: 'connection', queue: 'tabular-extraction' } }).tags).toEqual({ component: 'queue', stage: 'connection', queue: 'tabular-extraction' });
    expect(diagnosticEvent({ tags: { queue: 'Jane Doe NDA.pdf' } }).tags).toEqual({});
  });

  it('groups optional storage reads by code location and failure identity, not the raw best-effort fingerprint', () => {
    const event = (code: string, file: string) => diagnosticEvent({
      tags: { component: 'best-effort', what: 'optional-read', error_kind: 'storage.download_failed', failure_code: code },
      fingerprint: ['best-effort', 'optional-read'],
      exception: { values: [{ type: 'Error', stacktrace: { frames: [{ filename: file, lineno: 42, colno: 7 }] } }] },
    });
    const denied = event('AccessDenied', 'backend/src/modules/projects/projects.documents.ts');
    const reset = event('ECONNRESET', 'backend/src/modules/documents/documents.trackedEdits.ts');
    expect(denied.fingerprint).toContain('{{ default }}');
    expect(denied.fingerprint).toContain('AccessDenied');
    expect(reset.fingerprint).toContain('ECONNRESET');
    expect(denied.fingerprint).not.toEqual(reset.fingerprint);
    expect(denied.exception).not.toEqual(reset.exception);
    expect(denied.fingerprint).not.toEqual(['best-effort', 'optional-read']);
  });

  it('ignores tag names inherited from Object.prototype', () => {
    expect(diagnosticEvent({ tags: { constructor: 'constructor', toString: 'toString' } }).tags).toEqual({});
  });

  it.each(['session', 'sessions', 'client_report', 'transaction', 'attachment', 'replay_event', 'replay_recording', 'log', 'span', 'metric', 'profile', 'feedback', 'future_item'])('rejects %s items before network serialization', type => {
    expect(diagnosticEnvelope([{ trace: { transaction: 'Private.pdf' } }, [[{ type, filename: 'Private.pdf' }, { did: 'private-user' }]]])).toBeNull();
  });

  it('lets logs and metrics leave only with a budget, rebuilt from named attributes and identifier-shaped values', () => {
    const trace = 'a'.repeat(32);
    const log = { timestamp: 1, level: 'warn', body: '[dbq] poll failed', trace_id: trace, span_id: 'private', severity_number: 13, attributes: {
      tool: { value: 'read_document', type: 'string' }, count: { value: 2, type: 'integer' }, ok: { value: true, type: 'boolean' }, api_key: { value: 'sk-private-token', type: 'string' }, matter: { value: 'Private.pdf', type: 'string' },
      filename: { value: 'Private agreement.pdf', type: 'string' }, 'user.email': { value: 'a@example.com', type: 'string' },
      'server.address': { value: 'host-1', type: 'string' }, 'sentry.environment': { value: 'production', type: 'string' },
    } };
    const envelope = (type: string, items: unknown[]): Parameters<typeof diagnosticEnvelope>[0] => [{ sdk: { name: 'private' } }, [[{ type, item_count: 9, length: 99 }, { version: 2, ingest_settings: { infer_ip: 'auto' }, items }]]];
    expect(diagnosticEnvelope(envelope('log', [log]))).toBeNull();
    expect(diagnosticEnvelope(envelope('log', [log]), undefined, () => 0)).toBeNull();
    expect(diagnosticEnvelope(envelope('log', [log, { ...log, body: 'Private agreement.pdf failed' }, { ...log, level: 'loud' }]), undefined, (_type, count) => count)).toEqual([{}, [[
      { type: 'log', item_count: 1, content_type: 'application/vnd.sentry.items.log+json' },
      { version: 2, items: [{ timestamp: 1, trace_id: trace, level: 'warn', body: '[dbq] poll failed', severity_number: 13, attributes: {
        tool: { value: 'read_document', type: 'string' }, count: { value: 2, type: 'integer' },
        'sentry.environment': { value: 'production', type: 'string' },
      } }] },
    ]]]);
    const metric = { timestamp: 1, trace_id: trace, name: 'tool_activity', type: 'counter', value: 2, attributes: { outcome: { value: 'refused', type: 'string' } } };
    const kept = diagnosticEnvelope(envelope('trace_metric', [metric, { ...metric, name: 'Private agreement' }, { ...metric, trace_id: undefined }, { ...metric, value: 'two' }]), undefined, (_type, count) => count);
    expect(kept).toEqual([{}, [[
      { type: 'trace_metric', item_count: 1, content_type: 'application/vnd.sentry.items.trace-metric+json' },
      { version: 2, items: [{ timestamp: 1, trace_id: trace, name: 'tool_activity', type: 'counter', value: 2, attributes: { outcome: { value: 'refused', type: 'string' } } }] },
    ]]]);
    expect(JSON.stringify(kept)).not.toContain('Private');
    expect(JSON.stringify(diagnosticEnvelope(envelope('log', [log]), undefined, (_type, count) => count))).not.toMatch(/sk-private-token|Private\.pdf/);
  });

  it('rebuilds mixed envelopes and removes payload sizes and arbitrary envelope metadata', () => {
    const safe = diagnosticEnvelope([{ event_id: eventId, trace: { transaction: 'Private.pdf' }, private: true }, [[{ type: 'session' }, { did: 'private' }], [{ type: 'event', length: 999, filename: 'Private.pdf' }, { message: 'Private.pdf' }]]]);
    expect(safe).toEqual([{ event_id: eventId }, [[{ type: 'event' }, diagnosticEvent({})]]]);
    expect(diagnosticEnvelope([{}, [[{ type: 'event' }, null]]])).toEqual([{}, [[{ type: 'event' }, diagnosticEvent({})]]]);
  });

  it('routes tunneled reports using the configured public DSN, never private envelope text', async () => {
    const send = vi.fn().mockResolvedValue({ statusCode: 200 });
    const transport = { send };
    privacyBoundaryIntegration().setup({ getTransport: () => transport, getDsn: () => ({ protocol: 'https', publicKey: 'public-key', host: 'sentry.example', port: '443', path: 'ingest', projectId: '123' }) });
    await transport.send([{ dsn: 'Private NDA.pdf' }, [[{ type: 'event' }, {}]]]);
    expect(send).toHaveBeenCalledWith([{ dsn: 'https://public-key@sentry.example:443/ingest/123' }, [[{ type: 'event' }, diagnosticEvent({})]]]);
  });

  it('preserves transport responses and flush ownership', async () => {
    const send = vi.fn().mockResolvedValue({ statusCode: 503 });
    const transport = { send, flush: vi.fn() };
    privacyBoundaryIntegration().setup({ getTransport: () => transport });
    expect(await transport.send([{}, [[{ type: 'event' }, { message: 'private' }]]])).toEqual({ statusCode: 503 });
    await transport.send([{}, [[{ type: 'session' }, { did: 'private' }]]]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(transport.flush).not.toHaveBeenCalled();
    expect(() => privacyBoundaryIntegration().setup({ getTransport: () => undefined })).not.toThrow();
  });
});

describe('quota budget', () => {
  const failure = (component: string, filename = 'backend/src/modules/uploads/uploads.processing.ts'): Parameters<typeof diagnosticEnvelope>[0] =>
    [{}, [[{ type: 'event' }, { tags: { component, stage: 'claim' }, exception: { values: [{ type: 'Error', value: 'private', stacktrace: { frames: [{ filename, lineno: 10 }] } }] } }]]];
  const setup = () => {
    const send = vi.fn().mockResolvedValue({});
    const transport = { send };
    privacyBoundaryIntegration({ acceptEvent: eventBudget() }).setup({ getTransport: () => transport });
    const sentOccurrences = () => send.mock.calls.map(([envelope]) => (envelope[1][0][1] as { tags: { occurrence: number } }).tags.occurrence);
    return { transport, send, sentOccurrences };
  };

  // The 2026-09-23 incident: a poll loop failing once a second for nine hours.
  it('sends a stuck loop at doubling occurrences, not every tick', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    const { transport, sentOccurrences } = setup();
    for (let tick = 0; tick < 9 * 3600; tick++) {
      clock.mockReturnValue(tick * 1000);
      await transport.send(failure('upload-worker'));
    }
    // 15 events for 32,400 failures (the old 60-a-minute cap allowed all of them).
    expect(sentOccurrences()).toEqual(Array.from({ length: 15 }, (_, i) => 2 ** i));
  });

  it('keys issues the way Sentry groups them: rewritten text, distinct tags and code locations', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(0);
    const { transport, send } = setup();
    // Different private messages collapse to one diagnostic event, so one issue.
    await transport.send([{}, [[{ type: 'event' }, { tags: { component: 'dbq' }, message: 'job 1 failed' }]]]);
    await transport.send([{}, [[{ type: 'event' }, { tags: { component: 'dbq' }, message: 'job 2 failed' }]]]);
    await transport.send([{}, [[{ type: 'event' }, { tags: { component: 'dbq' }, message: 'job 3 failed' }]]]);
    expect(send).toHaveBeenCalledTimes(2);
    await transport.send(failure('upload-worker'));
    await transport.send(failure('app-jobs'));
    await transport.send(failure('upload-worker', 'backend/src/lib/dbq/runner.ts'));
    expect(send).toHaveBeenCalledTimes(5);
  });

  it('starts an issue over after an hour of quiet', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    const { transport, sentOccurrences } = setup();
    for (let n = 0; n < 3; n++) await transport.send(failure('upload-worker'));
    clock.mockReturnValue(60 * 60_000);
    await transport.send(failure('upload-worker'));
    expect(sentOccurrences()).toEqual([1, 2, 1]);
  });

  it('reserves capacity for new/severe failures while enforcing the total daily ceiling', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    const { transport, send } = setup();
    for (let n = 0; n < 5; n++) {
      for (let attempt = 0; attempt < 64; attempt++) await transport.send(failure('upload-worker', `backend/src/file${n}.ts`));
    }
    expect(send).toHaveBeenCalledTimes(30); // five new issues plus 25 repeats
    const fatal = failure('upload-worker', 'backend/src/file0.ts');
    (fatal[1][0]![1] as Record<string, unknown>).level = 'fatal';
    await transport.send(fatal);
    expect(send).toHaveBeenCalledTimes(31);
    for (let n = 5; n < 100; n++) await transport.send(failure('upload-worker', `backend/src/file${n}.ts`));
    expect(send).toHaveBeenCalledTimes(50);
    clock.mockReturnValue(24 * 60 * 60_000);
    await transport.send(failure('upload-worker', 'backend/src/next-day.ts'));
    expect(send).toHaveBeenCalledTimes(51);
  });

  it('forgets quiet issues once a long-running process has seen a thousand', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    const { transport, sentOccurrences } = setup();
    for (let n = 0; n < 1_001; n++) await transport.send(failure('upload-worker', `backend/src/file${n}.ts`));
    clock.mockReturnValue(24 * 60 * 60_000);
    for (let n = 0; n < 2; n++) await transport.send(failure('upload-worker', 'backend/src/file0.ts'));
    expect(sentOccurrences().slice(-2)).toEqual([1, 2]);
  });

  it('delivers diagnostic probes only within the total ceiling', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(0);
    const { transport, send } = setup();
    const probe: Parameters<typeof diagnosticEnvelope>[0] = [{}, [[{ type: 'event' }, { tags: { diagnostic_test: 'true' }, message: 'probe' }]]];
    for (let n = 0; n < 60; n++) await transport.send(probe);
    expect(send).toHaveBeenCalledTimes(50);
  });
});


describe('bounded error diagnostics', () => {
  it('finds network causes inside an AggregateError without private prose', () => {
    const cause = Object.assign(new Error('private host / client document'), { code: 'ECONNREFUSED', address: 'private host' });
    const error = new TypeError('fetch failed', { cause: new AggregateError([cause]) });
    const tags = diagnosticErrorTags(error);
    expect(tags).toEqual({ failure_code: 'ECONNREFUSED' });
    expect(diagnosticEvent({ tags }).tags).toEqual(tags);
    expect(JSON.stringify(diagnosticEvent({ tags }))).not.toContain('private');
  });

  it('reads the network code supabase-js folds into a plain result error, never its host or prose', () => {
    // supabase-js answers a rejected fetch with { message, details, hint, code: '' }
    // (details = "<name>: <message>\n\nCaused by: <name>: <message> (<code>)\n<stack>").
    const result = {
      message: 'TypeError: fetch failed',
      details: 'TypeError: fetch failed\n\nCaused by: Error: connect ECONNREFUSED private.host:5432 (ECONNREFUSED)\n    at private (node:net:1)',
      hint: '',
      code: '',
    };
    const wrapped = new Error('Dependency failure (non-Error value)', { cause: result });
    expect(diagnosticErrorTags(wrapped)).toEqual({ failure_code: 'ECONNREFUSED' });
    expect(JSON.stringify(diagnosticEvent({ tags: diagnosticErrorTags(wrapped) }))).not.toContain('private');
    // No usable cause code: the fixed fetch message alone, with the SDK's prefix.
    expect(diagnosticErrorTags({ message: 'TypeError: fetch failed', details: 'TypeError: fetch failed\n    at private', code: '' })).toEqual({ failure_code: 'fetch_failed' });
    expect(diagnosticErrorTags(new Error('wrapper', { cause: { message: 'TypeError: fetch failed', code: '' } }))).toEqual({ failure_code: 'fetch_failed' });
    // Parenthesised words that are not fixed vocabulary never become a code.
    expect(diagnosticErrorTags({ message: 'TypeError: private request failed', details: 'Caused by: Error: private (private_code)\n', code: '' })).toEqual({});
  });

  it('names the codes PostgREST and Postgres emit while the database restarts', () => {
    // PGRST002/PGRST003: PostgREST cannot build its schema cache / get a pooled
    // connection; 57P02: crash shutdown. Unlisted, MIKE-BACKEND-4C and 8N arrived blank.
    for (const code of ['PGRST002', 'PGRST003', '57P02']) {
      const wrapped = new Error('Dependency failure (non-Error value)', { cause: { code, message: 'x', details: '', hint: '' } });
      expect(diagnosticErrorTags(wrapped)).toEqual({ failure_code: code });
    }
  });

  it('keeps storage status and known database codes, drops arbitrary codes and metadata', () => {
    const tags = diagnosticErrorTags({ name: 'AccessDenied', $metadata: { httpStatusCode: 403, requestId: 'private' } });
    expect(diagnosticEvent({ tags }).tags).toEqual({ failure_code: 'AccessDenied', dependency_status: 403 });
    expect(diagnosticErrorTags({ code: '42P01', message: 'private table' })).toEqual({ failure_code: '42P01' });
    expect(diagnosticErrorTags({ code: 'private client', name: 'private client', status: 'private' })).toEqual({});
    expect(diagnosticEvent({ tags: { failure_code: 'private', capture_source: 'private', file_type: 'private', dependency_status: 'private', diagnostic_test: 'private' } }).tags).toEqual({});
  });

  it('handles cyclic errors, huge aggregates and throwing accessors', () => {
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    expect(diagnosticErrorTags(cyclic)).toEqual({});
    expect(diagnosticErrorTags({ get code() { throw new Error('private'); } })).toEqual({});
    expect(diagnosticErrorTags({ errors: Array(1000).fill(cyclic) })).toEqual({});
  });

  it('groups distinct known causes separately while unknown text never affects grouping', () => {
    const fingerprint = (code: string) => diagnosticEvent({ tags: { failure_code: code } }).fingerprint;
    expect(fingerprint('ECONNREFUSED')).not.toEqual(fingerprint('ENOTFOUND'));
    expect(fingerprint('private A')).toEqual(fingerprint('private B'));
  });
});


it('retains only known software names and numeric versions, never user-agent data', () => {
  expect(diagnosticEvent({ contexts: {
    browser: { name: 'Chrome', version: '152.0.0', userAgent: 'private' },
    runtime: { name: 'node', version: 'v22.23.1', private: 'private' },
    device: { name: 'private' },
  } }).contexts).toEqual({ browser: { name: 'Chrome', version: '152.0.0' }, runtime: { name: 'node', version: 'v22.23.1' } });
  expect(diagnosticEvent({ contexts: { browser: { name: 'private', version: '1.0' }, runtime: { name: 'node', version: 'private' } } }).contexts).toEqual({ runtime: { name: 'node' } });
  expect(diagnosticErrorTags(new TypeError('Failed to fetch'))).toEqual({ failure_code: 'fetch_failed' });
  expect(diagnosticErrorTags(new TypeError('Failed to fetch private document'))).toEqual({});
});


it('separates diagnostic probes and allowlists configuration field names', () => {
  const probe = diagnosticEvent({ tags: diagnosticErrorTags({ code: 'sentry_test' }) });
  expect(probe.tags).toEqual({ diagnostic_test: 'true' });
  expect(probe.message).toBe('Diagnostic test in application');
  expect(diagnosticErrorTags({ configurationFields: ['SUPABASE_URL', 'private-value', 'SUPABASE_URL'] })).toEqual({ configuration_fields: 'SUPABASE_URL' });
  expect(diagnosticEvent({ tags: { configuration_fields: 'SUPABASE_URL,private' } }).tags).toEqual({});
});

// MIKE-BACKEND-5M: the event named the field but not the mistake, so a
// placeholder, a short value and a missing one were indistinguishable.
it('allowlists a fixed reason code per configuration field, never a value', () => {
  expect(diagnosticErrorTags({ configurationReasons: {
    USER_API_KEYS_ENCRYPTION_SECRET: 'placeholder', DOWNLOAD_SIGNING_SECRET: 'too_short',
    SUPABASE_URL: 'https://private.example', 'private-field': 'missing', FRONTEND_URL: 31, API_PUBLIC_URL: 'not_https:extra',
  } })).toEqual({ configuration_reasons: 'DOWNLOAD_SIGNING_SECRET:too_short,USER_API_KEYS_ENCRYPTION_SECRET:placeholder' });
  expect(diagnosticErrorTags({ configurationReasons: ['SUPABASE_URL:missing'] })).toEqual({});
  expect(diagnosticErrorTags({ configurationFields: ['LLM_PROVIDER_DATA_RETENTION'], configurationReasons: { LLM_PROVIDER_DATA_RETENTION: 'invalid' } }))
    .toEqual({ configuration_fields: 'LLM_PROVIDER_DATA_RETENTION', configuration_reasons: 'LLM_PROVIDER_DATA_RETENTION:invalid' });
  const tag = 'DOWNLOAD_SIGNING_SECRET:missing,USER_API_KEYS_ENCRYPTION_SECRET:too_short';
  expect(diagnosticEvent({ tags: { configuration_reasons: tag } }).tags).toEqual({ configuration_reasons: tag });
  for (const bad of ['SUPABASE_URL:private', 'private:missing', 'SUPABASE_URL', 'SUPABASE_URL:missing:31', 'SUPABASE_URL:missing,private', 7]) {
    expect(diagnosticEvent({ tags: { configuration_reasons: bad } }).tags).toEqual({});
  }
  // Every allowlisted field at once still fits one Sentry tag value.
  const every = diagnosticErrorTags({ configurationReasons: Object.fromEntries('SUPABASE_URL SUPABASE_PUBLISHABLE_KEY SUPABASE_ANON_KEY SUPABASE_SECRET_KEY AUTH_HANDOFF_ENCRYPTION_SECRET DOWNLOAD_SIGNING_SECRET USER_API_KEYS_ENCRYPTION_SECRET MCP_CONNECTORS_ENCRYPTION_SECRET FRONTEND_URL API_PUBLIC_URL WORD_ADDIN_URL'.split(' ').map(field => [field, 'placeholder'])) }).configuration_reasons as string;
  expect(every.length).toBeLessThanOrEqual(200);
  expect(diagnosticEvent({ tags: { configuration_reasons: every } }).tags).toEqual({ configuration_reasons: every });
});

it('keeps the count of failed boots in a row as a bounded number', () => {
  expect(diagnosticEvent({ tags: { boot_failure_count: 37 } }).tags).toEqual({ boot_failure_count: 37 });
  for (const bad of [0, -1, 1.5, 100001, '37 private', Number.NaN]) {
    expect(diagnosticEvent({ tags: { boot_failure_count: bad } }).tags).toEqual({});
  }
});


it('retains a known storage operation and its dependency cause without object keys', () => {
  const error = { name: 'StorageOperationError', operation: 'HEAD', key: 'private-document', cause: { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } } };
  expect(diagnosticErrorTags(error)).toEqual({ storage_operation: 'HEAD', failure_code: 'AccessDenied', dependency_status: 403 });
  expect(diagnosticErrorTags({ operation: 'private-document' })).toEqual({});
});


it('distinguishes real project endpoints while dropping IDs and query content', () => {
  for (const operation of ['directory', 'people', 'access', 'memory']) {
    expect(diagnosticRoute(`/projects/${id}/${operation}?private=value`)).toBe(`/projects/:id/${operation}`);
  }
});


it('prefers the nested console Error throw site over the SDK synthetic message stack', () => {
  const event = diagnosticEvent({
    tags: { capture_source: 'console' },
    exception: { values: [{ type: 'Error', stacktrace: { frames: [{ filename: 'src/logging.ts', lineno: 8 }] } }] },
    extra: { error_stack: 'Error: PRIVATE_DOCUMENT\n    at failing (backend/src/operation.ts:42:7)' },
  });
  expect(event.exception).toMatchObject({ values: [{ stacktrace: { frames: [{ filename: 'backend/src/operation.ts', lineno: 42, colno: 7 }] } }] });
  expect(JSON.stringify(event)).not.toContain('PRIVATE_DOCUMENT');
});


it('retains provider categories and retry status without response bodies or credentials', () => {
  const api = { name: 'AI_APICallError', statusCode: 401, responseBody: 'PRIVATE_PROVIDER_RESPONSE', apiKey: 'PRIVATE_KEY', requestBodyValues: { prompt: 'PRIVATE_PROMPT' } };
  const retry = { name: 'AI_RetryError', lastError: api };
  const wrapped = { name: 'AssistantStreamError', cause: { name: 'InvalidApiKeyError', cause: retry } };
  const tags = diagnosticErrorTags(wrapped);
  expect(tags).toEqual({ provider_error: 'invalid_api_key', dependency_status: 401 });
  expect(diagnosticErrorTags(retry)).toEqual({ provider_error: 'retry_exhausted', dependency_status: 401 });
  // Names are looked up as own keys only, so an inherited Object member is never a category.
  for (const name of ['constructor', 'toString', '__proto__']) expect(diagnosticErrorTags({ name })).toEqual({});
  expect(diagnosticErrorTags(api)).toEqual({ provider_error: 'api_call', dependency_status: 401 });
  expect(JSON.stringify(diagnosticEvent({ tags, extra: api }))).not.toContain('PRIVATE_');
  const cyclic: { lastError?: unknown } = {};
  cyclic.lastError = cyclic;
  expect(diagnosticErrorTags(cyclic)).toEqual({});
});

it('names a provider refusal by its protocol type and a fixed reason, never its text', () => {
  // MIK-89: every Anthropic/OpenAI 400 was "chat-stream / api_call / 400"
  // (MIKE-BACKEND-G), whatever the provider said was wrong.
  const refusal = (message: string, type = 'invalid_request_error') => ({
    name: 'AI_APICallError', statusCode: 400, message,
    data: { type: 'error', error: { type, message } },
  });
  expect(diagnosticErrorTags(refusal('prompt is too long: 215000 tokens > 200000 maximum PRIVATE_'))).toEqual({
    provider_error: 'api_call', provider_error_type: 'invalid_request_error', provider_reason: 'prompt_too_long', dependency_status: 400,
  });
  expect(diagnosticErrorTags(refusal('messages.3.content.1.image.source.base64: image exceeds 5 MB maximum')).provider_reason).toBe('invalid_image');
  expect(diagnosticErrorTags(refusal('tools.2.custom.input_schema: JSON schema is invalid')).provider_reason).toBe('invalid_tool_schema');
  // An unknown reason or a type outside the protocol vocabulary says nothing.
  expect(diagnosticErrorTags(refusal('PRIVATE_ something else', 'PRIVATE_type'))).toEqual({ provider_error: 'api_call', dependency_status: 400 });
  // A stream error after the response started carries its type itself.
  expect(diagnosticErrorTags({ name: 'AI_StreamProviderError', type: 'overloaded_error', statusCode: 503, message: 'Overloaded' }))
    .toEqual({ provider_error: 'stream_provider', provider_error_type: 'overloaded_error', dependency_status: 503 });

  const tags = { component: 'chat-stream', ...diagnosticErrorTags(refusal('prompt is too long PRIVATE_')) };
  const event = diagnosticEvent({ tags, exception: { values: [{ type: 'Error', value: 'prompt is too long PRIVATE_' }] } });
  expect((event.exception as { values: Array<{ value: string }> }).values[0]!.value)
    .toBe('Failure in chat-stream / api_call / invalid_request_error / prompt_too_long / 400');
  expect(JSON.stringify(event)).not.toContain('PRIVATE_');
  // Appended only when present: an event without them groups as before.
  expect(diagnosticEvent({ tags: { component: 'chat-stream', provider_error: 'api_call' } }).fingerprint).toHaveLength(14);
  expect(event.fingerprint).toEqual(expect.arrayContaining(['invalid_request_error', 'prompt_too_long']));
});

it('names a Vercel AI Gateway refusal by its type, preferring the upstream body over the class default', () => {
  // @ai-sdk/gateway marks every error with this symbol and wraps the APICallError as its cause.
  const gatewayError = (name: string, type: string, upstreamType: string) => ({
    [Symbol.for('vercel.ai.gateway.error')]: true, name, type, statusCode: 403, message: 'PRIVATE_ gateway text',
    cause: { name: 'AI_APICallError', statusCode: 403, message: 'PRIVATE_', data: { error: { type: upstreamType, message: 'PRIVATE_' } } },
  });
  const forbidden = { name: 'AssistantStreamError', cause: gatewayError('GatewayForbiddenError', 'forbidden', 'forbidden') };
  expect(diagnosticErrorTags(forbidden)).toMatchObject({ provider_error_type: 'forbidden', dependency_status: 403 });
  // The SDK maps an upstream type it does not know to its internal_server_error class, keeping the 403.
  // That class default is not the gateway's verdict on a 4xx, so the refusal carries its status and no type.
  const unknown = diagnosticErrorTags(gatewayError('GatewayInternalServerError', 'internal_server_error', 'PRIVATE_type'));
  expect(unknown).toMatchObject({ dependency_status: 403 });
  expect(unknown).not.toHaveProperty('provider_error_type');
  expect(diagnosticErrorTags({ ...gatewayError('GatewayInternalServerError', 'internal_server_error', 'PRIVATE_type'), statusCode: 500 }).provider_error_type).toBe('internal_server_error');
  expect(diagnosticErrorTags(gatewayError('GatewayInternalServerError', 'internal_server_error', 'internal_server_error')).provider_error_type).toBe('internal_server_error');
  expect(diagnosticErrorTags(gatewayError('GatewayInternalServerError', 'internal_server_error', 'permission_error')).provider_error_type).toBe('permission_error');
  const event = diagnosticEvent({ tags: { component: 'chat-stream', ...diagnosticErrorTags(forbidden) } });
  expect(event.tags).toMatchObject({ provider_error_type: 'forbidden' });
  expect(JSON.stringify(event)).not.toContain('PRIVATE_');
});

it('names an OpenRouter mandatory-reasoning 400 and an Anthropic credit-balance 400 by a fixed reason', () => {
  const refusal = (message: string) => ({ name: 'AppError', cause: { name: 'AI_APICallError', statusCode: 400, message } });
  expect(diagnosticErrorTags(refusal('[Google] Reasoning is mandatory for this endpoint and cannot be disabled.')).provider_reason).toBe('reasoning_required');
  expect(diagnosticErrorTags(refusal('Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.')).provider_reason).toBe('credit_balance');
  expect(diagnosticErrorTags(refusal('reasoning effort must be one of low, medium, high')).provider_reason).toBeUndefined();
  expect(diagnosticErrorTags(refusal('Your credit card was declined')).provider_reason).toBeUndefined();
  const event = diagnosticEvent({ tags: diagnosticErrorTags(refusal('Your credit balance is too low PRIVATE_')) });
  expect(event.tags).toMatchObject({ provider_reason: 'credit_balance' });
  expect(JSON.stringify(event)).not.toContain('PRIVATE_');
});

it('keeps only a registry adapter id as the provider tag', () => {
  expect(diagnosticEvent({ tags: { provider: 'azure-foundry' } }).tags).toEqual({ provider: 'azure-foundry' });
  expect(diagnosticEvent({ tags: { provider: 'https://llm.private.example/v1' } }).tags).toEqual({});
});

it('allows only bounded network context and known model endpoints', () => {
  expect(diagnosticEvent({ tags: { network_state: 'offline', request_origin: 'cross-origin' } }).tags).toEqual({ network_state: 'offline', request_origin: 'cross-origin' });
  expect(diagnosticEvent({ tags: { network_state: 'private-network', request_origin: 'https://private.example', provider_error: 'private' } }).tags).toEqual({});
  for (const operation of ['configured', 'ollama', 'openrouter', 'vercel', 'opencode-go']) {
    expect(diagnosticRoute(`/api/models/${operation}?key=private`)).toBe(`/api/models/${operation}`);
  }
});

// MIK-128: a backend that went away mid-response is a different moment from
// one that refused the connection. It is its own pinned issue per code, the
// connect-time fingerprint is unchanged, and a body timeout (a hang, not an
// outage) is never pinned at all.
it('splits a mid-stream gateway failure from a connect-time one and keeps body timeouts at default grouping', () => {
  const gateway = (stage: string, code: string, pinned = true) => diagnosticEvent({
    ...(pinned ? { fingerprint: ['upstream-unavailable'], level: 'warning' } : {}),
    tags: { component: 'api-gateway', stage, http_method: 'POST', http_route: '/chat', http_status: 200, failure_code: code },
    exception: { values: [{ type: 'TypeError', value: 'terminated' }] },
  });
  expect(gateway('gateway-fetch', 'ECONNREFUSED').fingerprint).toEqual(['upstream-unavailable', 'api-gateway', 'ECONNREFUSED']);
  expect(gateway('gateway-stream', 'UND_ERR_SOCKET').fingerprint).toEqual(['upstream-unavailable', 'api-gateway', 'UND_ERR_SOCKET', 'gateway-stream']);
  expect(gateway('gateway-stream', 'ECONNRESET').fingerprint).not.toEqual(gateway('gateway-fetch', 'ECONNRESET').fingerprint);
  const timeout = gateway('gateway-stream', 'UND_ERR_BODY_TIMEOUT', false);
  expect(timeout.fingerprint).toEqual(expect.arrayContaining(['{{ default }}', 'gateway-stream', 'UND_ERR_BODY_TIMEOUT']));
  expect(timeout.fingerprint).not.toContain('upstream-unavailable');
  // Other pinned conditions keep their fingerprint whatever their stage.
  expect(diagnosticEvent({ fingerprint: ['api-unreachable'], tags: { component: 'mike-api', stage: 'api-unreachable', failure_code: 'fetch_failed' } }).fingerprint)
    .toEqual(['api-unreachable', 'mike-api', 'fetch_failed']);
});

// MIKE-FRONTEND-J/4: an unreachable backend is one condition, not one issue
// per route/method/stack. A pinned caller fingerprint from a fixed vocabulary
// replaces code-location grouping; any other caller fingerprint is ignored.
it('groups a pinned unreachable-dependency condition as one issue per cause', () => {
  const gateway = (method: string, route: string, code = 'ECONNREFUSED') => diagnosticEvent({
    fingerprint: ['upstream-unavailable'], level: 'warning',
    tags: { component: 'api-gateway', stage: 'gateway-fetch', http_method: method, http_route: route, http_status: 503, failure_code: code },
    exception: { values: [{ type: 'TypeError', value: 'fetch failed' }] },
  });
  expect(gateway('POST', '/chat').fingerprint).toEqual(['upstream-unavailable', 'api-gateway', 'ECONNREFUSED']);
  expect(gateway('GET', `/projects/${id}`).fingerprint).toEqual(gateway('POST', '/chat').fingerprint);
  expect(gateway('GET', '/chat', 'ENOTFOUND').fingerprint).not.toEqual(gateway('GET', '/chat').fingerprint);
  expect(gateway('POST', '/chat').level).toBe('warning');
  expect(diagnosticEvent({ fingerprint: ['api-unreachable'], tags: { component: 'mike-api', stage: 'api-unreachable', failure_code: 'fetch_failed' } }))
    .toMatchObject({ fingerprint: ['api-unreachable', 'mike-api', 'fetch_failed'], message: 'Failure in mike-api / api-unreachable / fetch_failed' });
  // Unknown caller fingerprints keep the default, code-location grouping.
  expect((diagnosticEvent({ fingerprint: ['PRIVATE_TEXT'], tags: { component: 'api-gateway' } }).fingerprint as string[])[0]).toBe('{{ default }}');
  expect(diagnosticEvent({ tags: { error_code: 'upstream_unavailable', failure_code: 'EHOSTUNREACH' } }).tags).toEqual({ error_code: 'upstream_unavailable', failure_code: 'EHOSTUNREACH' });
  // Migrations not applied: the backend answers 503 schema_out_of_date.
  expect(diagnosticEvent({ tags: { error_code: 'schema_out_of_date' } }).tags).toEqual({ error_code: 'schema_out_of_date' });
});

it('keeps a bounded folded network-failure count and drops anything else', () => {
  expect(diagnosticEvent({ tags: { network_failure_count: 37 } }).tags).toEqual({ network_failure_count: 37 });
  expect(diagnosticEvent({ tags: { workflow_source_auth: 'anonymous', workflow_catalog: 'kept' } }).tags).toEqual({ workflow_source_auth: 'anonymous', workflow_catalog: 'kept' });
  expect(diagnosticEvent({ tags: { workflow_source_auth: 'ghp_private', workflow_catalog: 'private' } }).tags).toEqual({});
  for (const bad of [0, -1, 100001, 1.5, '37', 'PRIVATE']) {
    expect(diagnosticEvent({ tags: { network_failure_count: bad } }).tags).toEqual({});
  }
});

// PR #608 added catalog routes (models.routes.ts) and per-provider key
// routes (PUT/PATCH /user/api-keys/:provider) for its new providers. A
// provider slug is fixed vocabulary, not user data; without it every
// such failure collapses into one /:id route.
it('keeps the BYOK provider model and api-key routes readable', () => {
  for (const operation of ['bedrock', 'xai', 'custom']) {
    expect(diagnosticRoute(`/api/models/${operation}?key=private`)).toBe(`/api/models/${operation}`);
  }
  for (const provider of ['bedrock', 'azure', 'azure-foundry', 'vertex', 'xai', 'custom']) {
    expect(diagnosticRoute(`/api/user/api-keys/${provider}`)).toBe(`/api/user/api-keys/${provider}`);
  }
});

// Node prints its own process warnings through console.error from node:*
// frames only; before this the boundary reduced them to "Failure in
// application" with four SDK frames and no identifying tag (MIKE-BACKEND-2).
it('keeps a Node process warning diagnosable: name, code and builtin frames, never its text', () => {
  const out = diagnosticEvent({
    tags: { component: 'runtime-warning', warning_name: 'DeprecationWarning', warning_code: 'DEP0040', stage: 'PRIVATE_STAGE' },
    exception: { values: [{ type: 'DeprecationWarning', value: 'The `punycode` module is deprecated: PRIVATE_TEXT', mechanism: { type: 'generic', handled: true }, stacktrace: { frames: [
      { filename: 'node:internal/process/warning', lineno: 85, colno: 9 },
      { filename: '/app/node_modules/tr46/index.js', abs_path: '/app/node_modules/tr46/index.js', lineno: 3, colno: 18, in_app: false },
      { filename: 'node:punycode', lineno: 3, colno: 9 },
    ] } }] },
  });
  expect(out.tags).toEqual({ component: 'runtime-warning', warning_name: 'DeprecationWarning', warning_code: 'DEP0040' });
  expect(out.exception).toEqual({ values: [{ type: 'DeprecationWarning', value: 'Failure in runtime-warning / DeprecationWarning / DEP0040', mechanism: { type: 'generic', handled: true }, stacktrace: { frames: [
    { filename: 'node:internal/process/warning', lineno: 85, colno: 9 },
    { filename: 'node_modules/tr46/index.js', abs_path: 'node_modules/tr46/index.js', lineno: 3, colno: 18, in_app: false },
    { filename: 'node:punycode', lineno: 3, colno: 9 },
  ] } }] });
  // One issue per warning name and code, whichever module triggered it:
  // the stack says where, the fingerprint does not split on it.
  expect(out.fingerprint).toEqual(['runtime-warning', 'DeprecationWarning', 'DEP0040']);
  expect(JSON.stringify(out)).not.toContain('PRIVATE');
  // Only Node's own vocabulary survives; builtin specifiers cannot smuggle a path.
  expect(diagnosticEvent({ tags: { warning_name: 'PrivateWarning', warning_code: 'PRIVATE-1' } }).tags).toEqual({});
  expect(diagnosticEvent({ stacktrace: { frames: [
    { filename: 'node:fs/promises?file=PRIVATE.pdf', lineno: 1 },
    { filename: 'node:/Users/private/PRIVATE.pdf', lineno: 2 },
    { filename: 'node:internal/../../Users/private/PRIVATE.pdf', lineno: 3 },
    { filename: 'node:Jane_Doe.pdf', lineno: 4 },
    { filename: 'node:internal/process/task_queues', lineno: 5 },
  ] } }).stacktrace).toEqual({ frames: [{ filename: 'node:fs/promises', lineno: 1 }, { filename: 'node:internal/process/task_queues', lineno: 5 }] });
});

// What makes an event name a bug: the operation the request belonged to and
// the thrower's own kind, both static source labels; the function that threw;
// the exception class; and the stages the request passed through.
describe('operation, error kind and stage trail', () => {
  it('leads the title and the fingerprint with operation and error_kind', () => {
    const out = diagnosticEvent({
      tags: { operation: 'documents.upload.complete', component: 'upload-worker', stage: 'process-file', error_kind: 'conversion.no_output', file_type: 'docx' },
      exception: { values: [{ type: 'ConversionError', value: 'PRIVATE Jane Doe NDA.docx', mechanism: { type: 'generic', handled: true }, stacktrace: { frames: [
        { filename: '/app/dist/lib/convert.js', lineno: 252, colno: 11, in_app: true, function: 'convertWithLibreOffice' },
        { filename: '/app/node_modules/execa/index.js', lineno: 9, colno: 3, in_app: false, function: 'execa' },
      ] } }] },
    });
    expect(out.exception).toEqual({ values: [{ type: 'ConversionError', value: 'Failure in documents.upload.complete / upload-worker / process-file / conversion.no_output', mechanism: { type: 'generic', handled: true }, stacktrace: { frames: [
      { filename: 'dist/lib/convert.js', lineno: 252, colno: 11, in_app: true, function: 'convertWithLibreOffice' },
      { filename: 'node_modules/execa/index.js', lineno: 9, colno: 3, in_app: false },
    ] } }] });
    expect(out.fingerprint).toEqual(['{{ default }}', 'documents.upload.complete', 'conversion.no_output', '', 'upload-worker', 'process-file', '', '', '', 'docx', '', '', '', '']);
    expect(JSON.stringify(out)).not.toContain('PRIVATE');
  });

  it('reads authored AppError identity without trusting a dependency kind property', () => {
    const inner = Object.assign(new Error('inner'), { code: 'AccessDenied' });
    identifyApplicationError(inner, 'storage.upload_failed');
    expect(diagnosticErrorTags(new Error('outer', { cause: inner }))).toEqual({ error_kind: 'storage.upload_failed', failure_code: 'AccessDenied' });
    expect(diagnosticErrorTags(Object.assign(new Error('x'), { kind: 'private.client_identifier' }))).toEqual({});
    expect(diagnosticEvent({ tags: { operation: 'PRIVATE.pdf', error_kind: 'PRIVATE kind' } }).tags).toEqual({});
  });

  it('keeps function names only on repository frames and only in identifier form', () => {
    const frames = diagnosticEvent({ stacktrace: { frames: [
      { filename: 'backend/src/lib/storage.ts', lineno: 1, function: 'async uploadFile' },
      { filename: 'backend/src/lib/storage.ts', lineno: 2, function: 'Object.<anonymous>' },
      { filename: 'backend/src/lib/storage.ts', lineno: 3, function: 'Jane Doe medical claim' },
      { filename: 'backend/src/lib/storage.ts', lineno: 4, function: 'Private_NDA.pdf' },
      { filename: 'backend/src/lib/storage.ts', lineno: 5, function: '秘密の依頼人契約' },
      { filename: 'node_modules/pg/lib/client.js', lineno: 6, function: 'Client.query' },
      { filename: 'node:internal/process/task_queues', lineno: 7, function: 'processTicksAndRejections' },
    ] } }).stacktrace as { frames: Array<Record<string, unknown>> };
    expect(frames.frames.map(f => f.function ?? null)).toEqual(['async uploadFile', 'Object.<anonymous>', null, null, null, null, null]);
  });

  it('keeps our own exception class names and nothing that is not shaped like one', () => {
    const type = (t: string) => (diagnosticEvent({ exception: { values: [{ type: t }] } }).exception as { values: Array<{ type: string }> }).values[0]!.type;
    expect(type('StorageOperationError')).toBe('StorageOperationError');
    expect(type('PlaybookRequestError')).toBe('PlaybookRequestError');
    expect(type('DeprecationWarning')).toBe('DeprecationWarning');
    expect(type('Private NDA Error')).toBe('Error');
    expect(type('privateError')).toBe('Error');
    expect(type('Jane.pdf')).toBe('Error');
  });

  it('keeps the stage trail and no other breadcrumb', () => {
    const out = diagnosticEvent({ breadcrumbs: [
      { category: 'mike.stage', message: 'claim', timestamp: 1 },
      { category: 'mike.stage', message: 'Private NDA.pdf', timestamp: 2 },
      { category: 'http', message: 'GET /documents/Private.pdf', data: { url: 'x' }, timestamp: 3 },
      { category: 'mike.stage', message: 'process-file', timestamp: 4, data: { filename: 'Private.pdf' } },
    ] });
    expect(out.breadcrumbs).toEqual([{ category: 'mike.stage', message: 'claim', timestamp: 1 }, { category: 'mike.stage', message: 'process-file', timestamp: 4 }]);
    expect(JSON.stringify(out)).not.toContain('Private');
    expect(diagnosticEvent({ breadcrumbs: [{ category: 'http', message: 'x' }] })).not.toHaveProperty('breadcrumbs');
  });

  it("maps bestEffort's static `what` onto the stage tag", () => {
    expect(diagnosticEvent({ tags: { component: 'best-effort', what: 'copy-rollback' } }).tags).toEqual({ component: 'best-effort', stage: 'copy-rollback' });
    expect(diagnosticEvent({ tags: { component: 'best-effort', what: 'Private.pdf' } }).tags).toEqual({ component: 'best-effort' });
  });
});

// A nested node_modules path is still dependency code, even inside backend/.
it('does not mistake dependencies under an application directory for our functions', () => {
  const out = diagnosticEvent({ stacktrace: { frames: [
    { filename: '/app/backend/node_modules/sdk/index.js', function: 'Object.JaneDoeClaim', in_app: false, lineno: 4 },
    { filename: '/app/backend/src/job.ts', function: 'runJob', in_app: true, lineno: 9 },
  ] } });
  expect(JSON.stringify(out)).not.toContain('JaneDoeClaim');
  expect(JSON.stringify(out)).toContain('runJob');
});

it('keeps document-text source facts only as their fixed words, never a path, name or exact size', () => {
  const facts = { storage_failure: 'not_found', storage_backend: 's3', text_job_origin: 'requeue_or_backfill', file_type_class: 'pdf', size_bucket: 'under_1mb' };
  expect(diagnosticEvent({ tags: facts }).tags).toEqual(facts);
  for (const storage_failure of ['ambiguous_404', 'bucket_not_found'])
    expect(diagnosticEvent({ tags: { storage_failure } }).tags).toEqual({ storage_failure });
  const leaked = { storage_failure: 'documents/u1/d1/source.pdf', storage_backend: 'https://storage.firm.example', text_job_origin: 'jane.doe@example.com', file_type_class: 'Synthetic_Client_NDA.pdf', size_bucket: '2500000' };
  const out = diagnosticEvent({ tags: leaked });
  expect(out.tags).toEqual({});
  expect(JSON.stringify(out)).not.toMatch(/source\.pdf|firm\.example|jane|Synthetic|2500000/);
});
