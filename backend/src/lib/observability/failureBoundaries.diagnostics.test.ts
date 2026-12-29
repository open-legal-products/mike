import { afterEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import * as Sentry from "@sentry/node";
import { reportError, reportProcessWarning, resetSentryForTests, scrubEvent } from "./sentry";
import { privacyBoundaryIntegration } from "./sentryPrivacy";
import { extractionFailureFromWire, extractionFailureToWire } from "../extraction/failure";
import { decryptString } from "../mcp/client";
import { startSmtpSink } from "../../__tests__/helpers/smtpSink";
import { mailReset, outstandingMail } from "../auth/builtin/links";
import { library } from "../auth/builtin/betterAuth";

vi.mock("../auth/builtin/betterAuth");

afterEach(async () => { await Sentry.close(); resetSentryForTests(); vi.unstubAllEnvs(); });
it("preserves parser locations, missing-secret diagnosis and finite listener context in final envelopes", async () => {
  const sent: Sentry.Event[] = [];
  resetSentryForTests("official", { initialized: true });
  Sentry.init({
    dsn: "https://test@sentry.invalid/1", defaultIntegrations: false,
    integrations: [Sentry.linkedErrorsIntegration(), privacyBoundaryIntegration(), Sentry.captureConsoleIntegration({ levels: ["error"] })],
    beforeSend: scrubEvent,
    transport: () => ({ send: async envelope => {
      for (const [header, payload] of envelope[1]) if (header.type === "event") sent.push(payload as Sentry.Event);
      return { statusCode: 200 };
    }, flush: async () => true }),
  });
  const parser = new TypeError("PRIVATE_DOCUMENT");
  parser.stack = "TypeError: PRIVATE_DOCUMENT\n    at parse (backend/src/lib/extract.ts:42:7)";
  reportError(extractionFailureFromWire(structuredClone(extractionFailureToWire(parser))), { tags: { operation: "documents.extract", job_kind: "document_extract" } });
  vi.stubEnv("MCP_CONNECTORS_ENCRYPTION_SECRET", "");
  vi.stubEnv("USER_API_KEYS_ENCRYPTION_SECRET", "");
  expect(decryptString("PRIVATE_CREDENTIAL", "iv", "tag")).toBeNull();
  reportProcessWarning(Object.assign(new Error("PRIVATE_WARNING"), { name: "MaxListenersExceededWarning", emitter: new EventEmitter(), type: "abort", count: 11 }));
  await Sentry.flush(2000);
  expect(sent).toHaveLength(3);
  expect(sent[0]?.exception?.values?.some(v => v.stacktrace?.frames?.some(f => f.filename === "backend/src/lib/extract.ts" && f.lineno === 42))).toBe(true);
  expect(sent[1]?.tags).toMatchObject({ error_kind: "configuration.encryption_secret_missing", failure_code: "configuration_invalid", configuration_fields: "MCP_CONNECTORS_ENCRYPTION_SECRET,USER_API_KEYS_ENCRYPTION_SECRET" });
  expect(sent[2]?.tags).toMatchObject({ warning_emitter: "EventEmitter", warning_event: "abort", warning_listener_count: 11 });
  expect(JSON.stringify(sent)).not.toContain("PRIVATE_");
});


it("keeps intermediate parser and root-cause locations through IPC and final envelopes", async () => {
  const sent: Sentry.Event[] = [];
  resetSentryForTests("official", { initialized: true });
  Sentry.init({
    dsn: "https://test@sentry.invalid/1", defaultIntegrations: false,
    integrations: [Sentry.linkedErrorsIntegration(), privacyBoundaryIntegration()],
    beforeSend: scrubEvent,
    transport: () => ({ send: async envelope => {
      for (const [header, payload] of envelope[1]) if (header.type === "event") sent.push(payload as Sentry.Event);
      return { statusCode: 200 };
    }, flush: async () => true }),
  });
  const root = Object.assign(new Error("PRIVATE_DOCUMENT / PRIVATE_CREDENTIAL"), { code: "ENOSPC" });
  root.stack = "Error: PRIVATE_DOCUMENT\n    at writeScratch (backend/src/lib/extraction/scratch.ts:12:3)";
  const parser = new TypeError("PRIVATE_PARSER_INPUT", { cause: root });
  parser.stack = "TypeError: PRIVATE_PARSER_INPUT\n    at parseDocument (backend/src/lib/extraction/documentMarkdown.ts:24:5)";
  const original = new Error("PRIVATE_CUSTOMER", { cause: parser });
  original.stack = "Error: PRIVATE_CUSTOMER\n    at extract (backend/src/lib/extraction/process.ts:35:6)";
  reportError(extractionFailureFromWire(structuredClone(extractionFailureToWire(original))), { tags: { operation: "tabular.row", stage: "source-parse" } });
  await Sentry.flush(2000);
  expect(sent).toHaveLength(1);
  expect(sent[0]?.tags).toMatchObject({ failure_code: "ENOSPC", operation: "tabular.row", stage: "source-parse" });
  const frames = sent[0]?.exception?.values?.flatMap(value => value.stacktrace?.frames ?? []);
  expect(frames).toEqual(expect.arrayContaining([
    expect.objectContaining({ filename: "backend/src/lib/extraction/scratch.ts", lineno: 12 }),
    expect.objectContaining({ filename: "backend/src/lib/extraction/documentMarkdown.ts", lineno: 24 }),
    expect.objectContaining({ filename: "backend/src/lib/extraction/process.ts", lineno: 35 }),
  ]));
  expect(JSON.stringify(sent)).not.toContain("PRIVATE_");
});

it("says why a message was not sent, and neither to whom nor the link in it", async () => {
  const sent: Sentry.Event[] = [];
  resetSentryForTests("official", { initialized: true });
  Sentry.init({
    dsn: "https://test@sentry.invalid/1", defaultIntegrations: false,
    integrations: [Sentry.linkedErrorsIntegration(), privacyBoundaryIntegration(), Sentry.captureConsoleIntegration({ levels: ["error"] })],
    beforeSend: scrubEvent,
    transport: () => ({ send: async envelope => {
      for (const [header, payload] of envelope[1]) if (header.type === "event") sent.push(payload as Sentry.Event);
      return { statusCode: 200 };
    }, flush: async () => true }),
  });
  const sink = await startSmtpSink({ refuse: () => true });
  try {
    for (const [name, value] of Object.entries({
      AUTH_DRIVER: "builtin", AUTH_SESSION_SECRET: "a-session-secret-for-the-unit-tests-0123456789", DB_DRIVER: "postgres", FRONTEND_URL: "https://mike.example",
      SMTP_HOST: "127.0.0.1", SMTP_PORT: String(sink.port), SMTP_TLS: "none", SMTP_FROM: "mike@mike.example",
    })) vi.stubEnv(name, value);
    const query: Record<string, unknown> = {};
    for (const step of ["selectFrom", "deleteFrom", "select", "where"]) query[step] = () => query;
    query.executeTakeFirst = async () => ({ id: "an-id", email: "PRIVATE_PERSON@example.com", email_verified: true, pending_sign_up: false });
    query.execute = async () => [];
    vi.mocked(library).mockResolvedValue({
      kysely: query, internalAdapter: { createVerificationValue: async () => ({ id: "a-link" }) },
    } as unknown as Awaited<ReturnType<typeof library>>);
    mailReset("PRIVATE_PERSON@example.com");
    await outstandingMail();
  } finally {
    await sink.close();
  }
  await Sentry.flush(2000);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ level: "warning", tags: { component: "mail", error_kind: "auth.mail_failed", failure_code: "EENVELOPE" } });
  expect(JSON.stringify(sent)).not.toMatch(/PRIVATE_|example\.com|mike\.example|token/);
});
