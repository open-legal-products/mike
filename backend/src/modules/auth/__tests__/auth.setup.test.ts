import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminAuth } from "../../../lib/auth/types";
import {
  createFirstAccount,
  emailSignupOpen,
  firstRunSetupEnabled,
  resetSignInOptionsCache,
  signInOptions,
} from "../auth.service";

type ListUsersAnswer = { data: { users: unknown[] }; error: unknown };

/** An auth provider whose admin API answers as given. */
function fakeAuth(
  { accounts = 0, listError = null }: { accounts?: number; listError?: unknown } = {},
  createUser: (...args: unknown[]) => Promise<unknown> = vi.fn(async () => ({ error: null })),
) {
  const listUsers = vi.fn(
    async (): Promise<ListUsersAnswer> => ({
      data: { users: Array.from({ length: Math.min(accounts, 1) }, (_, i) => ({ id: `u${i}` })) },
      error: listError,
    }),
  );
  return {
    auth: { listUsers, createUser } as unknown as AdminAuth,
    listUsers,
    createUser,
  };
}

const settingsFetch = (body: unknown, ok = true) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status: ok ? 200 : 500 })) as unknown as typeof fetch;

beforeEach(() => {
  process.env.MIKE_FIRST_RUN_SETUP = "true";
  process.env.SUPABASE_URL = "https://project.supabase.test";
  process.env.SUPABASE_PUBLISHABLE_KEY = "publishable";
  delete process.env.SSO_ENABLED;
  resetSignInOptionsCache();
});

afterEach(() => {
  delete process.env.MIKE_FIRST_RUN_SETUP;
});

describe("firstRunSetupEnabled", () => {
  it("is on only when the deployment asks for it", () => {
    expect(firstRunSetupEnabled({ MIKE_FIRST_RUN_SETUP: "true" })).toBe(true);
    expect(firstRunSetupEnabled({ MIKE_FIRST_RUN_SETUP: "TRUE " })).toBe(true);
    expect(firstRunSetupEnabled({})).toBe(false);
    expect(firstRunSetupEnabled({ MIKE_FIRST_RUN_SETUP: "1" })).toBe(false);
  });
});

describe("emailSignupOpen", () => {
  it("leaves sign-up open on installs without first-run setup", () => {
    expect(emailSignupOpen({})).toBe(true);
  });

  it("keeps sign-up closed on a first-run deployment until email is configured", () => {
    expect(emailSignupOpen({ MIKE_FIRST_RUN_SETUP: "true" })).toBe(false);
    expect(
      emailSignupOpen({ MIKE_FIRST_RUN_SETUP: "true", MIKE_SIGNUP_EMAIL_CONFIGURED: "true" }),
    ).toBe(true);
  });
});

describe("createFirstAccount", () => {
  const credentials = { email: "owner@example.com", password: "correct-horse-battery" };

  it("creates a confirmed account while the instance has none", async () => {
    const { auth, listUsers, createUser } = fakeAuth();
    await expect(createFirstAccount(auth, credentials)).resolves.toEqual({ ok: true });
    expect(listUsers).toHaveBeenCalledWith({ page: 1, perPage: 1 });
    expect(createUser).toHaveBeenCalledWith({ ...credentials, email_confirm: true });
  });

  it("refuses without creating anything once an account exists", async () => {
    const { auth, createUser } = fakeAuth({ accounts: 1 });
    await expect(createFirstAccount(auth, credentials)).resolves.toEqual({ ok: false, reason: "taken" });
    expect(createUser).not.toHaveBeenCalled();
  });

  it("is unavailable unless the deployment enabled first-run setup", async () => {
    delete process.env.MIKE_FIRST_RUN_SETUP;
    const { auth, listUsers, createUser } = fakeAuth();
    await expect(createFirstAccount(auth, credentials)).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(listUsers).not.toHaveBeenCalled();
    expect(createUser).not.toHaveBeenCalled();
  });

  it("passes Auth's own refusal back to the route", async () => {
    const authFailure = { status: 422, code: "weak_password" };
    const { auth } = fakeAuth({}, vi.fn(async () => ({ error: authFailure })));
    await expect(createFirstAccount(auth, credentials)).resolves.toEqual({
      ok: false,
      reason: "auth_error",
      error: authFailure,
    });
  });

  it("does not create an account when it cannot tell whether one exists", async () => {
    const listFailure = new Error("Auth admin unavailable");
    const { auth, createUser } = fakeAuth({ listError: listFailure });
    await expect(createFirstAccount(auth, credentials)).rejects.toBe(listFailure);
    expect(createUser).not.toHaveBeenCalled();
  });

  it("lets a failure to reach Auth surface", async () => {
    const createUser = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const { auth } = fakeAuth({}, createUser);
    await expect(createFirstAccount(auth, credentials)).rejects.toThrow("fetch failed");
  });
});

describe("signInOptions", () => {
  it("reports Google from Supabase Auth's settings and setup from its user list", async () => {
    const { auth } = fakeAuth();
    const fetchImpl = settingsFetch({ external: { google: false, email: true } });
    await expect(signInOptions(auth, fetchImpl)).resolves.toEqual({
      google: false,
      sso: false,
      setupRequired: true,
      signup: false,
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://project.supabase.test/auth/v1/settings",
      expect.objectContaining({ headers: { apikey: "publishable" } }),
    );
  });

  it("stops offering setup once an account exists", async () => {
    const { auth } = fakeAuth({ accounts: 3 });
    await expect(
      signInOptions(auth, settingsFetch({ external: { google: true } })),
    ).resolves.toMatchObject({ setupRequired: false });
  });

  it("asks Auth on every visit while nobody has an account, and for a minute not at all once somebody has", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = settingsFetch({ external: { google: true } });
      const empty = fakeAuth();
      for (let visit = 0; visit < 3; visit += 1) {
        await expect(signInOptions(empty.auth, fetchImpl)).resolves.toMatchObject({ setupRequired: true });
      }
      expect(empty.listUsers).toHaveBeenCalledTimes(3);

      const taken = fakeAuth({ accounts: 1 });
      for (let visit = 0; visit < 3; visit += 1) {
        await expect(signInOptions(taken.auth, fetchImpl)).resolves.toMatchObject({ setupRequired: false });
      }
      expect(taken.listUsers).toHaveBeenCalledTimes(1);

      // Creating the first account never goes by what the page was told.
      const again = fakeAuth();
      await expect(createFirstAccount(again.auth, { email: "owner@example.com", password: "correct-horse-battery" })).resolves.toEqual({ ok: true });
      expect(again.listUsers).toHaveBeenCalledTimes(1);

      // The last account deleted: setup is offered again within the minute.
      vi.advanceTimersByTime(60_001);
      await expect(signInOptions(empty.auth, fetchImpl)).resolves.toMatchObject({ setupRequired: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports SSO from the backend's own configuration", async () => {
    process.env.SSO_ENABLED = "true";
    const { auth } = fakeAuth({ accounts: 1 });
    await expect(
      signInOptions(auth, settingsFetch({ external: { google: true } })),
    ).resolves.toEqual({ google: true, sso: true, setupRequired: false, signup: false });
  });

  it("keeps Google visible when Auth's settings cannot be read", async () => {
    const { auth } = fakeAuth({ accounts: 1 });
    await expect(signInOptions(auth, settingsFetch({}, false))).resolves.toMatchObject({ google: true });
  });

  it("never offers setup unless the deployment enabled it", async () => {
    delete process.env.MIKE_FIRST_RUN_SETUP;
    const { auth, listUsers } = fakeAuth();
    await expect(
      signInOptions(auth, settingsFetch({ external: { google: true } })),
    ).resolves.toMatchObject({ setupRequired: false });
    expect(listUsers).not.toHaveBeenCalled();
  });

  it("asks nobody else what the built-in sign-in offers", async () => {
    vi.stubEnv("AUTH_DRIVER", "builtin");
    vi.stubEnv("MIKE_SIGNUP_EMAIL_CONFIGURED", "true");
    vi.stubEnv("SMTP_HOST", "");
    const fetchImpl = settingsFetch({ external: { google: true } });
    const { auth } = fakeAuth();
    await expect(signInOptions(auth, fetchImpl)).resolves.toEqual({
      google: false, sso: false, setupRequired: true, signup: false, emailLinks: false,
    });
    for (const [name, value] of Object.entries({
      GOOGLE_SIGN_IN_OAUTH_CLIENT_ID: "a-client", GOOGLE_SIGN_IN_OAUTH_CLIENT_SECRET: "a-secret", SSO_ENABLED: "true", SMTP_HOST: "smtp.example.test",
    })) vi.stubEnv(name, value);
    await expect(signInOptions(fakeAuth({ accounts: 1 }).auth, fetchImpl)).resolves.toEqual({
      google: true, sso: true, setupRequired: false, signup: true,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});
