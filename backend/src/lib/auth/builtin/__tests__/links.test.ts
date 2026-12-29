import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sendMail } from "../../../mail/mailer";
import { createShutdown } from "../../../processLifecycle";
import { finishSignInMail } from "../../session";
import { library } from "../betterAuth";
import { mailReset } from "../links";

vi.mock("../betterAuth");
vi.mock("../../../mail/mailer");

beforeEach(() => {
  for (const [name, value] of Object.entries({
    AUTH_DRIVER: "builtin", DB_DRIVER: "postgres", AUTH_SESSION_SECRET: "a-session-secret-for-the-unit-tests-0123456789", FRONTEND_URL: "https://mike.example.test",
    SMTP_HOST: "smtp.example.test", SMTP_FROM: "mike@mike.example.test",
  })) vi.stubEnv(name, value);
  // The account the message is for, whatever is asked, and the link it gets.
  const query: Record<string, unknown> = {};
  for (const step of ["selectFrom", "deleteFrom", "select", "where"]) query[step] = () => query;
  query.executeTakeFirst = async () => ({ id: "an-id", email: "ada@example.test", email_verified: true, pending_sign_up: false });
  query.execute = async () => [];
  vi.mocked(library).mockResolvedValue({
    kysely: query, internalAdapter: { createVerificationValue: async () => ({ id: "a-link" }) },
  } as unknown as Awaited<ReturnType<typeof library>>);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** Shut down as index.ts does with a message under way, and say what had happened when `ms` were over. */
async function shutDown(ms: number) {
  vi.useFakeTimers();
  mailReset("ada@example.test");
  await vi.waitFor(() => expect(sendMail).toHaveBeenCalled());
  const stopBackgroundWork = vi.fn(async () => {});
  const exit = vi.fn();
  const effects = { report: vi.fn(() => null), logError: vi.fn(), logInfo: vi.fn(), flush: async () => {}, exit };
  void createShutdown({ closeServer: () => Promise.resolve().finally(finishSignInMail), stopBackgroundWork, effects })("SIGTERM");
  await vi.advanceTimersByTimeAsync(ms);
  return { stopped: stopBackgroundWork.mock.calls.length, exits: exit.mock.calls };
}

it("lets a message be sent before the rest is shut down", async () => {
  vi.mocked(sendMail).mockImplementation(() => new Promise((resolve) => setTimeout(resolve, 2_000)));
  expect(await shutDown(1_900)).toEqual({ stopped: 0, exits: [] });
  await vi.advanceTimersByTimeAsync(200);
  vi.useRealTimers();
});

it("leaves the workers and the database time to stop when the mail server does not answer", async () => {
  vi.mocked(sendMail).mockImplementation(() => new Promise(() => {}));
  // Stopping the worker threads may take ten seconds of the fifteen there are.
  expect(await shutDown(4_000)).toEqual({ stopped: 1, exits: [[0]] });
});
