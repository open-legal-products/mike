import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reportError = vi.hoisted(() => vi.fn((..._args: unknown[]) => "event-1"));
vi.mock("../observability/sentry", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  reportError,
}));

import {
  gateSecretRefused,
  resetUnregisteredSecretsForTests,
  tokenAcceptedByDatabase,
  tokenRefusedByDatabase,
} from "../unregisteredSecrets";

const MINUTE = 60_000;

describe("secrets the database was never told", () => {
  let now = 0;
  let error: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    now = 1_000_000;
    resetUnregisteredSecretsForTests(() => now);
    reportError.mockClear();
    error = vi.spyOn(console, "error").mockImplementation(() => {});
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("names the missing registration at the first token the database refuses, when it has accepted none", () => {
    tokenRefusedByDatabase();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toMatch(/migrate\.sh jwt-secret/);
    expect(error.mock.calls[0]?.[0]).toMatch(/none accepted since this process started/);
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError.mock.calls[0]?.[1]).toMatchObject({ fingerprint: ["auth.jwt_secret_not_registered"] });
  });

  it("says it once per window however many requests are refused", () => {
    for (let request = 0; request < 200; request += 1) tokenRefusedByDatabase();
    expect(error).toHaveBeenCalledTimes(1);
    now += 16 * MINUTE;
    tokenRefusedByDatabase();
    expect(error).toHaveBeenCalledTimes(2);
    expect(reportError).toHaveBeenCalledTimes(2);
  });

  it("says nothing about one session that ended on a database that verifies tokens", () => {
    tokenAcceptedByDatabase();
    tokenRefusedByDatabase();
    tokenAcceptedByDatabase();
    for (let request = 0; request < 4; request += 1) tokenRefusedByDatabase();
    expect(error).not.toHaveBeenCalled();
    expect(reportError).not.toHaveBeenCalled();
  });

  it("speaks up when a database that verified tokens refuses several in a row: the secret was changed", () => {
    tokenAcceptedByDatabase();
    for (let request = 0; request < 5; request += 1) tokenRefusedByDatabase();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toMatch(/5 refused in a row\)/);
  });

  it("reports an unregistered gate secret once per window and counts the rest", () => {
    expect(gateSecretRefused()).toBe(true);
    for (let request = 0; request < 30; request += 1) expect(gateSecretRefused()).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    now += 16 * MINUTE;
    expect(gateSecretRefused()).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[auth\/gate\] 30 more signed-in requests were refused/));
  });
});
